import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {ThreeRoleClient,SerializedTransport,RoleInput} from '../coordinator.mjs';
import {LeanPlayerTransport} from '../lean_player_transport.mjs';
import {ROLES,roleTools} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

function setup(t){
  const pending=new Map(),wire=[],inputs=[],logs=[];
  const rpc={
    request:async(method,args)=>{
      if(method==='turn/interrupt')return {};
      inputs.push([method,args.threadId,JSON.parse(args.input[0].text)]);
      return method==='turn/steer'?{turnId:args.expectedTurnId}:{turn:{id:args.threadId+'-turn'}};
    },
    respond(id,result){
      const r=pending.get(id);
      assert.ok(r);pending.delete(id);r(JSON.parse(result.contentItems[0].text));
    }
  };
  const c=new ThreeRoleClient({rpc,store:{async append(type,data){logs.push(type)},async close(){}}});
  for(const role of ROLES){
    c.bindings.set(role,role);
    c.roles[role]=new RoleInput(c,role,role);
    c.roles[role].activeTurn=role+'-turn';
  }
  c.runRef='game';c.goalVersion=1;c.gameConfigurationReady=true;
  c.session={episodeId:'ep',generation:'g',phase:'playing',runRef:'game',actionsAllowed:true};
  const b=c.createOperatorBinding({thread:{id:'operator'},instructionSources:[]},{});
  c.operator=b.driver;c.operatorRpc=b.facade;c.roles.operator=b.role;
  c.operator.activeTurn='operator-turn';
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough()});
  const give=v=>child.stdout.write(JSON.stringify(v)+'\n');
  child.stdin.on('data',line=>wire.push(JSON.parse(line)));
  const base=new LeanPlayerTransport(child,{timeoutMs:1500,
    emitText:body=>c.fanout(body,x=>c.operator.deliver(x),{ticketScope:'scope'})});
  c.operator.transport=new SerializedTransport(base,{ticketScope:'scope'});
  give({type:'ready',request_completion:'delivery_complete'});
  c.operator.transportReady=base.ready();
  const call=(role,tool,args,turn=role+'-turn')=>new Promise(resolve=>{
    const id=randomUUID();pending.set(id,resolve);
    c.receive({id,method:'item/tool/call',params:{threadId:role,turnId:turn,callId:id,tool,arguments:args}});
  });
  const action=(op,args)=>call('operator','scapi_action',{op,args});
  const ctrl=args=>call('operator','scapi_action_control',args);
  const reply=(request,result,feedback)=>{
    give({type:'response',id:request.id,result,feedback});give({type:'delivery_complete',id:request.id});
  };
  const until=async pred=>{
    for(let i=0;i<80&&!pred();i++)await tick();
    assert.ok(pred(),'no progress');
  };
  const plan=()=>c.route('tactics',{to:'operator',kind:'plan',text:'rally',run_ref:'game',goal_version:1,action_seq:0});
  t.after(()=>{c.watch.cancel('cleanup');c.clearRouteTimers('fixture');child.stdin.destroy();child.stdout.destroy();child.stderr.destroy()});
  return {c,call,wire,ctrl,give,base,logs,inputs,until,action,plan,reply};
}

test('both playing roles can watch, only Operator can interrupt its one outstanding action',()=>{
  for(const role of ROLES){
    const available=roleTools(role).map(tool=>tool.name);
    assert.equal(available.includes('scapi_watch'),role!=='interaction');
    assert.equal(available.includes('scapi_delivery'),role!=='interaction');
    assert.equal(available.includes('scapi_action_control'),role==='operator');
  }
  assert.equal(readPlayerReference({mode:'topic',query:'background-scripts'}).status,'ok');
});

test('scapi_delivery is caller-bound and rejects invalid settings atomically',async t=>{
  const {call,c}=setup(t);
  const configure=(args,role='operator',turn)=>call(role,'scapi_delivery',args,turn);
  assert.equal((await configure({},'interaction')).reason,'role_tool_not_allowed');
  assert.equal((await configure({all:false},'operator','old')).reason,'delivery_context_changed');
  const defaults=await configure({});
  assert.deepEqual(defaults.disabled,[]);
  for(const args of [{all:0},{all:null},{disable:'view'},{all:false,role:'tactics'},
    {all:false,enable:['invented']},{enable:['view'],disable:['view']},{enable:[null]}]){
    assert.equal((await configure(args)).status,'rejected');
    assert.deepEqual(await configure({}),defaults);
  }
  const selected=await configure({all:false,enable:['resources']});
  assert.deepEqual(selected.enabled,['resources']);
  assert.deepEqual(await configure({disable:['view']}),selected);
  assert.deepEqual(await configure({},'tactics'),defaults);
  c.stopped=true;
  assert.equal((await configure({all:true})).status,'rejected');
  assert.deepEqual(c.operator.delivery.settings(),selected);
});

test('both roles muted: no model turn or watch from game traffic, worker ACK, both peers wake',async t=>{
  const {c,call,inputs,give,wire,until,action,plan,reply}=setup(t);
  const send=(id,records)=>give({type:'information',delivery_id:String(id),run_ref:'game',records});
  const money=n=>({source:'resources',update:'replace',result:{status:'observed',minerals:n}});
  send(1,[money(10)]);
  await until(()=>wire.length===1);
  await c.roles.tactics.tail;
  for(const role of ['operator','tactics'])assert.deepEqual((await call(role,'scapi_delivery',{all:false})).enabled,[]);
  const history=inputs.length;
  const wait=call('tactics','scapi_wait_for_update',{minerals_at_least:20,wake_on_threat:true});
  const observer=call('operator','scapi_watch',{sources:['resources']});
  const pending=action('wait_until',{timeout_ms:30000,minerals_at_least:20,wake_on_threat:true,
    event_kinds:['building_completed','future_alert']});
  await until(()=>wire.length===2);
  assert.deepEqual(wire[1].args,{timeout_ms:30000,wake_on_threat:false,event_kinds:[]});
  send(2,[money(80),{source:'events',update:'append',result:{events:[
    {kind:'enemy_in_view',sequence:1},{kind:'visible_death',sequence:2,relation:'own',category:'unit'},
    {kind:'own_under_attack',sequence:3,location_alert:true,offscreen:true,camera_target:{x:5,y:7},
      minimap_pixel:{x:3,y:1}}]}},{source:'future',update:'replace',result:{detail:'never publish'}}]);
  await until(()=>wire.length===3);
  await c.roles.tactics.tail;
  assert.deepEqual(wire[2],{type:'delivery_ack',delivery_id:'2'});
  assert.equal(inputs.length,history);
  assert.equal(c.watch.pending.size,1);
  assert.ok(c.roles.tactics.tacticsWait.active);
  await plan();
  await until(()=>wire.length===4);
  assert.equal(wire[3].args.reason,'role_message');
  give({type:'interrupt_action_result',id:wire[3].id,result:{status:'accepted'}});
  reply(wire[1],{status:'interrupted',reason:'role_message',resources:{minerals:80},
    events:[{kind:'visible_death',unit:'hidden'}],state:{control:'player'}},
    {revision:41,units:{fresh:true,result:{name:'hidden'}}});
  const response=await pending;
  assert.equal(response.result.reason,'role_message');
  assert.doesNotMatch(JSON.stringify(response),/hidden|minerals|visible_death|control/);
  assert.equal((await observer).triggered_by,'role_message');
  await c.route('operator',{to:'tactics',text:'received',kind:'feedback'});
  assert.equal((await wait).triggered_by,'role_message');
  await c.roles.tactics.tail;
  assert.deepEqual(inputs.slice(history).flatMap(item=>item[2].map(m=>[item[1],m.type,m.text])),
    [['operator','role_message','rally'],['tactics','role_message','received']]);
});

test('disabling a live wait condition interrupts that wait but leaves other conditions alone',async t=>{
  const {call,action,wire,until,give,reply}=setup(t);
  const waiting=action('wait_until',{timeout_ms:15000,gas_at_least:100});
  await until(()=>wire.length===1);
  await call('operator','scapi_delivery',{disable:['view']});
  assert.equal(wire.length,1);
  await call('operator','scapi_delivery',{disable:['resources']});
  await until(()=>wire.length===2);
  assert.equal(wire[1].args.reason,'operator_interrupt');
  give({type:'interrupt_action_result',id:wire[1].id,result:{status:'accepted'}});
  reply(wire[0],{status:'interrupted',reason:'operator_interrupt',resources:{gas:151}});
  assert.deepEqual((await waiting).result,{status:'interrupted',reason:'operator_interrupt'});
});

test('a message during a published wait interrupts by transport id without replay or spoofed receipt',async t=>{
  const {action,wire,plan,give,reply,base,inputs,until}=setup(t);
  const pending=action('wait_until',{wake_on_threat:false,timeout_ms:30000});
  await until(()=>wire.length===1);
  const q=await plan();
  await until(()=>wire.length===2);
  const [wait,signal]=wire;
  assert.equal(signal.type,'interrupt_action');
  assert.deepEqual(signal.args,{request_id:wait.id,reason:'role_message'});
  give({type:'interrupt_action_result',id:signal.id,result:{status:'accepted'}});
  reply(wait,{status:'interrupted',reason:'role_message',command_sent:false});
  assert.equal((await pending).result.reason,'role_message');
  assert.equal(base.controls.size,0);
  assert.equal(inputs.flatMap(x=>x[2]).filter(m=>m.message_id===q.message_id).length,1);
});

test('a plan crossing the action-to-wait gap is noticed once even with no threat wake',async t=>{
  const {c,plan,action,wire,until,reply}=setup(t);
  await plan();await c.operator.inputTail;
  const first=await action('wait_until',{timeout_ms:250});
  assert.equal(first.result.reason,'role_message');
  assert.equal(wire.length,0);
  await c.operator.actionTail;
  const next=action('wait_until',{timeout_ms:250});
  await until(()=>wire.length===1);
  reply(wire[0],{status:'timeout'});
  assert.equal((await next).result.status,'timeout');
});

test('already presented peer message permits a subsequent deliberate wait',async t=>{
  const {c,plan,action,wire,inputs,until,reply}=setup(t);
  await plan();await c.operator.inputTail;
  c.receive({method:'item/started',params:{threadId:'operator',turnId:'operator-turn',
    item:{type:'userMessage',content:[{type:'text',text:JSON.stringify(inputs.at(-1)[2])}]}}});
  const next=action('wait_until',{timeout_ms:250});
  await until(()=>wire.length===1);reply(wire[0],{status:'timeout'});
  assert.equal((await next).result.status,'timeout');
});

test('active interruption is opt-in, scoped, and never automatically cancels a pending target',async t=>{
  const {action,wire,ctrl,give,reply,call,plan,until}=setup(t);
  const pending=action('action_chain',{steps:[{op:'activate_button',args:{button_slot:1}},
    {op:'target_at',args:{target:'$prev_target',x:3,y:20}}]});
  await until(()=>wire.length===1);
  await plan();assert.equal(wire.length,1);
  const {action_id}=await ctrl({operation:'status'});
  assert.ok(action_id);
  assert.equal((await call('tactics','scapi_action_control',{operation:'interrupt',action_id})).reason,'role_tool_not_allowed');
  assert.equal((await ctrl({operation:'interrupt',action_id:'old'})).status,'rejected');
  assert.equal((await ctrl({operation:'interrupt',action_id})).status,'requested');
  assert.equal(wire.length,2);
  give({type:'interrupt_action_result',id:wire[1].id,result:{status:'accepted'}});
  reply(wire[0],{status:'partial',completed_steps:1,interrupted_by:'operator_interrupt',steps:[{op:'activate_button'}]},
    {mode:'targeting',selection:{fresh:true}});
  const answer=await pending;
  assert.equal(answer.result.completed_steps,1);
  assert.equal(answer.feedback.mode,'targeting');
  assert.equal(wire.some(r=>r.op==='cancel_pending'),false);
});

test('background event filters get only subscribed role-projected records without claiming an ACK',async t=>{
  const {call,c,give,base,wire,until}=setup(t);
  const wait=call('operator','scapi_watch',{event_kinds:['own_under_attack']});
  const second=call('tactics','scapi_watch',{event_kinds:['own_under_attack']});
  assert.equal((await call('interaction','scapi_watch',{})).reason,'role_tool_not_allowed');
  give({type:'information',run_ref:'game',delivery_id:'17',records:[{source:'events',update:'append',result:{
    events:[{kind:'production_completed',sequence:1},{kind:'own_under_attack',sequence:2,offscreen:true,
      location_alert:true,minimap_pixel:{x:21,y:17},camera_target:{x:9,y:12},victim_entity_token:'private'}]}}]});
  await until(()=>wire.some(x=>x.type==='delivery_ack'));
  const op=await wait,tac=await second;
  assert.equal(op.records[0].result.events.length,1);
  assert.equal(tac.records[0].result.events[0].kind,'own_under_attack');
  assert.doesNotMatch(JSON.stringify(tac),/private|production_completed/);
  assert.equal(c.actionSeq,0);
  assert.deepEqual(wire,[{type:'delivery_ack',delivery_id:'17'}]);
  give({type:'delivery_acked',delivery_id:'17'});await base.deliveryTail;
});

test('background watch is interrupted by peer messages and invalidated on turn or authority change',async t=>{
  const {c,call,plan}=setup(t);
  const a=call('operator','scapi_watch',{sources:['resources']});
  await plan();assert.equal((await a).triggered_by,'role_message');
  const b=call('operator','scapi_watch',{});
  c.receive({method:'turn/completed',params:{threadId:'operator',turn:{id:'operator-turn',status:'completed'}}});
  assert.equal((await b).triggered_by,'turn_ended');
  const d=call('tactics','scapi_watch',{event_kinds:['own_under_attack']});
  c.session.episodeId='new';c.watch.check();
  assert.equal((await d).status,'interrupted');
  assert.equal(c.watch.pending.size,0);
});

test('Operator watch accepts the construction alias without renaming or duplicating the public event',async t=>{
  const {call,give}=setup(t);
  const watch=call('operator','scapi_watch',{event_kinds:['construction_completed'],timeout_ms:500});
  const done={kind:'building_completed',sequence:734,building_name:'Zerg Hatchery'};
  give({type:'information',run_ref:'game',delivery_id:'18',records:[{source:'events',update:'append',
    result:{events:[done,{kind:'production_completed',sequence:735}]}}]});
  const result=await watch;
  assert.equal(result.status,'woken');
  assert.deepEqual(result.records[0].result.events,[done]);
});

test('Recall in the legal view reaches Operator, a Tactics count and no Interaction, then clears',async t=>{
  const {c,call,give,wire,until,base,inputs}=setup(t);
  let now=0;c.tacticsDigest.now=()=>now;
  const pulse={kind:'recall',visible_bounds_px:{left:32,top:64,right:34,bottom:65}};
  const records=[
    {source:'observe_view',update:'replace',result:{status:'observed',observed_tick_ms:317,
      units:{},visible_effects:[pulse,pulse,{...pulse,kind:'psionic_storm'},{...pulse,kind:'dark_swarm'}]}},
    {source:'observe_view',update:'patch',result:{set:{'/visible_effects':[]},remove:[]}},
  ];
  const send=async(record,id)=>{
    give({type:'information',run_ref:'game',delivery_id:id,records:[record]});
    await until(()=>wire.some(x=>x.type==='delivery_ack'&&x.delivery_id===id));
    give({type:'delivery_acked',delivery_id:id});
    await base.deliveryTail;await c.roles.tactics.tail;await c.roles.interaction.tail;
  };
  const operator=call('operator','scapi_watch',{sources:['observe_view'],timeout_ms:1000});
  const tactics=call('tactics','scapi_watch',{sources:['tactics_macro_digest'],timeout_ms:1000});
  await send(records[0],'231');
  const seen=(await operator).records[0],digest=(await tactics).records[0];
  assert.deepEqual(seen.result.visible_effects,records[0].result.visible_effects);
  assert.deepEqual(digest.result.visible_recall,{observed_tick_ms:317,count:2});
  assert.doesNotMatch(JSON.stringify(digest),/visible_bounds_px|caster|destination/);
  now=4100;await send(records[1],'232');
  assert.equal(inputs.some(([,role])=>role==='interaction'),false);
  assert.equal(c.roles.tactics.information.states.get('tactics_macro_digest').visible_recall,undefined);
  assert.equal(JSON.stringify(inputs.filter(([,role])=>role==='operator')).includes('"/visible_effects":[]'),true);
  assert.deepEqual(wire.map(row=>row.delivery_id),['231','232']);
  assert.equal(c.actionSeq,0);
});

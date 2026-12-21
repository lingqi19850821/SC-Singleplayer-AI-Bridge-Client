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
    assert.equal(available.includes('scapi_action_control'),role==='operator');
  }
  assert.equal(readPlayerReference({mode:'topic',query:'background-scripts'}).status,'ok');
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

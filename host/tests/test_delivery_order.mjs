// Offline Python-wire boundary through the actual transport, routing and driver.
// Nothing here starts a game, Codex session or external process.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as next} from 'node:timers/promises';
import {CodexPlayerDriver} from '../codex_player_driver.mjs';
import {LeanPlayerTransport} from '../lean_player_transport.mjs';
import {SerializedTransport,ThreeRoleClient} from '../coordinator.mjs';

const unit='entity:0123456789abcdef';
const snapshot=tick=>({source:'observe_view',update:'replace',result:{status:'observed',
  observed_tick_ms:tick,units:{[unit]:{entity_token:unit,relation:'enemy',position:{x:17,y:2},bounds_px:[8,9,8,10]}}}});
const packet=(id,...records)=>({type:'information',run_ref:'run',delivery_id:String(id),records});
const until=async predicate=>{
  for(let i=0;i<20;i++){if(predicate())return;await next();}
  assert.fail('no progress before yielding to the next simulated role operation');
};

function setup(t,{active=true,gate=null}={}){
  const calls=[],submitted=[],wire=[],diagnostics=[],interaction=[];
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
  const rpc=Object.assign(new EventEmitter(),{
    request(method,params){
      calls.push(method);
      submitted.push({method,params});
      return gate?.promise??Promise.resolve({turnId:'acting',turn:{id:'new'}});
    },
    respond(id,result){calls.push('respond');this.last={id,result};},
  });
  const driver=new CodexPlayerDriver(rpc,{compactModelInput:true,ownsRpc:false});
  driver.threadId='operator';
  driver.activeTurn=active?'acting':null;
  driver.on('diagnostic',d=>diagnostics.push(d));
  const owner={runRef:'run',observePublic(){},captureMissionObjectives(){},
    tacticsDigest:{consume(){}},queueTacticsDigest(){},roles:{interaction:{
      deliver:async messages=>{interaction.push(...messages);}
    }},record:async()=>{}};
  const base=new LeanPlayerTransport(child,{timeoutMs:1500,emitText:raw=>
    ThreeRoleClient.prototype.fanout.call(owner,raw,text=>driver.deliver(text),{ticketScope:'episode'})});
  const give=msg=>child.stdout.write(JSON.stringify(msg)+'\n');
  const transport=new SerializedTransport(base,{ticketScope:'episode'});
  driver.transport=transport;
  driver.transportReady=Promise.resolve();
  give({type:'ready',request_completion:'delivery_complete'});
  child.stdin.on('data',data=>{for(const row of data.toString().trim().split('\n'))wire.push(JSON.parse(row));});
  let serial=0;
  const action=async(options={})=>{
    const begin=wire.length;
    driver.receive({id:'tool-'+(++serial),method:'item/tool/call',params:{threadId:'operator',turnId:driver.activeTurn,
      tool:'scapi_action',arguments:{op:'camera',args:{x:20,y:80},...options}}});
    const match=(row,index)=>index>=begin&&row.op===(options.op??'camera');
    await until(()=>wire.some(match));
    return wire.find(match).id;
  };
  const reply=(id,feedback={})=>{
    give({type:'response',id,result:{status:'applied'},feedback:{revision:3,...feedback}});
    give({type:'delivery_complete',id});
  };
  t.after(()=>{gate?.resolve({turnId:'acting'});child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();});
  return {base,driver,rpc,submitted,calls,wire,diagnostics,interaction,give,action,reply};
}

const notify=(rpc,method,params)=>rpc.emit('message',{method,params:{threadId:'operator',...params}});
function readReferences(rpc,count){
  for(let id=1;id<=count;id++){
    rpc.emit('message',{id,method:'item/tool/call',params:{
      threadId:'operator',turnId:'acting',tool:'scapi_reference',arguments:{source:'manual',mode:'index'}}});
    assert.equal(rpc.last.id,id);
    assert.equal(rpc.last.result.success,true);
  }
}

test('Operator may omit a wait reason and select wake conditions without weakening finish',async t=>{
  const {driver,rpc,wire,diagnostics,action,reply}=setup(t);
  const wait={op:'wait_until',args:{timeout_ms:13000}};
  const blocked=[
    [{...wait,purpose:null},'wait_purpose_required'],
    [{...wait,purpose:'\\r\\n\\n'},'wait_purpose_required'],
    [{...wait,purpose:'—'},'wait_purpose_required'],
    [{...wait,purpose:'\\u2063\\x0a'},'wait_purpose_required'],
    [{...wait,purpose:' \u2063\n\u200b'},'wait_purpose_required'],
    [{op:'finish',args:{}},'finish_purpose_required'],
    [{op:'finish',purpose:'\u2063',args:{}},'finish_purpose_required'],
  ];
  for(const [args,reason] of blocked){
    const id='denied-'+diagnostics.length;
    driver.receive({id,method:'item/tool/call',params:{
      threadId:'operator',turnId:'acting',tool:'scapi_action',arguments:args}});
    await next();
    assert.equal(wire.length,0);
    await driver.actionTail;
    assert.equal(rpc.last.id,id);
    assert.deepEqual(JSON.parse(rpc.last.result.contentItems[0].text).result,
      {status:'rejected',reason,command_sent:false,automatic_retry:false});
    assert.ok(diagnostics.some(d=>d.kind==='action_resolution'&&d.callId===id&&d.reason===reason));
  }
  for(const args of [wait,{...wait,args:{...wait.args,wake_on_threat:false}},
    {...wait,purpose:'Expected attack',args:{...wait.args,wake_on_threat:false,
      event_kinds:['own_under_attack']}},
    {...wait,purpose:'等待生产完成',args:{timeout_ms:30000,wake_on_threat:true}},
    {...wait,purpose:'Wait for the transport to land'}, {op:'camera',args:{x:10,y:14}}]){
    const id=await action(args);
    assert.deepEqual(wire.find(row=>row.id===id),{...args,id});
    const log=diagnostics.findLast(d=>d.kind==='public_tool_call');
    assert.deepEqual(log.arguments,args);
    reply(id);
    await driver.actionTail;
  }
});

test('a wait without default threat wake still delivers attack info and ACKs only after acceptance',async t=>{
  const gate=Promise.withResolvers();
  const {base,driver,wire,submitted,action,give}=setup(t,{gate});
  const id=await action({op:'wait_until',args:{timeout_ms:4000,wake_on_threat:false}});
  give(packet(31,{source:'events',update:'append',result:{event_count:1,events:[
    {kind:'own_under_attack',sequence:31,observed_tick_ms:3000}]}}));
  await until(()=>submitted.length===1);
  assert.equal(submitted[0].method,'turn/steer');
  const records=JSON.parse(submitted[0].params.input[0].text)[0].records;
  assert.equal(records.find(r=>r.source==='events').result.events[0].kind,'own_under_attack');
  assert.equal(wire.some(x=>x.type==='delivery_ack'),false);
  gate.resolve({turnId:'acting'});
  await base.deliveryTail;
  assert.deepEqual(wire.filter(x=>x.type==='delivery_ack'),[{type:'delivery_ack',delivery_id:'31'}]);
  give({type:'response',id,result:{status:'timeout',triggered_by:'timeout',command_sent:false}});
  give({type:'delivery_complete',id});
  await driver.actionTail;
});

test('an explicit Operator finish reason reaches the worker unchanged',async t=>{
  const {driver,wire,action,give}=setup(t);
  const request={op:'finish',args:{},purpose:'End the completed session'};
  const id=await action(request);
  assert.deepEqual(wire.find(row=>row.id===id),{...request,id});
  give({type:'response',id,result:{status:'finished',actions_disarmed:true}});
  give({type:'delivery_complete',id});
  await driver.actionTail;
});

test('combat stays in the same turn across calls 28 and 29 with an empty reply and pending input',async t=>{
  const gate=Promise.withResolvers();
  const {rpc,driver,base,wire,submitted,action,give,reply}=setup(t,{gate});
  notify(rpc,'turn/started',{turn:{id:'acting'}});
  readReferences(rpc,27);
  const id=await action({compact_feedback:true});
  const battle=packet(40,snapshot(3000),{source:'events',update:'append',result:{event_count:2,events:[
    {kind:'own_under_attack',sequence:1,observed_tick_ms:3000},
    {kind:'visible_death',sequence:2,relation:'own',category:'unit',entity_token:'entity:1234567890abcdef',
      name:'Zerg Hydralisk',observed_tick_ms:3000}]}});
  give(battle);
  await until(()=>submitted.length===1);
  assert.equal(submitted[0].method,'turn/steer');
  assert.equal(submitted[0].params.expectedTurnId,'acting');
  const records=JSON.parse(submitted[0].params.input[0].text)[0].records;
  assert.deepEqual(records.find(r=>r.source==='events').result.events.map(e=>e.kind),
    ['own_under_attack','visible_death']);
  reply(id);
  await driver.actionTail;
  const replies=[rpc.last];
  // An empty message does not imply turn/completed. Keep the steer in flight.
  notify(rpc,'item/completed',{turnId:'acting',item:{type:'agentMessage',id:'empty',text:''}});
  const nextId=await action({op:'wait_until',purpose:'Watch for an incoming attack',
    args:{timeout_ms:250,event_kinds:['own_under_attack']}});
  give({type:'response',id:nextId,result:{status:'woken',triggered_by:'event_kind',
    command_sent:false,automatic_retry:false},feedback:{revision:3}});
  give({type:'delivery_complete',id:nextId});
  await driver.actionTail;
  replies.push(rpc.last);
  assert.equal(driver.activeTurn,'acting');
  assert.equal(wire.some(x=>x.type==='delivery_ack'),false);
  gate.resolve({turnId:'acting'});
  await base.deliveryTail;
  assert.deepEqual(wire.filter(x=>x.type==='delivery_ack'),[{type:'delivery_ack',delivery_id:'40'}]);
  assert.deepEqual(submitted.map(x=>x.method),['turn/steer']);
  assert.deepEqual(replies.map(x=>x.id),['tool-1','tool-2']);
  const flagged=[];
  for(const [i,{result}] of replies.entries()){
    assert.equal(result.success,true);
    const body=JSON.parse(result.contentItems[0].text);
    assert.equal(body.result.status,i===0?'applied':'woken');
    assert.equal(body.feedback.revision,3);
    if(Object.hasOwn(body,'turn_checkpoint_recommended'))flagged.push(28+i);
  }
  assert.deepEqual(flagged,[]);
});

test('a completed quiet turn stays idle until a real observation starts one new turn',async t=>{
  const {rpc,driver,base,wire,submitted,action,give,reply}=setup(t);
  notify(rpc,'turn/started',{turn:{id:'acting'}});
  give(packet(1,snapshot(1000)));
  await base.deliveryTail;
  readReferences(rpc,27);
  const id=await action();
  reply(id);
  await driver.actionTail;
  const body=JSON.parse(rpc.last.result.contentItems[0].text);
  assert.equal(body.result.status,'applied');
  notify(rpc,'turn/completed',{turn:{id:'acting',status:'completed'}});
  assert.equal(driver.activeTurn,null);
  // Wait past the old 250 ms restart even when the host is connected and idle.
  await new Promise(resolve=>setTimeout(resolve,350));
  await driver.inputTail;
  assert.deepEqual(submitted.map(x=>x.method),['turn/steer']);
  assert.equal(Object.hasOwn(body,'turn_checkpoint_recommended'),false);
  give(packet(2,snapshot(2000)));
  await base.deliveryTail;
  assert.equal(driver.activeTurn,'new');
  assert.deepEqual(submitted.map(x=>x.method),['turn/steer','turn/start']);
  assert.equal(JSON.parse(submitted[1].params.input[0].text)[0].delivery_id,'2');
  assert.deepEqual(wire.filter(x=>x.type==='delivery_ack').map(x=>x.delivery_id),['1','2']);
});

for(const gathering of ['mineral','gas']){
  test('operator routes one '+gathering+' worker selection without substituting a coordinate',async t=>{
    const {action,give,driver,wire,rpc,interaction}=setup(t);
    const id=await action({op:'select_at',args:{gathering}});
    assert.deepEqual(wire[0].args,{gathering});
    const selection={pid:3,process_creation:'134389552027987843',epoch:8,generation:2,count:1};
    give({type:'response',id,result:{status:'selected',selection},feedback:{revision:3,
      selection:{fresh:true,result:{selection,owned:true,members:[{entity_token:unit,gathering,
        position_basis:'gathering_site',position:{x:120,y:90},bounds_px:[8,9,8,10]}]}}}});
    give({type:'delivery_complete',id});
    await driver.actionTail;
    const shown=JSON.parse(rpc.last.result.contentItems[0].text);
    assert.deepEqual(shown.result.selection,{...selection,host_ticket_scope:'episode'});
    assert.equal(shown.feedback.selection.result.members[0].gathering,gathering);
    assert.equal(wire.length,1);
    assert.equal(interaction.length,0);
  });
}

test('compact feedback is opt-in, validated and local to the tool response',async t=>{
  const {action,reply,driver,wire,rpc}=setup(t);
  const id=await action({compact_feedback:true});
  assert.equal(Object.hasOwn(wire[0],'compact_feedback'),false);
  const common={pid:2,process_creation:'134389552027987843',epoch:8,selection_generation:2,card_generation:7};
  const buttons=[1,4].map(slot=>({slot,button:{...common,slot}}));
  reply(id,{command_card:{fresh:true,result:{status:'observed',buttons}},
    placement_grid:{status:'observed',grid:['GRF']}});
  await driver.actionTail;
  const shown=JSON.parse(rpc.last.result.contentItems[0].text).feedback;
  assert.deepEqual(shown.command_card.result.button_base,common);
  assert.deepEqual(shown.placement_grid.grid,['GRF']);
  assert.equal(shown.placement_grid.color_rows,undefined);
  driver.receive({id:'bad',method:'item/tool/call',params:{threadId:'operator',tool:'scapi_action',
    arguments:{op:'camera',args:{x:0,y:0},compact_feedback:'true'}}});
  await driver.actionTail;
  assert.equal(wire.length,1);
  assert.equal(rpc.last.id,'bad');
  assert.equal(JSON.parse(rpc.last.result.contentItems[0].text).reason,'invalid_public_arguments');
});

test('a diagnostic listener cannot swallow a known result or fabricate acceptance',async t=>{
  const {action,reply,give,driver,base,rpc,calls,wire}=setup(t);
  driver.on('diagnostic',d=>{if(d.kind==='action_input_order')throw new Error('diagnostic fixture');});
  const id=await action();
  give(packet(8,snapshot(301)));
  reply(id);
  await driver.actionTail;
  await base.deliveryTail;
  assert.equal(JSON.parse(rpc.last.result.contentItems[0].text).result.status,'applied');
  assert.deepEqual(calls,['turn/steer','respond']);
  assert.deepEqual(wire.slice(1),[{type:'delivery_ack',delivery_id:'8'}]);
});

test('a fresh screen reaches steer before tool result while actual receipt is still withheld',async t=>{
  const gate=Promise.withResolvers();
  const {action,give,reply,driver,base,calls,submitted,rpc,wire,interaction,diagnostics}=setup(t,{gate});
  const id=await action();
  give(packet(10,snapshot(1150)));
  reply(id);
  await until(()=>calls.includes('respond'));
  assert.deepEqual(calls,['turn/steer','respond']);
  assert.equal(submitted[0].params.expectedTurnId,'acting');
  const input=JSON.parse(submitted[0].params.input[0].text)[0].records[0].result;
  assert.equal(input.observed_tick_ms,1150);
  assert.deepEqual(input.units[unit].bounds_px,[8,9,8,10]);
  assert.equal(driver.informationState.view??null,null);
  assert.equal(wire.length,1);
  assert.equal(JSON.parse(rpc.last.result.contentItems[0].text).result.status,'applied');
  const order=diagnostics.find(x=>x.kind==='action_input_order');
  assert.equal(order.delivery_id,'10');
  assert.equal(order.submitted_before_result,true);
  assert.equal(interaction.length,0);
  gate.resolve({turnId:'acting'});
  await base.deliveryTail;
  assert.equal(driver.informationState.view.observed_tick_ms,1150);
  assert.deepEqual(wire.slice(1),[{type:'delivery_ack',delivery_id:'10'}]);
});

test('queued input gets one dispatch opportunity, never waits on the tool it would unblock',async t=>{
  const {action,give,reply,driver,base,calls,diagnostics,wire}=setup(t);
  const gate=Promise.withResolvers();
  driver.inputTail=gate.promise;
  const id=await action();
  give(packet(5,snapshot(610)));
  reply(id);
  await until(()=>calls.includes('respond'));
  assert.deepEqual(calls,['respond']);
  assert.equal(wire.length,1);
  assert.equal(diagnostics.find(x=>x.kind==='action_input_order').submitted_before_result,false);
  gate.resolve();
  await base.deliveryTail;
  assert.deepEqual(calls,['respond','turn/steer']);
  assert.equal(wire[1].delivery_id,'5');
});

test('a runnable delayed input can start before result, without waiting for acceptance',async t=>{
  const {action,give,reply,driver,base,calls}=setup(t);
  const id=await action();
  const gate=Promise.withResolvers();
  driver.inputTail=gate.promise;
  give(packet(20,snapshot(1840)));
  setImmediate(gate.resolve);
  reply(id);
  await driver.actionTail;
  await base.deliveryTail;
  assert.deepEqual(calls,['turn/steer','respond']);
});

test('background callback failure before a later known response cannot replace or retry that response',async t=>{
  const {action,give,reply,driver,base,calls,rpc,wire}=setup(t);
  base.setInformationEmitter(async()=>{throw new Error('fixture delivery error');});
  const id=await action();
  give(packet(6,snapshot(700)));
  await base.deliveryTail;
  assert.ok(base.deliveryError);
  assert.equal(base.blocked,true);
  reply(id);
  await driver.actionTail;
  assert.deepEqual(calls,['respond']);
  assert.equal(JSON.parse(rpc.last.result.contentItems[0].text).result.status,'applied');
  assert.equal(wire.length,1);
  await assert.rejects(base.request({op:'camera'}),/fixture delivery error/);
});

test('idle / long reasoning still accepts automatic input without tool calls, superseded input never ACKs',async t=>{
  const {give,driver,base,calls,wire}=setup(t,{active:false});
  give(packet(30,snapshot(2000)));
  await base.deliveryTail;
  assert.equal(driver.activeTurn,'new');
  give(packet(31,snapshot(2010)));
  await base.deliveryTail;
  assert.deepEqual(calls,['turn/start','turn/steer']);
  base.setInformationEmitter(raw=>driver.deliver(raw,{guard:()=>false}));
  give(packet(32,snapshot(2050)));
  await base.deliveryTail;
  assert.deepEqual(wire.map(r=>r.delivery_id),['30','31']);
  assert.equal(driver.informationState.view.observed_tick_ms,2010);
});

test('a stale active turn permits only the established explicit rejection fallback',async t=>{
  const {base,give,rpc,calls,wire}=setup(t);
  const request=rpc.request.bind(rpc);
  rpc.request=(method,params)=>{
    if(method==='turn/steer'){
      calls.push(method);
      return Promise.reject(Object.assign(new Error('no active turn'),{code:-32600}));
    }
    return request(method,params);
  };
  give(packet(35,snapshot(2080)));
  await base.deliveryTail;
  assert.deepEqual(calls,['turn/steer','turn/start']);
  assert.equal(wire.length,1);
});

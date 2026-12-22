// Exercise the production coordinator and both serialized model-input queues.
// The peer RPC is local. No game, account, live model or player history is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {ThreeRoleClient,RoleInput} from '../coordinator.mjs';
import {RoleDelivery,projectDelivery} from '../role_delivery.mjs';
import {rolePrompt,roleTools} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

const replace=(source,result)=>({source,update:'replace',result});
const resources=minerals=>replace('resources',{status:'observed',minerals,gas:7});
const events=(...rows)=>({source:'events',update:'append',result:{events:rows,event_count:rows.length}});
const view=x=>replace('observe_view',{status:'observed',observed_tick_ms:100,
  units:{probe:{relation:'enemy',appearance_token:'sprite:194',position:{x,y:1291}}},
  visible_effects:[{kind:'recall',visible_bounds_px:{left:20,top:30,right:44,bottom:60}}]});
const move=x=>({source:'observe_view',update:'patch',result:{set:{'/units/probe/position/x':x},remove:[]}});
const packet=(...records)=>({type:'information',run_ref:'r',records});
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

function fixture(t){
  const received={operator:[],tactics:[],interaction:[]},audit=[];
  let id=0,now=0;
  const rpc={async request(method,p){
    received[p.threadId].push(...JSON.parse(p.input[0].text));
    return method==='turn/steer'?{turnId:p.expectedTurnId}:{turn:{id:'turn'}};
  }};
  const c=new ThreeRoleClient({rpc,store:{async append(type,entry){audit.push({type,...entry});}}});
  c.runRef='r';
  c.session={episodeId:'e',generation:'g',phase:'playing',runRef:'r',actionsAllowed:true};
  c.tacticsDigest.now=()=>now;
  for(const role of ['tactics','interaction']){
    c.roles[role]=new RoleInput(c,role,role,{compactModelInput:true});
    c.roles[role].activeTurn='turn';c.bindings.set(role,role);
  }
  const binding=c.createOperatorBinding({thread:{id:'operator'},instructionSources:[]},{});
  c.operator=binding.driver;c.operatorRpc=binding.facade;c.roles.operator=binding.role;
  c.operator.activeTurn='turn';c.bindings.set('operator','operator');
  const settle=async()=>{await Promise.all([c.operator.inputTail,c.roles.tactics.tail,c.roles.interaction.tail]);await tick();};
  const send=async(...records)=>{
    now+=16000;
    const result=await c.fanout(JSON.stringify([{...packet(...records),delivery_id:String(++id)}]),
      text=>c.operator.deliver(text));
    await settle();
    return result;
  };
  const set=(role,args)=>{
    const result=c.configureDelivery(role,{threadId:role,turnId:'turn',arguments:args});
    assert.equal(result.status,'ok');
    return result;
  };
  t.after(()=>{c.watch.cancel('cleanup');c.roles.tactics.retire();c.clearRouteTimers('cleanup');});
  return {c,rpc,received,audit,set,send,settle};
}

test('independent categories filter mixed pages, tactical summaries, tips and future feeds',async t=>{
  const {c,received,set,send,settle}=fixture(t);
  set('operator',{all:false,enable:['resources','losses']});
  set('tactics',{all:false,enable:['mission','own']});
  const rows=[{kind:'text',text:'mission line',sequence:1},
    {kind:'own_under_attack',sequence:2},{kind:'visible_death',sequence:3,category:'unit',relation:'enemy'},
    {kind:'future_alarm',sequence:4},{kind:'vespene_geyser_depleted',sequence:5}];
  await send(view(1995),resources(57),replace('events_head',{event_count:5}),events(...rows),
    replace('future_scanner',{secret:123}),replace('own_units',{status:'observed',units:{}}));
  assert.deepEqual(received.operator[0].records.map(r=>r.source),['resources','events']);
  assert.deepEqual(received.operator[0].records[1].result,{events:[rows[2],rows[4]]});
  assert.match(JSON.stringify(received.tactics),/mission line/);
  assert.doesNotMatch(JSON.stringify(received.tactics),/minerals|enemy_observed|future_|visible_death|probe|under_attack/);
  assert.match(JSON.stringify(received.interaction),/mission line/);
  assert.doesNotMatch(JSON.stringify(received.interaction),/minerals|future_|visible_death|probe/);
  const count=received.operator.length;
  for(const type of ['tips','context','new_auto_type'])
    await c.operator.deliver(JSON.stringify([{type,run_ref:'r',result:{secret:42}}]));
  await settle();
  assert.equal(received.operator.length,count);
});

test('no camera action: accept hidden patches, refresh one current view, rebase the next live patch',async t=>{
  const {c,received,set,send,settle}=fixture(t);
  await send(view(1995));
  set('operator',{disable:['view']});
  const count=received.operator.length;
  for(const x of [1996,1997,2001,2011]){
    const result=await send(move(x));
    assert.equal(result.status,'filtered_by_role');
    assert.equal(result.modelInputBytes,0);
    assert.equal(result.turnId,undefined);
  }
  assert.equal(received.operator.length,count);
  assert.equal(c.operator.informationState.view.units.probe.position.x,2011);
  set('operator',{enable:['view']});
  await settle();
  assert.equal(received.operator.length,count+1);
  const row=received.operator.at(-1).records[0];
  assert.equal(row.update,'replace');
  assert.equal(row.restored_from_cache,true);
  assert.equal(row.result.units.probe.position.x,2011);
  assert.doesNotMatch(JSON.stringify(row),/1996|1997|2001|recall/);
  assert.equal(c.operator.informationState.view.visible_effects.length,1);
  await send(move(2019));
  assert.equal(received.operator.at(-1).records[0].update,'replace');
  assert.equal(received.operator.at(-1).records[0].result.units.probe.position.x,2019);
  assert.equal(c.actionSeq,0);
});

test('close and reopen before queued input publishes: no old event, fresh state, no stale recovery',async t=>{
  const {c,received,set,send,settle}=fixture(t);
  await send(resources(11));
  const block=deferred(),old=packet(events({kind:'text',text:'muted during backlog',sequence:1}),
    events({kind:'enemy_in_view',sequence:2}),resources(73));
  c.operator.inputTail=block.promise;c.roles.tactics.tail=block.promise;
  const op=c.operator.deliver(JSON.stringify([old]));
  const tac=c.roles.tactics.deliver([packet(old.records[0])]);
  for(const role of ['operator','tactics']){
    set(role,{all:false});set(role,{all:true});
  }
  block.resolve();
  for(const result of await Promise.all([op,tac]))assert.equal(result.status,'filtered_by_role');
  await settle();
  assert.doesNotMatch(JSON.stringify(received),/muted during backlog|enemy_in_view/);
  assert.equal(c.operator.informationState.recoveryMessage().recent_threats,undefined);
  assert.equal(received.operator.at(-1).records.find(r=>r.source==='resources').result.minerals,73);
});

test('both recovery routes keep readiness, discard muted content, preserve independent player control',async t=>{
  const {c,received,set,send,settle}=fixture(t);
  await send(view(1995),resources(500),events({kind:'enemy_in_view',sequence:1}));
  for(const role of ['operator','tactics'])set(role,{all:false});
  const op=c.operator;
  await op.deliver(JSON.stringify([{protection:{ready_required:true}}]),{recoveryRun:'r',recoveryGeneration:'gen'});
  c.deliverRoleRecovery('tactics',c.roles.tactics,{current:()=>true,run:'r',generation:'gen',episodeId:'e'});
  await settle();
  for(const role of ['operator','tactics']){
    const recovery=received[role].at(-1);
    assert.deepEqual(recovery.records,[]);
    assert.equal(recovery.ready_required??recovery.protection.ready_required,true);
    assert.doesNotMatch(JSON.stringify(recovery),/enemy_in_view|minerals|probe|recall/);
    await c.deliverRole(role,[{type:'player_command_update',task_text:'player pause'},
      {type:'session_readiness_request',challenge_id:'ch',briefing:'muted story',ready_required:true}]);
    assert.equal(received[role].at(-2).task_text,'player pause');
    assert.equal(received[role].at(-1).challenge_id,'ch');
    assert.equal(received[role].at(-1).briefing,undefined);
  }
});

test('visible mixed batch needs RPC receipt, no premature cache commit or hidden duplicate delivery',async t=>{
  const {c,received,set,rpc}=fixture(t);
  set('operator',{disable:['view']});
  const block=deferred(),started=deferred(),request=rpc.request;
  rpc.request=async(method,p)=>{started.resolve();await block.promise;return request(method,p);};
  const body=JSON.stringify([{...packet(view(1777),resources(321)),delivery_id:'55'}]);
  let done=false;
  const pending=c.operator.deliver(body).then(r=>{done=true;return r;});
  await started.promise;
  assert.equal(done,false);
  assert.equal(c.operator.informationState.view,undefined);
  block.resolve();
  const receipt=await pending;
  assert.equal(receipt.turnId,'turn');
  assert.equal(c.operator.informationState.view.units.probe.position.x,1777);
  assert.equal(await c.operator.deliver(body),receipt);
  assert.equal(received.operator.length,1);
  assert.deepEqual(received.operator[0].records.map(r=>r.source),['resources']);
});

test('a failed active turn cannot resubmit an input after mute, nor refresh an old episode',async t=>{
  const {c,received,set,send,rpc,settle}=fixture(t);
  await send(resources(9));
  const before=received.operator.length;
  const block=deferred(),started=deferred();
  rpc.request=async(method,p)=>{
    assert.equal(method,'turn/steer');assert.equal(p.threadId,'operator');
    started.resolve();await block.promise;throw Object.assign(new Error('no active turn'),{code:-32600});
  };
  const queued=c.operator.deliver(JSON.stringify([packet(resources(71))]));
  await started.promise;
  set('operator',{all:false});block.resolve();
  assert.equal((await queued).status,'filtered_by_role');
  c.operator.activeTurn='turn';
  set('operator',{all:true});c.session.episodeId='new';
  await settle();
  assert.equal(received.operator.length,before);
});

test('category list is exhaustive for the public tool, disappears from Interaction and is searchable',()=>{
  const policy=new RoleDelivery(),input=packet(replace('unannounced_feed',{future:1}));
  assert.equal(projectDelivery([input],policy)[0],input);
  policy.change({all:false});
  assert.deepEqual(projectDelivery([input,{type:'unannounced_notice'}],policy),[]);
  assert.equal(roleTools('interaction').some(x=>x.name==='scapi_delivery'),false);
  const manual=readPlayerReference({mode:'topic',query:'delivery'});
  assert.equal(manual.status,'ok');
  const body=manual.excerpts.map(e=>e.text).join(' ');
  for(const role of ['operator','tactics']){
    const tool=roleTools(role).find(x=>x.name==='scapi_delivery');
    assert.match(rolePrompt(role),/scapi_delivery/);
    assert.deepEqual(tool.inputSchema.properties.enable.items.enum,policy.settings().disabled);
    for(const key of policy.settings().disabled)assert.ok(body.includes('`'+key+'`'),key);
  }
});

test('reopening status cannot mistake cached startup context for a duplicate wire receipt',async t=>{
  const {c,set,settle,received}=fixture(t);
  set('operator',{all:false});
  const context={type:'context',delivery_id:'1',run_ref:'r',settings:{actions:{configured_interval_ms:334}}};
  const body=JSON.stringify([context]);
  const receipt=await c.operator.deliver(body);
  assert.equal(receipt.status,'filtered_by_role');
  set('operator',{enable:['status']});
  await settle();
  assert.equal(received.operator.length,1);
  assert.equal(received.operator[0].delivery_id,undefined);
  assert.equal(received.operator[0].restored_from_cache,true);
  assert.deepEqual(received.operator[0].settings,context.settings);
  assert.equal(await c.operator.deliver(body),receipt);
  assert.equal(received.operator.length,1);
});

test('only cache sampled after a reopen may accompany future action feedback',t=>{
  t.mock.method(Date,'now',()=>5000);
  const delivery=new RoleDelivery();
  delivery.change({disable:['resources']});
  delivery.change({enable:['resources']});
  const sample=at=>({fresh:false,observed_at_utc:new Date(at).toISOString()});
  assert.equal(delivery.allowsFeedback('resources',sample(0)),false);
  assert.equal(delivery.allowsFeedback('resources',{fresh:false}),false);
  assert.equal(delivery.allowsFeedback('resources',sample(5001)),true);
  assert.equal(delivery.allowsFeedback('resources',{fresh:true}),true);
});

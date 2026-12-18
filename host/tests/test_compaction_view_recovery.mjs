// Real Operator driver, including the pause barrier, recovery delivery and
// readiness gate. Only the native transport and the model RPC are in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {CodexPlayerDriver} from '../codex_player_driver.mjs';
import {PlayerInformationState} from '../player_information_state.mjs';

const unit='entity:0123456789abcdef';
const fighters=(cell=1)=>({enemy:{count:1,cells:[cell]}});
const area={kind:'dark_swarm',visible_bounds_px:{left:20,top:31,right:65,bottom:75}};
const frame=()=>({status:'observed',observed_tick_ms:10,
  units:{[unit]:{relation:'enemy',position:{x:12,y:50},visible_states:['stasis_field','plagued']}},
  interceptors:fighters(),visible_effects:[area]});
const replace=result=>({source:'observe_view',update:'replace',result});
const patch=(set,remove=[])=>({source:'observe_view',update:'patch',result:{set,remove}});
const move=cell=>patch({'/interceptors/enemy/cells/0':cell});
const message=(record,extra)=>({type:'information',run_ref:'run',records:[record],...extra});
const encode=msg=>JSON.stringify([msg]);
const first=text=>JSON.parse(text)[0].records[0];

function setup({compact=true,menu=false}={}){
  const inputs=[],controls=[],replies=[];
  const rpc=Object.assign(new EventEmitter(),{
    async request(method,{threadId,input}){
      assert.equal(threadId,'operator');
      assert.equal(method,inputs.length?'turn/steer':'turn/start');
      inputs.push(JSON.parse(input[0].text)[0]);
      return method==='turn/start'?{turn:{id:'turn'}}:{turnId:'turn'};
    },
    respond(id,result){replies.push([id,result.success]);},
  });
  const driver=new CodexPlayerDriver(rpc,{compactModelInput:compact,ownsRpc:false,tacticalOwnsMenu:()=>menu});
  driver.threadId='operator';
  driver.transport={
    async control({phase,thread_id,run_ref,generation}){
      assert.equal(thread_id,driver.threadId);
      assert.equal(run_ref,'run');
      assert.equal(generation,driver.protection.generation);
      controls.push(phase);
      if(phase==='start')return {status:'compacting',pause_confirmed:true};
      if(phase==='complete')return {status:'awaiting_ready',pause_confirmed:true,delivery_barrier:'1'};
      assert.equal(phase,'ready');
      return {status:'resumed',native_resume_confirmed:true,gameplay_allowed:true};
    },
    async deliveredThrough(id){assert.equal(id,'1');controls.push('barrier');},
  };
  const send=async(record,extra)=>{
    await driver.deliver(encode(message(record,extra)));
    return inputs.at(-1).records[0];
  };
  const compactView=async()=>{
    const params={threadId:driver.threadId,turnId:'turn',item:{type:'contextCompaction',id:'compact'}};
    driver.startCompaction(params);
    await driver.protectionTail;
    driver.completeCompaction(params);
    if(menu)await driver.inputTail;
    else await driver.recoveryTask;
    const recovery=inputs.at(-1);
    assert.equal(recovery.type,'context_recovery');
    assert.doesNotMatch(JSON.stringify(recovery),/interceptors|visible_effects|stasis_field|plagued|dark_swarm/);
    assert.equal(recovery.records[0].result.observed_tick_ms,10);
    assert.deepEqual(controls,menu?[]:['start','complete','barrier']);
    if(menu)return;
    const ready=(id,generation)=>driver.receive({method:'item/tool/call',id,params:{
      threadId:driver.threadId,tool:'scapi_context_ready',arguments:{run_ref:'run',generation,ready:true}}});
    ready('old','stale');
    ready('new',recovery.generation);
    await driver.protection.readyTask;
    assert.deepEqual(replies,[['old',false],['new',true]]);
    assert.deepEqual(controls,['start','complete','barrier','ready']);
    assert.equal(driver.protection.phase,'resumed');
  };
  return {driver,send,compactView,inputs,rpc};
}

for(const [name,initial,changes,expected] of [
  ['first sight',{},patch({'/interceptors/enemy':fighters().enemy}),fighters()],
  ['movement',fighters(),move(5),fighters(5)],
  ['redistribution',{enemy:{count:8,cells:[5,6],cell_counts:[0,0,0,0,7,1,0,0,0],trend:'W'}},
    patch({'/interceptors/enemy/cell_counts/4':1,'/interceptors/enemy/cell_counts/5':7,
      '/interceptors/enemy/trend':'E'}),
    {enemy:{count:8,cells:[5,6],cell_counts:[0,0,0,0,1,7,0,0,0],trend:'E'}}],
  ['disappearance',fighters(),patch({},['/interceptors/enemy']),{}],
]){
  test('accepted recovery followed by interceptor '+name,async()=>{
    const {driver,send,compactView}=setup();
    await send(replace({...frame(),interceptors:initial}),{delivery_id:'1'});
    await compactView();
    const next=await send(changes,{delivery_id:'2'});
    assert.equal(next.update,'replace');
    assert.deepEqual(next.result.interceptors,expected);
    assert.deepEqual(next.result.visible_effects,[area]);
    assert.deepEqual(next.result.units[unit].visible_states,frame().units[unit].visible_states);
    assert.deepEqual(driver.informationState.view,next.result);
    assert.equal((await send(patch({'/observed_tick_ms':12}))).update,'patch');
    assert.ok(!driver.failed);
  });
}

test('live area and attached spell changes preserve indexes after a menu-owned compaction',async()=>{
  const {driver,send,compactView}=setup({compact:false,menu:true});
  await send(replace(frame()));
  await compactView();
  const next=await send(patch({'/visible_effects/0/visible_bounds_px/left':22,
    ['/units/'+unit+'/visible_states/1']:'irradiated'}));
  assert.equal(next.update,'replace');
  assert.deepEqual(next.result.units[unit].visible_states,['stasis_field','irradiated']);
  assert.equal(next.result.visible_effects[0].visible_bounds_px.left,22);
  assert.deepEqual(driver.informationState.view,next.result);
  assert.equal((await send(patch({'/visible_effects':[]}))).update,'patch');
  assert.deepEqual(driver.informationState.view.visible_effects,[]);
});

test('replay, a busy read and a superseded submission cannot consume the next live replacement',async()=>{
  const {driver,send,compactView,rpc}=setup();
  await send(replace(frame()),{delivery_id:'1'});
  await compactView();
  const historical=await send(patch({'/visible_effects/0/kind':'psionic_storm'},['/interceptors/enemy']),
    {historical:true,replayed:true});
  assert.doesNotMatch(JSON.stringify(historical),/psionic_storm|visible_effects|interceptors/);
  await send(replace({status:'rejected',reason:'busy'}));
  const wait=Promise.withResolvers(),entered=Promise.withResolvers(),request=rpc.request;
  rpc.request=()=>{entered.resolve();return wait.promise;};
  let current=true;
  const pending=driver.deliver(encode(message(patch({'/observed_tick_ms':11}))),{guard:()=>current});
  await entered.promise;
  assert.equal(driver.informationState.view.observed_tick_ms,10);
  current=false;
  wait.resolve({turnId:'turn'});
  assert.equal((await pending).status,'superseded');
  rpc.request=request;
  const result=await send(patch({'/observed_tick_ms':12}));
  assert.equal(result.update,'replace');
  assert.equal(result.result.visible_effects[0].kind,'psionic_storm');
  assert.deepEqual(result.result.interceptors,{});
});

test('normal prepare, receipt, cached recovery, dropped input and run change are transactional',()=>{
  const state=new PlayerInformationState();
  const prepare=(record,extra)=>state.prepare(encode(message(record,extra)));
  prepare(replace(frame())).commit();
  const cached=()=>state.prepare(encode(state.recoveryMessage()));
  cached(); // Unaccepted recovery must not change ordinary live delivery.
  const ordinary=prepare(move(3));
  assert.equal(first(ordinary.text).update,'patch');
  ordinary.commit();
  cached().commit();
  assert.deepEqual(state.view.interceptors,fighters(3));
  assert.throws(()=>prepare(patch({'/interceptors/unknown/count':3})),/no matching baseline/);
  const dropped=prepare(move(5));
  assert.equal(first(dropped.text).update,'replace');
  assert.deepEqual(state.view.interceptors,fighters(3));
  const accepted=prepare(move(6));
  assert.equal(first(accepted.text).update,'replace');
  accepted.commit();
  assert.equal(first(prepare(move(8)).text).update,'patch');
  cached().commit();
  prepare(replace({status:'observed',units:{}}),{run_ref:'new'}).commit();
  assert.throws(()=>prepare(move(7),{run_ref:'new'}),/no matching baseline/);
  assert.equal(first(prepare(patch({'/observed_tick_ms':1}),{run_ref:'new'}).text).update,'patch');
});

test('a blind gap is not a fresh view and cannot restore cached spells',async()=>{
  const {send,compactView}=setup();
  await send(replace(frame()),{delivery_id:'1'});
  await compactView();
  const blind=await send(patch({'/temporal':'last_observed_not_current','/status':'unavailable'}));
  assert.doesNotMatch(JSON.stringify(blind),/interceptors|visible_effects|stasis_field|plagued/);
  const current=await send(patch({'/status':'observed','/observed_tick_ms':20},['/temporal']));
  assert.equal(current.update,'replace');
  assert.deepEqual(current.result,{...frame(),observed_tick_ms:20});
});

test('an RPC failure cannot acknowledge a post-recovery change',async()=>{
  const {driver,send,compactView,rpc}=setup();
  await send(replace(frame()),{delivery_id:'1'});
  await compactView();
  rpc.request=async()=>{throw new Error('unconfirmed input');};
  await assert.rejects(send(move(8),{delivery_id:'2'}),/unconfirmed input/);
  assert.deepEqual(driver.informationState.view,frame());
  assert.equal(driver.lastReceipt.key,'["1"]');
  assert.match(driver.failed.message,/unconfirmed input/);
});

test('unconnected compaction during preparation holds the first input and never pauses a game',async()=>{
  const {driver,inputs,send}=setup();
  driver.transport=null;
  const params={item:{id:'before-binding'}};
  driver.startCompaction(params);
  const queued=send(replace(frame()),{delivery_id:'1'});
  await Promise.resolve();
  assert.equal(inputs.length,0);
  driver.completeCompaction(params);
  assert.deepEqual((await queued).result,frame());
  await send(replace(frame()),{delivery_id:'1'});
  assert.equal(inputs.length,1);
  assert.equal(driver.protection,null);
  assert.equal((await send(move(5))).update,'patch');
});

test('a same-run replay refreshes once, retaining all 1700 rows and the independent panel',()=>{
  const state=new PlayerInformationState(),full=frame();
  full.units=Object.fromEntries(Array.from({length:1700},(_,i)=>['entity:'+i.toString(16).padStart(16,'0'),
    {position:{x:i,y:100},visible_states:['irradiated']}]));
  const panel={source:'selected_panel',update:'replace',result:{panel:{name:'SCV',visible_states:['plagued']}}};
  const replay=state.prepare(encode(message(replace(full),{replayed:true,records:[replace(full),panel]})));
  assert.doesNotMatch(replay.text,/irradiated|plagued|interceptors|dark_swarm/);
  replay.commit();
  const receipt=state.prepare(encode(state.recoveryMessage()));
  assert.doesNotMatch(receipt.text,/irradiated|plagued|interceptors|dark_swarm/);
  receipt.commit();
  assert.deepEqual(state.states.get('selected_panel'),panel.result);
  const update=state.prepare(encode(message(move(8))));
  assert.deepEqual(first(update.text).result,{...full,interceptors:fighters(8)});
  update.commit();
  assert.equal(first(state.prepare(encode(message(move(9)))).text).update,'patch');
});

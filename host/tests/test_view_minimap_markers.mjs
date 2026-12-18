import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {ThreeRoleClient,RoleInput} from '../coordinator.mjs';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';
import {TACTICS_DROPPED_SOURCES} from '../tactics_macro_digest.mjs';
import {rolePrompt} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

const markerSource='view_minimap_markers';
const camera={x:1216,y:3328,width:640,height:376};
const replace=(source,result)=>({source,update:'replace',result});
const view=(where=camera)=>replace('observe_view',{status:'observed',count:0,units:{},terrain:{camera:where}});
const points=[[352,160],[288,224]].map(([x,y])=>({
  screen_position:{x,y},world_position:{x:x+camera.x,y:y+camera.y},
  visible_bounds:{left:x+camera.x-32,right:x+camera.x+32,top:y+camera.y-32,bottom:y+camera.y+32},
  terrain_observation:'unknown',type_status:'unknown',position_source:'minimap_region'}));
const markers=(where=camera,candidates=points)=>replace(markerSource,{status:'observed',camera:where,
  source:'player_visible_viewport',candidates,candidate_count:candidates.length,observed_tick_ms:4500});
const message=(records,extra={})=>({type:'information',run_ref:'live',records,...extra});
const prepare=(state,records,extra={})=>state.prepare(JSON.stringify([message(records,extra)]));
const cached=state=>state.recoveryMessage().records.find(r=>r.source===markerSource);

test('camera moves with zero live units deliver both marks only to Operator, without granting targets',async()=>{
  const input={tactics:[],interaction:[]};
  const host=new ThreeRoleClient({rpc:{async request(method,{threadId,input:batch,expectedTurnId}){
    input[threadId].push(...JSON.parse(batch[0].text));
    return method==='turn/start'?{turn:{id:threadId+'-turn'}}:{turnId:expectedTurnId};
  }},store:{async append(){}}});
  host.runRef='live';
  for(const role of Object.keys(input)){
    host.roles[role]=new RoleInput(host,role,role);host.bindings.set(role,role);
  }
  const state=new PlayerInformationState();
  let received;
  const ack=await host.fanout(JSON.stringify([message([view(),markers()])]),async value=>{
    const next=state.prepare(value);
    received=JSON.parse(compactInformationForModel(next.text,state))[0].records;
    next.commit();
    return {status:'operator-accepted'};
  });
  await tick();
  await Promise.all([host.roles.tactics.tail,host.roles.interaction.tail]);
  assert.equal(ack.status,'operator-accepted');
  assert.equal(state.view.count,0);
  assert.deepEqual(received.find(r=>r.source===markerSource).result.candidates,points);
  assert.ok(received.every(r=>!JSON.stringify(r).includes('entity_token')));
  assert.ok(TACTICS_DROPPED_SOURCES.includes(markerSource));
  for(const [role,batches] of Object.entries(input)){
    assert.ok(!JSON.stringify(batches).includes(markerSource));
    assert.ok(!JSON.stringify(host.recoveryRecordsForRole(role,{records:received})).includes(markerSource));
  }
  assert.equal(cached(state).result.candidate_count,2);
  assert.equal(cached(state).restored_from_cache,true);
});

test('the accepted camera owns the marker snapshot even when a pan is only a view patch',()=>{
  const state=new PlayerInformationState();
  prepare(state,[view(),markers()]).commit();
  const pan={source:'observe_view',update:'patch',result:{set:{'/terrain/camera/x':1200},remove:[]}};
  const pending=prepare(state,[pan]);
  assert.equal(cached(state).result.candidate_count,2);
  pending.commit();
  assert.equal(cached(state),undefined);
  const stale=prepare(state,[markers()]);
  assert.ok(!stale.text.includes('minimap_region'));
  stale.commit();
  assert.equal(cached(state),undefined);
  const moved={...camera,x:1200};
  prepare(state,[markers(moved,[])]).commit();
  assert.equal(cached(state).result.candidate_count,0);
  prepare(state,[view(),markers()]).commit();
  prepare(state,[replace(markerSource,{status:'unavailable',reason:'current_viewport_unavailable',camera})]).commit();
  assert.equal(cached(state),undefined);
  prepare(state,[markers()]).commit();
  assert.equal(cached(state).result.candidate_count,2);
  prepare(state,[replace('observe_view',{status:'unavailable',reason:'view_not_ready'})]).commit();
  assert.equal(cached(state),undefined);
});

test('historic or replayed marks never replace the current view or survive a session change',()=>{
  const state=new PlayerInformationState();
  prepare(state,[view(),markers(camera,[])]).commit();
  for(const flags of [{historical:true},{replayed:true},{historical:true,run_ref:'former',current_run_ref:'live'}]){
    const history=prepare(state,[markers()],flags);
    assert.ok(!history.text.includes('minimap_region'));
    history.commit();
    assert.equal(cached(state).result.candidate_count,0);
  }
  prepare(state,[view()],{run_ref:'replacement'}).commit();
  assert.equal(cached(state),undefined);
  const old=prepare(state,[markers()],{run_ref:'replacement',historical:true});
  old.commit();
  assert.equal(cached(state),undefined);
});

test('Operator guidance explains marker reports separately from the live roster and manual image queries',()=>{
  assert.match(rolePrompt('operator'),/view_minimap_markers/);
  const manual=readPlayerReference({mode:'topic',query:'automatic-information'});
  assert.equal(manual.status,'ok');
  assert.match(manual.excerpts[0].text,/view_minimap_markers/);
});

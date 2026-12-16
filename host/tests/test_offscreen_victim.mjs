import test from 'node:test';
import assert from 'node:assert/strict';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';
import {PlayerInformationState,normalizeAttackLocationMessages} from '../player_information_state.mjs';
import {tacticsAttackLocation} from '../tactics_macro_digest.mjs';

const alert=(sequence,fields={})=>({kind:'own_under_attack',location_alert:true,offscreen:true,
  sequence,observed_tick_ms:100,minimap_pixel:{x:70,y:350},camera_target:{x:640,y:624},...fields});
const message=(events,extra={})=>({type:'information',schema:'scapi.automatic-information.v1',
  run_ref:'game',records:[{source:'events',update:'append',result:{events}}],...extra});
const alerts=[alert(1,{victim_type_token:'type:abcdef'}),alert(2,{victim_type_token:'type:abcdef'}),
  alert(3,{victim_type_name:'Command Center'})];
const legacy=alert(4,{victim_entity_token:'entity:obsolete'});
const eventsOf=messages=>messages.flatMap(m=>m.records??[]).filter(r=>r.source==='events')
  .flatMap(r=>r.result.events);

test('fanout immediately keeps same-cell sequences and types for Operator and Tactics only',async()=>{
  const inputs={operator:[],tactics:[],interaction:[]};
  const client=new ThreeRoleClient({rpc:{async request(method,{threadId,input,expectedTurnId}){
    assert.ok(['turn/start','turn/steer'].includes(method));
    inputs[threadId].push(...JSON.parse(input[0].text));
    return method==='turn/start'?{turn:{id:'turn-'+threadId}}:{turnId:expectedTurnId};
  }},store:{async append(){},async close(){}}});
  client.runRef='game';
  for(const role of ['tactics','interaction']){
    client.roles[role]=new RoleInput(client,role,role);
    client.bindings.set(role,role);
  }
  const send=async batch=>{
    const receipt=await client.fanout(JSON.stringify([batch]),async text=>{
      inputs.operator.push(...JSON.parse(text));
      return {status:'operator-accepted'};
    });
    assert.equal(receipt.status,'operator-accepted');
    await Promise.all([client.roles.tactics.tail,client.roles.interaction.tail]);
  };
  await send(message(alerts));
  assert.deepEqual(eventsOf(inputs.operator),alerts);
  assert.deepEqual(eventsOf(inputs.tactics),alerts);
  const notice={kind:'own_under_attack',offscreen:true,sequence:5,minimap_pixel:{x:1,y:2}};
  await send(message([legacy,notice]));
  assert.deepEqual(eventsOf(inputs.operator),[...alerts,alert(4),notice]);
  assert.deepEqual(eventsOf(inputs.tactics),[...alerts,alert(4)]);
  await send(message([legacy]));
  await send(message([alert(6)],{historical:true}));
  await send(message([alert(7)],{replayed:true}));
  assert.deepEqual(eventsOf(inputs.tactics),[...alerts,alert(4)]);
  assert.deepEqual(eventsOf(inputs.interaction),[]);
  assert.deepEqual(tacticsAttackLocation({...legacy,private_field:1}),alert(4));
});

test('legacy observations and cached threats lose only the victim identifier',()=>{
  const original=[{type:'context_recovery',recent_threats:[legacy],observations:[
    {source:'events',result:legacy},{source:'events',result:{events:[legacy,...alerts]}}]}];
  for(const tacticsImmediate of [false,true]){
    const [clean]=normalizeAttackLocationMessages(original,{tacticsImmediate});
    assert.deepEqual(clean.recent_threats,[alert(4)]);
    assert.deepEqual(clean.observations[0].result,alert(4));
    assert.deepEqual(clean.observations[1].result.events,[alert(4),...alerts]);
  }
  assert.equal(original[0].observations[0].result.victim_entity_token,'entity:obsolete');
});

test('compaction retains accepted location types and suppresses duplicate and historical threats',()=>{
  const state=new PlayerInformationState();
  const pending=state.prepare(JSON.stringify([message([...alerts,legacy])]));
  assert.deepEqual(eventsOf(JSON.parse(pending.text)),[...alerts,alert(4)]);
  assert.equal(state.recoveryMessage().recent_threats,undefined);
  pending.commit();
  state.prepare(JSON.stringify([message(alerts),message([alert(5)],{historical:true})])).commit();
  const recovered=state.recoveryMessage({generation:2});
  assert.deepEqual(recovered.recent_threats,[...alerts,alert(4)].map(a=>({...a,restored_from_cache:true})));
  assert.deepEqual(recovered.records,[]);
  state.recentThreats=[legacy]; // a cache populated before the API change
  assert.deepEqual(state.recoveryMessage().recent_threats,[{...alert(4),restored_from_cache:true}]);
  state.prepare(JSON.stringify([message([],{run_ref:'next'})])).commit();
  assert.equal(state.recoveryMessage().recent_threats,undefined);
});

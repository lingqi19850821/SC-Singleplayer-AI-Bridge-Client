import test from 'node:test';
import assert from 'node:assert/strict';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';

const replace=(source,result)=>({source,update:'replace',result});
const resources=minerals=>replace('resources',{status:'observed',minerals,gas:7});
const threats=(...events)=>({source:'events',update:'append',result:{events}});
const learn=(...entries)=>({source:'knowledge_updates',update:'append',result:{entries}});
const threat=(kind,sequence)=>({kind,sequence});
const objectives=replace('objectives',{status:'observed',text:'Defend the allied units'});

function fixture(){
  const modelInputs=[],operatorInputs=[],recorded=[];
  let now=0,starts=0;
  const client=new ThreeRoleClient({rpc:{async request(method,{threadId,expectedTurnId,input}){
    if(method==='turn/steer'||method==='turn/start'){
      modelInputs.push({threadId,method,messages:JSON.parse(input[0].text)});
      return method==='turn/steer'?{turnId:expectedTurnId}:{turn:{id:`start-${++starts}`}};
    }
    if(method==='turn/interrupt')return {};
    throw new Error(`Unexpected app-server method ${method}`);
  }},store:{async append(type,data){recorded.push({...data,type});},async close(){}}});
  client.tacticsDigest.now=()=>now;
  client.runRef='run-1';
  const tactics=new RoleInput(client,'tactics','tactics-thread');
  client.roles.tactics=tactics;
  client.roles.interaction=new RoleInput(client,'interaction','interaction-thread');
  client.bindings.set(tactics.threadId,'tactics');
  client.receive({method:'turn/started',params:{threadId:tactics.threadId,turn:{id:'tactics-turn'}}});
  const retry=(phase,requestId,identity={})=>client.updateTacticsDigestRetry({role:'tactics',
    threadId:tactics.threadId,turnId:'tactics-turn',runRef:'run-1',phase,requestId,...identity});
  const observe=(...records)=>client.fanout(JSON.stringify([{type:'information',
    schema:'scapi.automatic-information.v1',run_ref:client.runRef,records}]),async value=>{
    operatorInputs.push(JSON.parse(value));
    return {status:'operator-accepted'};
  });
  const settle=async()=>{await tactics.tail;await client.roles.interaction.tail;
    await new Promise(resolve=>setImmediate(resolve));};
  const messages=()=>modelInputs.filter(row=>row.threadId===tactics.threadId).flatMap(row=>row.messages);
  const tacticsRecords=source=>messages().flatMap(message=>message.records??[])
    .filter(record=>record.source===source);
  const completeTurn=()=>client.receive({method:'turn/completed',params:{threadId:tactics.threadId,
    turn:{id:'tactics-turn',status:'completed'}}});
  return {client,tactics,retry,observe,settle,messages,tacticsRecords,operatorInputs,recorded,completeTurn,
    time(value){now=value;}};
}

test('Host keeps sampling under 429 and sends one fresh digest with merged knowledge and threats',async()=>{
  const {client,retry,observe,settle,messages,tacticsRecords,operatorInputs,recorded,time}=fixture();
  assert.deepEqual(await observe(resources(100)),{status:'operator-accepted'});
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);

  retry('retrying','request-a');
  const alert={...threat('own_under_attack',1),location_alert:true,offscreen:true,
    minimap_pixel:{x:2,y:4},camera_target:{x:20,y:40}};
  for(let i=1;i<=30;i++){
    time(i*2000);
    assert.deepEqual(await observe(resources(100+i),learn({token:'marine',revision:1}),
      threats(threat('enemy_in_view',i+100))),{status:'operator-accepted'});
  }
  await observe(resources(211),objectives,learn({token:'marine',revision:2},{token:'worker',revision:1}),
    threats(alert,threat('enemy_in_view',130),threat('nuclear_launch_warning',131),threat('minimap_ping',132)));
  const route=await client.route('operator',{to:'tactics',text:'Protect the north approach'});
  await settle();
  assert.equal(operatorInputs.length,32);
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);
  assert.equal(tacticsRecords('knowledge_updates').length,0);
  assert.equal(tacticsRecords('objectives')[0].result.text,objectives.result.text);
  assert.deepEqual(tacticsRecords('events').flatMap(record=>record.result.events.map(event=>event.kind)),
    ['own_under_attack','nuclear_launch_warning','minimap_ping']);
  assert.equal(messages().find(message=>message.type==='role_message').text,'Protect the north approach');
  assert.ok(recorded.some(row=>row.type==='route_accepted'&&row.message_id===route.message_id));

  client.actionSeq=44;
  retry('sampling_ended','request-a');
  retry('sampling_ended','request-a');
  await settle();
  const digests=tacticsRecords('tactics_macro_digest');
  assert.equal(digests.length,2);
  assert.equal(digests[1].result.resources.minerals,211);
  assert.equal(digests[1].result.action_seq,44);
  assert.deepEqual(digests[1].result.threat_summary,{total:32,
    counts:{enemy_in_view:30,minimap_ping:1,nuclear_launch_warning:1},last_kind:'minimap_ping'});
  assert.deepEqual(tacticsRecords('knowledge_updates')[0].result.entries,[{token:'marine',revision:1},
    {token:'marine',revision:2},{token:'worker',revision:1}]);
  time(80000);
  await observe(resources(211));
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest').length,2);
});

test('concurrent Tactics requests retain their own hold through WS abort and fallback',async()=>{
  const {retry,observe,settle,tacticsRecords}=fixture();
  await observe(resources(10));
  await settle();
  retry('retrying','ws-a');
  retry('retrying','http-b');
  retry('aborted','ws-a');
  retry('sampling_ended','http-b');
  await observe(resources(20));
  retry('sampling_ended','operator-request',{role:'operator'});
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);
  retry('sampling_ended','http-a');
  await settle();
  assert.deepEqual(tacticsRecords('tactics_macro_digest').map(record=>record.result.resources.minerals),[10,20]);
});

test('a queued periodic or recovery digest cannot escape a newer retry',async()=>{
  const {client,tactics,retry,observe,settle,messages,tacticsRecords,time}=fixture();
  await observe(resources(10),objectives);
  await settle();
  let release;
  tactics.tail=new Promise(resolve=>{release=resolve;});
  const recovery={run:'run-1',generation:'test-recovery'};
  client.deliverRoleRecovery('tactics',tactics,recovery);
  time(18000);
  await observe(resources(20));
  retry('retrying','new-request');
  release();
  await settle();
  const recoveryInput=messages().find(message=>message.type==='role_recovery');
  assert.ok(recoveryInput);
  assert.deepEqual(recoveryInput.records.map(record=>record.source),['objectives']);
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);
  retry('sampling_ended','new-request');
  await settle();
  assert.deepEqual(tacticsRecords('tactics_macro_digest').map(record=>record.result.resources.minerals),[10,20]);
});

test('turn terminal finishes an abandoned sample, and a delayed result cannot cross runs',async()=>{
  const {client,retry,observe,settle,tacticsRecords,completeTurn}=fixture();
  retry('retrying','obsolete-a');
  await observe(resources(10));
  retry('aborted','obsolete-a');
  completeTurn();
  await settle();
  assert.deepEqual(tacticsRecords('tactics_macro_digest').map(record=>record.result.resources.minerals),[10]);

  const turnId=client.roles.tactics.activeTurn;
  retry('retrying','old-b',{turnId});
  await observe(resources(20),learn({token:'old-run',revision:1}));
  client.runRef='run-2';
  retry('retrying','late-old-request',{turnId});
  retry('sampling_ended','old-b',{turnId});
  await observe(resources(30));
  await settle();
  assert.deepEqual(tacticsRecords('tactics_macro_digest').map(record=>[record.result.run_ref,record.result.resources.minerals]),
    [['run-1',10],['run-2',30]]);
  assert.equal(tacticsRecords('knowledge_updates').length,0);
});

test('a ready flush queued behind the role tail cannot issue input after Stop',async()=>{
  const {client,tactics,retry,observe,settle,tacticsRecords}=fixture();
  await observe(resources(10));
  await settle();
  retry('retrying','request-a');
  await observe(resources(20));
  let release;
  tactics.tail=new Promise(resolve=>{release=resolve;});
  retry('sampling_ended','request-a');
  const stop=client.stop();
  release();
  await stop;
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);
});

test('an interrupted Tactics turn releases its hold without starting an unsolicited turn',async()=>{
  const {client,retry,observe,settle,messages,tacticsRecords}=fixture();
  retry('retrying','request-interrupted');
  await observe(resources(25));
  client.receive({method:'turn/completed',params:{threadId:'tactics-thread',
    turn:{id:'tactics-turn',status:'interrupted'}}});
  await settle();
  assert.equal(client.holdsTacticsDigest(),false);
  assert.equal(messages().length,0);
  await observe(resources(35));
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest')[0].result.resources.minerals,35);
});

test('normal cadence and recovery baselines still work without a retry',async()=>{
  const {client,observe,settle,tacticsRecords,time}=fixture();
  await observe(resources(10),objectives);
  await settle();
  time(2000);
  await observe(resources(20));
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);
  time(15000);
  await observe(resources(30));
  await settle();
  assert.deepEqual(tacticsRecords('tactics_macro_digest').map(record=>record.result.resources.minerals),[10,30]);
  const recovery=client.recoveryRecordsForRole('tactics',null,'run-1');
  assert.deepEqual(recovery.map(record=>record.source),['objectives','tactics_macro_digest']);
  assert.equal(recovery[1].result.resources.minerals,30);
});

test('a retry that begins during an input audit defers the digest and audits the actual discrete input',async()=>{
  const {client,retry,observe,settle,recorded,tacticsRecords,time}=fixture();
  await observe(resources(10));
  await settle();
  const append=client.store.append;
  let entered,release;
  const enteredAudit=new Promise(resolve=>{entered=resolve;});
  const releaseAudit=new Promise(resolve=>{release=resolve;});
  client.store.append=async(type,data)=>{
    if(type==='input_queued'&&data.role==='tactics'&&data.messages.some(message=>
      message.records?.some(record=>record.source==='tactics_macro_digest'&&record.result.resources.minerals===20))){
      entered();await releaseAudit;
    }
    await append(type,data);
  };
  time(16000);
  await observe(resources(20),objectives,learn({token:'first',revision:1}),threats(threat('enemy_in_view',20)));
  await enteredAudit;
  assert.equal(tacticsRecords('objectives').length,0);
  retry('retrying','audited-request');
  await observe(resources(30),learn({token:'second',revision:1}),threats(threat('enemy_in_view',21)));
  release();
  await settle();
  assert.equal(tacticsRecords('tactics_macro_digest').length,1);
  assert.equal(tacticsRecords('knowledge_updates').length,0);
  assert.equal(tacticsRecords('objectives')[0].result.text,objectives.result.text);
  const revision=recorded.find(row=>row.type==='input_queued_revision');
  assert.deepEqual(revision.messages.flatMap(message=>message.records.map(record=>record.source)),['objectives']);
  assert.ok(recorded.some(row=>row.type==='input_accepted'&&row.input_id===revision.input_id));
  retry('sampling_ended','audited-request');
  await settle();
  assert.deepEqual(tacticsRecords('tactics_macro_digest').map(record=>record.result.resources.minerals),[10,30]);
  assert.equal(tacticsRecords('tactics_macro_digest')[1].result.threat_summary.total,2);
  assert.deepEqual(tacticsRecords('knowledge_updates')[0].result.entries.map(entry=>entry.token),['first','second']);
});

test('a failed digest audit prevents both the digest and mixed objectives from reaching the model',async()=>{
  const {client,tactics,observe,recorded,messages}=fixture();
  const diskError=new Error('fixture audit storage failed');
  let roleFailure;
  client.roleUnavailable=(role,error)=>{roleFailure={role,error};};
  const append=client.store.append;
  client.store.append=async(type,data)=>{
    if(type==='input_queued'&&data.role==='tactics')throw diskError;
    await append(type,data);
  };
  assert.deepEqual(await observe(resources(10),objectives),{status:'operator-accepted'});
  await assert.rejects(tactics.tail,error=>error===diskError);
  await client.roles.interaction.tail;
  assert.deepEqual(messages(),[]);
  assert.deepEqual(roleFailure,{role:'tactics',error:diskError});
  assert.ok(!recorded.some(row=>row.type==='input_accepted'&&row.role==='tactics'));
});

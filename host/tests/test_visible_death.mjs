import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {ThreeRoleClient} from '../coordinator.mjs';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';

const packet=(records,run_ref='zerg')=>({type:'information',run_ref,records});
const world={source:'resources',update:'replace',result:{status:'observed',minerals:450,gas:0}};
const loss=(sequence,relation='own',category='unit')=>({sequence,kind:'visible_death',observed_tick_ms:1000,
  entity_token:'entity:'+sequence,relation,category,position:{x:200,y:100}});
const append=events=>({source:'events',update:'append',result:{events,event_count:events.length}});
const eventRows=batch=>batch.flatMap(m=>m.records.filter(r=>r.source==='events')
  .flatMap(r=>r.result.events??[r.result]));
const setup=()=>{
  const operator=[],immediate=[],interaction=[],accepted=new PlayerInformationState();
  const d=new TacticsMacroDigest();
  const owner={runRef:'zerg',actionSeq:3,observePublic(){},captureMissionObjectives(){},record:async()=>{},
    publish(_name,value){assert.fail(JSON.stringify(value));},holdsTacticsDigest:()=>false,
    tacticsDigest:d,queueTacticsDigest(msgs){immediate.push(...msgs);},
    roles:{interaction:{deliver:async msgs=>{interaction.push(...msgs);}}}};
  const send=batch=>ThreeRoleClient.prototype.fanout.call(owner,JSON.stringify(batch),async text=>{
    const stage=accepted.prepare(text);
    operator.push(...JSON.parse(compactInformationForModel(stage.text,accepted)));
    stage.commit();
    return {status:'accepted'};
  });
  const recover=(role,baseline)=>ThreeRoleClient.prototype.recoveryRecordsForRole.call(owner,role,baseline,'zerg');
  return {operator,immediate,interaction,accepted,send,recover,d,owner};
};

test('mixed events retain Operator order and identity, normal alerts survive, no raw losses for other roles',async()=>{
  const {operator,immediate,interaction,accepted,send,recover,d}=setup();
  const mixed=packet([world,append([loss(1),{kind:'own_under_attack',sequence:2},
    {kind:'text',text:'briefing',sequence:3},loss(4,'enemy','building')])]);
  assert.equal((await send([mixed])).status,'accepted');
  assert.deepEqual(eventRows(operator),eventRows([mixed]));
  for(const batch of [immediate,interaction]){
    assert.deepEqual(eventRows(batch).map(e=>e.kind),['text']);
    assert.doesNotMatch(JSON.stringify(batch),/visible_death|entity:/);
  }
  const initial=d.takeDigest({now:0}).result;
  assert.equal(initial.threat_summary.total,1);
  assert.deepEqual(initial.visible_losses_this_run,{own:{units:1,buildings:0},enemy:{units:0,buildings:1}});
  assert.doesNotMatch(JSON.stringify(accepted.recoveryMessage({generation:1})),/visible_death/);
  const recovery=recover('tactics',mixed);
  assert.deepEqual(recovery.find(r=>r.source==='tactics_macro_digest').result.visible_losses_this_run,
    initial.visible_losses_this_run);
  assert.doesNotMatch(JSON.stringify([recovery,recover('interaction',mixed)]),/visible_death|entity:/);
});

test('single-event form is subject to the same raw permissions in live and recovery fanout',async()=>{
  const {operator,immediate,interaction,send,recover,d}=setup();
  const msg=packet([world,{source:'events',update:'append',result:loss(3)}]);
  await send([msg]);
  assert.equal(eventRows(operator)[0].entity_token,'entity:3');
  assert.equal(d.payload.visible_losses_this_run.own.units,1);
  assert.doesNotMatch(JSON.stringify([immediate,interaction,recover('interaction',msg)]),/visible_death|entity:/);
  const allowed=packet([{source:'events',update:'append',result:{kind:'text',text:'briefing',sequence:4}}]);
  await send([allowed]);
  for(const visible of [immediate,interaction,[{records:recover('interaction',allowed)}]])
    assert.deepEqual(eventRows(visible),eventRows([allowed]));
});

test('duplicate receipts, debounce, dense bursts, deferred commit, recovery, historical and new runs',()=>{
  const d=new TacticsMacroDigest(),consume=m=>d.consume([m],{runRef:'zerg'});
  consume(packet([append([loss(1)])]));
  assert.equal(d.takeDigest({now:0}),null);
  consume(packet([world]));
  assert.equal(d.takeDigest({now:0}).result.visible_losses_this_run.own.units,1);
  consume(packet([append([loss(1)])]));
  assert.equal(d.takeDigest({now:4000}),null);
  const burst=packet([append(Array.from({length:1700},(_,i)=>loss(i+2,'enemy')))]);
  consume(burst);
  assert.equal(d.takeDigest({now:2500}),null);
  const staged=d.takeDigest({now:3000,stage:true});
  assert.equal(staged.reason,'event');
  assert.equal(staged.result.visible_losses_this_run.enemy.units,1700);
  consume(burst);
  consume(packet([append([loss(1702,'own','building')])]));
  staged.commit();staged.commit();
  assert.equal(staged.result.visible_losses_this_run.own.buildings,0);
  assert.deepEqual(d.takeDigest({now:6000}).result.visible_losses_this_run,
    {own:{units:1,buildings:1},enemy:{units:1700,buildings:0}});
  for(const mark of [{historical:true},{replayed:true},{type:'context_recovery'},
                     {run_ref:'previous'},{run_ref:'previous',current_run_ref:'zerg'}])
    consume({...packet([append([loss(1900)])]),...mark});
  consume(packet([append([loss(1800,'allied'),loss(1801,'own','cargo'),loss(null)])]));
  assert.equal(d.takeDigest({now:16000}),null);
  d.consume([packet([world,append([loss(1,'enemy')])],'reload')],{runRef:'reload'});
  assert.deepEqual(d.payload.visible_losses_this_run,{own:{units:0,buildings:0},enemy:{units:1,buildings:0}});
});

test('x86 synthetic pool via API journal and outbox reaches the correct role inputs',
  {skip:!process.env.SCAPI_TEST_DEATH_CAPTURE},async()=>{
  const batch=JSON.parse(readFileSync(process.env.SCAPI_TEST_DEATH_CAPTURE,'utf8'));
  const {send,operator,immediate,interaction,d,owner}=setup();
  await send([packet([world]),...batch]);
  const rows=eventRows(operator);
  assert.deepEqual(rows.map(r=>r.sequence),[1,2,3,4,5,6]);
  assert.equal(rows[1].name,'Drone');
  assert.equal(rows[4].position,undefined);
  assert.equal(new Set(rows.map(e=>e.entity_token)).size,6);
  assert.deepEqual(d.takeDigest({now:0}).result.visible_losses_this_run,
    {own:{units:2,buildings:1},enemy:{units:2,buildings:1}});
  assert.deepEqual(eventRows(immediate),[]);
  assert.deepEqual(eventRows(interaction),[]);
  owner.stopped=true;
  await assert.rejects(send(batch),/stopped/);
  assert.equal(eventRows(operator).length,6);
});

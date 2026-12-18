import test from 'node:test';
import assert from 'node:assert/strict';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';
import {RoleInput} from '../coordinator.mjs';

const replace=(source,result)=>({source,update:'replace',result});
const message=(records,run_ref='run')=>({type:'information',run_ref,records});
const world=minerals=>replace('resources',{minerals,gas:0,status:'observed'});
const hit=sequence=>({source:'events',update:'append',result:{events:[{kind:'own_under_attack',sequence}]}});
const digest=result=>message([replace('tactics_macro_digest',result)]);
const knowledge=revision=>({source:'knowledge_updates',update:'append',result:{entries:[{token:'worker',revision}]}});
function consume(d,...records){d.consume([message(records)],{runRef:'run'});}
test('event traffic does not postpone a changed periodic digest and unchanged snapshots stay quiet',()=>{
  const d=new TacticsMacroDigest({digestIntervalMs:15000,minEventDigestGapMs:3000});
  consume(d,world(1));
  assert.equal(d.takeDigest({now:0}).reason,'initial');
  consume(d,world(2),hit(1));
  assert.equal(d.takeDigest({now:2900}),null);
  assert.equal(d.takeDigest({now:3100}).reason,'event');
  consume(d,world(3),hit(2));
  assert.equal(d.takeDigest({now:14100}).reason,'event');
  consume(d,world(4));
  assert.equal(d.takeDigest({now:14999}),null);
  assert.equal(d.takeDigest({now:15000}).reason,'periodic');
  assert.equal(d.takeDigest({now:30001}),null);
  consume(d,knowledge(1));
  assert.deepEqual(d.takeDigest({now:30002}).knowledgeUpdates,[{token:'worker',revision:1}]);
});
test('staged events and learning survive new samples, duplicate commit and reset',()=>{
  const d=new TacticsMacroDigest();
  consume(d,world(4),hit(1),knowledge(1));
  const staged=d.takeDigest({stage:true,now:0});
  consume(d,hit(2),knowledge(2));
  staged.commit();staged.commit();
  const next=d.takeDigest({stage:true,now:4000});
  assert.equal(next.result.threat_summary.total,1);
  assert.deepEqual(next.knowledgeUpdates,[{token:'worker',revision:2}]);
  d.reset('run');
  consume(d,world(10),hit(3));
  next.commit();
  const first=d.takeDigest({now:4200});
  assert.equal(first.reason,'initial');
  assert.equal(first.result.threat_summary.total,1);
});
test('delta keeps interval threats, handles removed sections, and recovery with deferred digest clears the base',()=>{
  const state=new PlayerInformationState();
  const row={run_ref:'run',action_seq:1,unit_capabilities:[{token:'worker',status:'prior_mission'}],
    player_colors:{slots:[{player_slot:4}]},resource_clusters:{groups:[1,2,3]},threat_summary:{total:3}};
  const send=m=>{
    const task=state.prepare(JSON.stringify([m]));
    const out=JSON.parse(compactInformationForModel(task.text,state))[0];
    task.commit();return out.records[0];
  };
  assert.equal(send(digest(row)).update,'replace');
  const {player_colors,...next}=row;
  const change=send(digest({...next,action_seq:2}));
  assert.equal(change.update,'delta');
  assert.deepEqual(change.result,{action_seq:2,run_ref:'run',threat_summary:{total:3},clear:['player_colors']});
  assert.deepEqual(state.recoveryMessage().records[0].result.unit_capabilities,row.unit_capabilities);
  send({...message([]),type:'role_recovery'});
  assert.equal(send(digest(row)).update,'replace');
});
test('fighter counts remain self-contained on deltas, clear on loss and do not leak into recovery',()=>{
  const state=new PlayerInformationState();
  const row={run_ref:'run',action_seq:10,enemy_observed:{total:0,groups:[],currently_observed:true},
    own_summary:{total:3,unlearned_names:['Marine']},resources:{minerals:400,gas:15},own_groups:[]};
  const groups={enemy:{count:2,cells:[1],cell_counts:[2,0,0,0,0,0,0,0,0],trend:'E'}};
  const current={viewport_interceptors:{observed_tick_ms:77,groups},recent_interceptors:{allied:65}};
  function send(payload){
    const task=state.prepare(JSON.stringify([digest(payload)]));
    const output=JSON.parse(compactInformationForModel(task.text,state))[0].records[0];
    task.commit();return output;
  }
  send({...row,...current});
  const later=send({...row,...current,action_seq:11});
  assert.equal(later.update,'delta');
  assert.deepEqual(later.result.viewport_interceptors,current.viewport_interceptors);
  assert.deepEqual(later.result.recent_interceptors,current.recent_interceptors);
  assert.doesNotMatch(JSON.stringify(state.recoveryMessage()),/viewport_interceptors|recent_interceptors/);
  const gone=send({...row,action_seq:12});
  assert.deepEqual(gone.result.clear.sort(),['recent_interceptors','viewport_interceptors']);
});

test('only the accepted start/steer drains a staged digest, rejection and late retirement keep it pending',async()=>{
  for(const mode of ['reject','retire','accept']){
    const d=new TacticsMacroDigest();
    consume(d,world(4),hit(1),knowledge(1));
    const owner={runRef:'run',async record(){},roleUnavailable(){},rpc:{async request(){
      assert.equal(d.pendingThreatTotal,1);
      if(mode==='reject')throw new Error('rejected');
      if(mode==='retire')state.retired=true;
      return {turn:{id:'t'}};
    }}};
    const state=new RoleInput(owner,'tactics','s',{compactModelInput:true});
    const task=state.deliver([],{guard:()=>!state.retired,appendTacticsDigest(){
      const item=d.takeDigest({stage:true,now:0});
      return {current:()=>true,message:digest(item.result),commit:item.commit};
    }});
    if(mode==='reject')await assert.rejects(task,/rejected/);else await task;
    assert.equal(d.pendingThreatTotal,mode==='accept'?0:1);
    assert.equal(d.pendingKnowledgeUpdates.size,mode==='accept'?0:1);
    assert.equal(state.information.states.has('tactics_macro_digest'),mode==='accept');
  }
});

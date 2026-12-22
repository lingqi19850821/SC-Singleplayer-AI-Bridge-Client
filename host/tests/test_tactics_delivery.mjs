import test from 'node:test';
import assert from 'node:assert/strict';
import {TacticsMacroDigest,projectDigest} from '../tactics_macro_digest.mjs';
import {TacticsWait} from '../tactics_wait.mjs';
import {RoleDelivery} from '../role_delivery.mjs';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';

const replace=(source,result)=>({source,update:'replace',result});
const resources=minerals=>replace('resources',{status:'observed',minerals});
const view=(tick,active=false)=>replace('observe_view',{status:'observed',observed_tick_ms:tick,
  units:active?{'entity:1':{name:'SCV',relation:'enemy',visible_states:['stasis_field']}}:{},
  ...(active?{interceptors:{enemy:{count:1,cells:[1]}}}:{})});
const roster=x=>replace('own_units',{status:'observed',units:{'entity:2':{
  name:'Hatchery',building:true,position:{x,y:23},work:{research:'Burrowing'},unlearned:true}}});
const site=x=>replace('resource_sites',{status:'observed',sites:{m:{resource_kind:'mineral',
  observed_tick_ms:x,position:{x,y:25}}}});
const events=(...rows)=>({source:'events',update:'append',result:{events:rows}});
const threat=sequence=>events({sequence,kind:'enemy_in_view'});
const loss=sequence=>events({sequence,kind:'visible_death',relation:'own',category:'unit'});
const knowledge=revision=>replace('knowledge_updates',{entries:[{token:'worker',revision}]});
const message=(...records)=>({type:'information',run_ref:'r',records});
const snapshot=d=>d.recoveryRecords().find(r=>r.source==='tactics_macro_digest')?.result;

function fixture(){
  const d=new TacticsMacroDigest({now:()=>15000});
  d.delivery=new RoleDelivery();
  const owner={tacticsDigest:d,runRef:'r',session:{phase:'playing',actionsAllowed:true},
    record:async()=>{},queueTacticsDigest(){}};
  const role={owner,activeTurn:'turn',phase:'active',information:{states:new Map()}};
  owner.roles={tactics:role};
  const wait=new TacticsWait(role);
  const receive=(...messages)=>wait.accepted(wait.stamp(messages),'turn',messages);
  const change=args=>{
    const {previous}=d.delivery.change(args);
    d.deliveryChanged(previous);
    wait.deliveryChanged(previous);
  };
  const feed=(...records)=>d.consume([message(...records)]);
  const begin=args=>wait.begin(args,'turn','call');
  return {d,wait,change,feed,begin,role,receive};
}

test('mixed snapshots, compact clear lists and unknown additions obey category selection',()=>{
  const {d,change}=fixture();
  const source={run_ref:'r',action_seq:50,own_groups:[{}],map:{},player_colors:{},enemy_observed:{},
    own_summary:{total_units:1,active_work:[1],unlearned_names:['Probe']},
    visible_recall:{},visible_unit_effects:{},recent_spell_sightings:{},recent_interceptors:{},
    viewport_interceptors:{},resource_memory:[],resource_clusters:{},building_changes:{},
    visible_losses_this_run:{},non_enemy_contacts:[],threat_summary:{},capability_changes:{},
    unknown_extension:1,clear:['resources','own_groups','threat_summary']};
  const copy=structuredClone(source);
  assert.deepEqual(projectDigest(source,d.delivery),source);
  change({all:false,enable:['own']});
  assert.deepEqual(projectDigest(source,d.delivery),{run_ref:'r',action_seq:50,own_groups:[{}],
    own_summary:{total_units:1},clear:['own_groups']});
  change({all:false,enable:['other']});
  assert.deepEqual(projectDigest(source,d.delivery),{run_ref:'r',action_seq:50,unknown_extension:1});
  change({all:false});
  assert.equal(projectDigest(source,d.delivery),null);
  assert.deepEqual(source,copy);
});

test('hidden samples never publish empty or repeated reports, accelerate other feeds or survive as alerts',()=>{
  const {d,change,feed}=fixture();
  change({disable:['view','knowledge','threats','contacts','buildings','losses','map']});
  assert.equal(feed(view(1,true),knowledge(1),threat(1),loss(2)).majorEvent,false);
  assert.equal(d.takeDigest({now:0}),null);
  feed(resources(100));
  assert.deepEqual(d.takeDigest({now:1}).result,{run_ref:'r',action_seq:null,
    resources:{minerals:100,gas:null,supply:null}});
  feed(view(2),threat(3),knowledge(2));
  assert.equal(d.takeDigest({now:15001}),null);
  feed(resources(200),view(3,true),threat(4));
  assert.equal(d.takeDigest({now:3100}),null);
  assert.equal(d.takeDigest({now:15002}).result.resources.minerals,200);
  assert.equal(d.pendingKnowledgeUpdates.size+d.pendingThreatTotal+d.visibleEffects.pending.size,0);
  change({all:false});
  feed(roster(1),view(4),resources(350),site(5),threat(5),knowledge(3),replace('objectives',{text:'old'}),
    replace('state',{phase:'playing'}));
  assert.deepEqual(d.recoveryRecords(),[]);
  assert.equal(d.takeDigest({force:true,includeUnchanged:true}),null);
  d.reset('r');
  feed(resources(400),threat(6));
  assert.equal(d.takeDigest({force:true}),null);
});

test('reopening cuts off pending pulses, preserves latest states and isolates old receipts',()=>{
  const {d,change,feed}=fixture();
  feed(view(1,true),threat(1),knowledge(1),resources(10),site(12),roster(1));
  const old=d.takeDigest({stage:true,now:0});
  change({all:false});
  feed(view(2),view(3,true),site(15),roster(4),resources(20),knowledge(2),threat(2));
  feed(view(4),site(22),roster(11),resources(30),replace('objectives',{text:'latest'}));
  change({all:true});
  old.commit();
  const recovered=snapshot(d);
  assert.equal(recovered.enemy_observed.total,0);
  assert.equal(recovered.resources.minerals,30);
  assert.deepEqual(recovered.building_memory.map(b=>b.position.x),[11]);
  assert.deepEqual(recovered.resource_memory.map(s=>s.position.x),[22]);
  assert.equal(d.recoveryRecords()[0].result.text,'latest');
  d.acceptRecovery(recovered);
  d.consume([{...message(threat(2),knowledge(2)),replayed:true}]);
  const next=d.takeDigest({now:1});
  assert.doesNotMatch(JSON.stringify(next),/interceptors|stasis_field|spell_sightings|threat_summary|building_changes|resource_changes/);
  assert.deepEqual(next.knowledgeUpdates,[]);
  feed(threat(3),view(5,true),view(6),knowledge(3));
  const fresh=d.takeDigest({now:4000});
  assert.equal(fresh.result.threat_summary.total,1);
  assert.equal(fresh.result.recent_spell_sightings.stasis_field.count,1);
  assert.equal(fresh.result.recent_interceptors.enemy,5);
  assert.deepEqual(fresh.knowledgeUpdates,[{token:'worker',revision:3}]);
});

test('closing just one table preserves the other, reopens with a snapshot then resumes deltas',()=>{
  const {d,feed,change}=fixture();
  feed(roster(1),site(1),resources(9));
  d.takeDigest();
  change({disable:['resources']});
  feed(site(2),resources(11));
  assert.equal(d.takeDigest({force:true}),null);
  feed(roster(2));
  const next=d.takeDigest({force:true}).result;
  assert.equal(next.building_changes.upsert[0].position.x,2);
  assert.doesNotMatch(JSON.stringify(next),/resource/);
  d.acceptRecovery(snapshot(d));
  change({disable:['buildings'],enable:['resources']});
  const reopened=d.takeDigest({force:true}).result;
  assert.deepEqual(reopened.resource_memory.map(r=>r.position.x),[2]);
  assert.equal(reopened.own_summary.total_units,1);
  assert.doesNotMatch(JSON.stringify(reopened),/building_memory|building_changes/);
  feed(site(3),roster(3));
  assert.equal(d.takeDigest({force:true}).result.resource_changes.upsert[0].position.x,3);
  change({enable:['buildings']});
  assert.deepEqual(d.takeDigest({force:true}).result.building_memory.map(r=>r.position.x),[3]);
  feed(roster(4));
  assert.equal(d.takeDigest({force:true}).result.building_changes.upsert[0].position.x,4);
});

test('knowledge alone yields its own notice without a fabricated world digest',()=>{
  const {d,feed,change}=fixture();
  change({all:false,enable:['knowledge']});
  feed(resources(50),knowledge(1));
  const update=d.takeDigest({stage:true});
  assert.equal(update.result,null);
  assert.equal(update.knowledgeUpdates[0].revision,1);
  assert.equal(d.pendingKnowledgeUpdates.size,1);
  update.commit();
  assert.equal(d.takeDigest({force:true}),null);
});

test('legacy counts without a total remain usable with unrelated categories off',()=>{
  const {d,change,feed}=fixture();
  change({all:false,enable:['own']});
  feed(replace('own_units',{status:'observed',counts_by_name:{Probe:3}}));
  assert.deepEqual(d.takeDigest().result.own_summary.by_name,{Probe:3});
});

test('an independent knowledge notice cannot block a named production wake',async()=>{
  const {d,wait,feed,change,begin,receive}=fixture();
  receive(message(resources(10)));
  change({all:false,enable:['production','knowledge']});
  const task=begin({building_completed:'Hatchery'});
  wait.observe([message(events({sequence:4,kind:'building_completed',building_name:'Hatchery'}))]);
  feed(resources(15),knowledge(2));
  assert.equal(wait.digestDue(d),true);
  assert.equal((await task).triggered_by,'building_completed');
  assert.equal(d.takeDigest().knowledgeUpdates[0].revision,2);
});

test('muted waits ignore cached thresholds, raw completion, events and spell changes, still hear peers',async()=>{
  const {d,change,feed,begin,role,receive,wait}=fixture();
  feed(resources(800),roster(1));
  const digest=d.takeDigest().result;
  role.information.states.set('tactics_macro_digest',digest);
  receive(message(replace('tactics_macro_digest',digest)));
  change({all:false});
  const pending=begin({minerals_at_least:200,own_count:{name:'Hatchery',at_least:1},building_completed:'Hatchery',
    event_kinds:['objectives','own_unit_lost','research_completed'],wake_on_threat:true});
  const complete=events({kind:'building_completed',building_name:'Hatchery',sequence:1});
  wait.observe([message(complete)]);
  assert.equal(wait.active.completed,undefined);
  feed(view(1,true),threat(2),loss(3));
  assert.equal(wait.digestDue(d),false);
  receive(message(replace('objectives',{}),threat(2),events({kind:'research_completed'}),
    replace('tactics_macro_digest',digest)));
  assert.ok(wait.active);
  receive({type:'role_message',from:'operator'});
  assert.equal((await pending).triggered_by,'role_message');
  assert.equal((await begin({timeout_ms:1})).status,'timeout');
});

test('reopened waits neither use old thresholds nor count muted losses as a new pulse',async()=>{
  const {d,change,feed,begin,role,receive,wait}=fixture();
  feed(resources(800),roster(1));
  const digest=d.takeDigest().result;
  role.information.states.set('tactics_macro_digest',digest);
  receive(message(replace('tactics_macro_digest',digest)));
  change({disable:['resources','losses']});
  feed(resources(20),loss(1));
  change({enable:['resources','losses']});
  const pending=begin({minerals_at_least:200,event_kinds:['own_unit_lost']});
  assert.ok(wait.active);
  assert.equal(wait.trigger(snapshot(d)),null);
  feed(loss(2));
  receive(message(replace('tactics_macro_digest',snapshot(d))));
  assert.equal((await pending).triggered_by,'own_unit_lost');
  assert.equal((await begin({own_count:{name:'Hatchery',at_least:1}})).triggered_by,'own_count');
});

test('a late mixed receipt acknowledges continuous channels only, refresh never repeats a pulse',()=>{
  const {d,feed,change}=fixture();
  feed(resources(50),view(1,true),knowledge(1),threat(1));
  const queued=d.takeDigest({now:0,stage:true});
  change({disable:['view','knowledge']});
  feed(view(2),knowledge(2));
  change({enable:['view','knowledge']});
  feed(threat(2),knowledge(3),view(3,true),view(4));
  queued.commit();
  queued.commit();
  assert.doesNotMatch(JSON.stringify(d.recoveryRecords({currentOnly:true})),/threat_summary|recent_spell|interceptors/);
  const next=d.takeDigest({force:true});
  assert.equal(next.result.threat_summary.total,1);
  assert.deepEqual(next.knowledgeUpdates,[{token:'worker',revision:3}]);
  assert.equal(next.result.recent_spell_sightings.stasis_field.observed_tick_ms,3);
  assert.equal(next.result.recent_interceptors.enemy,3);
  assert.equal(d.takeDigest({force:true}),null);
});

test('contact expiry cannot leak through pending or previously queued threat counters',()=>{
  const {d,feed,change}=fixture();
  const contact=events({kind:'offscreen_non_enemy_contact',sequence:1,relation:'allied',contact:5});
  const expiry=events({kind:'contact_no_longer_current',sequence:3,contact:5});
  feed(resources(40),contact,threat(2),expiry);
  const queued=d.takeDigest({preview:true}).result;
  assert.equal(queued.threat_summary.total,2);
  change({disable:['contacts']});
  for(const result of [projectDigest(queued,d.delivery),d.takeDigest().result]){
    assert.deepEqual(result.threat_summary.counts,{enemy_in_view:1});
    assert.equal(result.threat_summary.total,1);
    assert.doesNotMatch(JSON.stringify(result),/contact_no_longer_current/);
  }
  feed(contact,expiry);
  assert.equal(d.takeDigest({force:true}),null);
  change({all:false,enable:['contacts']});
  d.consume([{...message(contact),replayed:true}]);
  assert.equal(d.takeDigest({force:true}),null);
  feed(contact);
  assert.equal(d.takeDigest({force:true}).result.non_enemy_contacts[0].contact,5);
  feed(expiry);
  assert.deepEqual(d.takeDigest({force:true}).result.non_enemy_contacts,[]);
  assert.equal(d.takeDigest({force:true}),null);
});

test('production, knowledge and disabled spell changes cannot override an unrelated wait',async()=>{
  const {d,change,feed,wait,receive,begin}=fixture();
  change({disable:['view','production','knowledge']});
  feed(view(1),roster(1),resources(5));
  const initial=d.takeDigest({now:0}).result;
  assert.equal(initial.own_summary.total_units,1);
  assert.equal(initial.own_summary.unlearned_names,undefined);
  assert.equal(initial.own_summary.active_work,undefined);
  receive(message(replace('tactics_macro_digest',initial)));
  const task=begin({minerals_at_least:30,building_completed:'Hatchery'});
  const complete=n=>message(events({kind:'building_completed',building_name:'Hatchery',sequence:n}));
  wait.observe([complete(1)]);
  feed(view(2,true),knowledge(1),resources(10));
  assert.equal(wait.digestDue(d),false);
  change({enable:['production']});
  wait.observe([complete(1)]);
  assert.ok(!wait.active.completed);
  assert.equal(snapshot(d).own_summary.active_work[0].name,'Burrowing');
  assert.equal(snapshot(d).own_summary.unlearned_names,undefined);
  change({enable:['knowledge']});
  assert.deepEqual(snapshot(d).own_summary.unlearned_names,['Hatchery']);
  assert.equal(d.pendingKnowledgeUpdates.size,0);
  wait.observe([complete(2)]);
  assert.ok(wait.active.completed);
  receive(message(replace('tactics_macro_digest',d.takeDigest({force:true}).result)));
  assert.equal((await task).triggered_by,'building_completed');
});

test('no synthetic table baseline on an empty run or a muted-only sample',()=>{
  const {d,feed,change}=fixture();
  change({all:false});
  change({all:true});
  assert.equal(d.hasWorldBaseline,false);
  change({disable:['resources']});
  feed(resources(30));
  assert.equal(d.takeDigest({force:true}),null);
  assert.deepEqual(d.recoveryRecords(),[]);
  d.acceptRecovery(undefined);
  assert.equal(d.takeDigest({force:true}),null);
});

test('a real role tail restores current resources once and a later muted-only frame stays silent',async t=>{
  const inputs=[];
  const host=new ThreeRoleClient({rpc:{async request(method,params){
    assert.equal(method,'turn/steer');
    inputs.push(...JSON.parse(params.input[0].text));
    return {turnId:'turn'};
  }},store:{async append(){},async close(){}}});
  host.runRef='r';
  host.session={phase:'playing',episodeId:'ep',generation:'g',actionsAllowed:true};
  host.bindings.set('tactics','tactics');
  const role=host.roles.tactics=new RoleInput(host,'tactics','tactics',{compactModelInput:true});
  role.activeTurn='turn';
  t.after(()=>role.retire());
  const change=args=>host.configureDelivery('tactics',{threadId:'tactics',turnId:'turn',arguments:args});
  const send=async(now,...records)=>{
    host.tacticsDigest.now=()=>now;
    await host.fanout(JSON.stringify([message(...records)]),async()=>{});
    await role.tail;
  };
  await send(0,resources(5),view(1));
  change({all:false});
  await send(16000,resources(20),threat(1),knowledge(1),view(2,true));
  await send(32000,resources(40),view(3));
  assert.equal(inputs.length,1);
  change({enable:['resources']});
  await role.tail;
  assert.equal(inputs.length,2);
  assert.equal(inputs[1].records[0].result.resources.minerals,40);
  assert.doesNotMatch(JSON.stringify(inputs[1]),/threat|knowledge|interceptor|stasis_field|enemy_observed/);
  await send(48000,threat(2),view(4,true));
  assert.equal(inputs.length,2);
  await send(64000,resources(55));
  assert.equal(inputs.length,3);
  assert.equal(inputs[2].records[0].result.resources.minerals,55);
});

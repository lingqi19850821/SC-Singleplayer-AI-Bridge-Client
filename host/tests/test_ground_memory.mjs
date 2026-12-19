import test from 'node:test';
import assert from 'node:assert/strict';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';

const run='match',own='entity:1111111111111111',mobile='entity:2222222222222222';
const observed=(units={},tick=1)=>({status:'observed',observed_tick_ms:tick,units});
const position=x=>({x,y:60});
const at=(name,x)=>({name,building:true,position:position(x)});
const replace=(source,result)=>({source,result,update:'replace'});
const patch=(source,set,remove=[])=>({source,update:'patch',result:{set,remove}});
const roster=(x=64,tick=1)=>replace('own_units',observed({
  [own]:at('Barracks',x),[mobile]:{name:'SCV',position:position(459),position_basis:'construction_site'}
},tick));
const remains=[{kind:'hydralisk',x:240,y:300},{kind:'humanoid',x:310,y:321}];
const view=(units={},tick=1)=>replace('observe_view',{...observed(units,tick),
  ground_remains:remains,terrain:{world_pixels:{width_px:960,height_px:960}}});
const enemy=(x=512,current=true,tick=14)=>({record_token:'building:test',player_slot:2,
  appearance_token:'sprite:212',last_seen_position:position(x),currently_observed:current,last_seen_tick_ms:tick});
const upsert=(...buildings)=>({source:'remembered_buildings',update:'upsert',result:{status:'observed',buildings}});
const message=(records,flags={})=>({type:'information',run_ref:run,records,...flags});
const feed=(d,...rows)=>d.consume(message(rows),{runRef:run});
const recovery=d=>d.recoveryRecords().find(r=>r.source==='tactics_macro_digest').result;
const sort=rows=>rows.slice().sort((a,b)=>a.id.localeCompare(b.id));

test('Tactics receives a stable map delta and recovers all sides, never the raw roster or ground art',()=>{
  const d=new TacticsMacroDigest();
  feed(d,roster(),view({
    'entity:ally':{...at('Factory',128),relation:'allied',player_slot:6},
    'entity:neutral':{...at('Addon',192),relation:'neutral',player_slot:12},
    'entity:scout':{relation:'allied',name:'Scout',position:position(8)},
  }),upsert(enemy()));
  const first=d.takeDigest({now:0}).result;
  const initial=first.building_changes.upsert;
  assert.deepEqual(initial.map(x=>x.relation),['own','allied','neutral','enemy']);
  assert.deepEqual(initial.map(x=>x.position.x),[64,128,192,512]);
  assert.equal(new Set(initial.map(x=>x.id)).size,4);
  assert.equal(initial[3].name,null);
  assert.equal(initial[3].appearance_token,'sprite:212');
  assert.equal(initial[3].player_slot,2);
  assert.equal(initial[1].player_slot,6);
  assert.equal(initial[3].currently_observed,true);
  assert.doesNotMatch(JSON.stringify(first),/ground_remains|humanoid|building:test|entity:1111|enemy_fog_buildings/);
  assert.deepEqual(recovery(d).building_memory,initial);
  feed(d,upsert(enemy(512,true,41)),roster(64,80));
  const quiet=d.takeDigest({force:true,includeUnchanged:true}).result;
  assert.equal(quiet.building_changes,undefined);
  assert.equal(quiet.building_memory,undefined);
  feed(d,view({},91),upsert(enemy(512,false,41)));
  const lost=d.takeDigest({force:true}).result.building_changes.upsert;
  assert.equal(lost.length,3);
  assert.ok(lost.every(x=>x.currently_observed===false));
  assert.equal(lost.find(x=>x.relation==='enemy').last_seen_tick_ms,41);
  feed(d,upsert({...enemy(512,false,41),name:'Photon Cannon'}));
  assert.deepEqual(d.takeDigest({force:true}).result.building_changes.upsert.map(x=>x.name),['Photon Cannon']);
  feed(d,upsert(),patch('own_units',{['/units/'+own+'/position/x']:99,'/observed_tick_ms':101}));
  const moved=d.takeDigest({force:true}).result.building_changes;
  assert.equal(moved.upsert.length,1);
  assert.equal(moved.upsert[0].id,initial[0].id);
  assert.deepEqual(moved.upsert[0].position,position(99));
  const all=recovery(d).building_memory;
  assert.equal(all.length,4);
  assert.deepEqual(all[3].position,position(512));
  assert.equal(all[3].currently_observed,false);
  assert.equal(all[3].name,'Photon Cannon');
  feed(d,replace('own_units',{status:'unavailable',reason:'paused'}));
  assert.equal(recovery(d).building_memory[0].currently_observed,false);
  feed(d,replace('own_units',observed()));
  assert.deepEqual(d.takeDigest({force:true}).result.building_changes.remove,[initial[0].id]);
  assert.equal(recovery(d).building_memory.length,3);
});

test('different receipt order, snapshot taken before a move, old run and failed submission',()=>{
  const d=new TacticsMacroDigest();
  feed(d,roster(10),upsert(enemy()));
  const a=d.takeDigest({now:0,stage:true});
  assert.deepEqual(d.takeDigest({now:0,preview:true}).result.building_changes,a.result.building_changes);
  feed(d,roster(20));
  a.commit();
  const unack=d.takeDigest({force:true,stage:true});
  assert.deepEqual(unack.result.building_changes.upsert.map(x=>x.position.x),[20]);
  const snapshot=recovery(d);
  feed(d,roster(10));
  d.buildings.accept(snapshot);
  const owed=d.takeDigest({force:true,stage:true});
  assert.deepEqual(owed.result.building_changes.upsert.map(x=>x.position.x),[10]);
  d.reset('second');
  owed.commit();
  d.consume(message([upsert(enemy())],{historical:true,current_run_ref:'second'}),{runRef:'second'});
  d.consume(message([view()],{run_ref:'second'}),{runRef:'second'});
  assert.deepEqual(recovery(d).building_memory,[]);
  assert.equal(d.takeDigest().result.building_changes,undefined);
});

test('large pages, unknown names, duplicates, same location, full recovery and one update',()=>{
  const d=new TacticsMacroDigest();
  const many=Array.from({length:824},(_,i)=>({...enemy(80,false),record_token:'building:'+i}));
  for(let j=0;j<many.length;j+=256)feed(d,upsert(...many.slice(j,j+256)));
  assert.equal(d.takeDigest().result.building_changes.upsert.length,824);
  feed(d,upsert(...many));
  assert.equal(d.takeDigest({force:true}),null);
  feed(d,upsert({...many[730],name:'Building'}));
  assert.equal(d.takeDigest({force:true}).result.building_changes.upsert.length,1);
  assert.equal(recovery(d).building_memory.length,824);
  assert.equal(new Set(recovery(d).building_memory.map(b=>b.id)).size,824);
  feed(d,{...upsert(),update:'replace'});
  assert.equal(d.takeDigest({force:true}).result.building_changes.remove.length,824);
});

test('Operator keeps own coordinates and current view, strips replay and refreshes only on acceptance',()=>{
  const state=new PlayerInformationState();
  const prep=(records,flags)=>state.prepare(JSON.stringify([message(records,flags)]));
  prep([roster(),view(),upsert(enemy())]).commit();
  const baseline=state.recoveryMessage({generation:1});
  assert.equal(baseline.records.some(r=>r.source==='remembered_buildings'),false);
  const model=JSON.parse(compactInformationForModel(JSON.stringify([baseline])))[0];
  assert.deepEqual(model.records.find(r=>r.source==='own_units').result.units[own].position,position(64));
  assert.equal(model.records.find(r=>r.source==='observe_view').result.ground_remains,undefined);
  state.prepare(JSON.stringify([baseline]),{rebase:true}).commit();
  assert.deepEqual(state.view.ground_remains,remains);
  const move=patch('observe_view',{'/ground_remains/0/x':198,'/observed_tick_ms':6});
  for(const entry of [prep([move]),prep([move])]){
    assert.equal(JSON.parse(entry.text)[0].records[0].update,'replace');
    assert.equal(JSON.parse(entry.text)[0].records[0].result.ground_remains[0].x,198);
  }
  prep([move]).commit();
  const next=prep([patch('observe_view',{'/observed_tick_ms':7})]);
  assert.doesNotMatch(next.text,/ground_remains/);
  next.commit();
  for(const flag of ['historical','replayed']){
    const batch=prep([view(),move,patch('observe_view',{},['/ground_remains'])],{[flag]:true});
    assert.doesNotMatch(batch.text,/ground_remains|hydralisk|humanoid/);
  }
  prep([patch('observe_view',{'/ground_remains':[]})]).commit();
  assert.deepEqual(state.view.ground_remains,[]);
});


test('repeat pans and a lifted building keep API identities, rebuilding at the same site does not',()=>{
  const d=new TacticsMacroDigest();
  const ally={...at('Barracks',72),relation:'allied',player_slot:6,appearance_token:'sprite:249'};
  const neutral={...ally,relation:'neutral',player_slot:12};
  for(let n=1;n<=20;n++){
    feed(d,view({'entity:a':{...ally,position:position(72+n)},'entity:b':ally,'entity:c':neutral},n*2));
    const snapshot=recovery(d).building_memory;
    assert.deepEqual(snapshot.map(b=>b.id),['B1','B2','B3']);
    assert.deepEqual(snapshot.map(b=>b.position.x),[72+n,72,72]);
    assert.ok(snapshot.every(b=>b.currently_observed));
    feed(d,view({},n*2+1));
    assert.ok(recovery(d).building_memory.every(b=>b.currently_observed===false));
  }
  feed(d,view({'entity:rebuilt':ally}));
  const final=recovery(d).building_memory;
  assert.equal(final.length,4);
  assert.equal(final.find(b=>b.id==='B2').currently_observed,false);
  assert.equal(final.find(b=>b.currently_observed).id,'B4');
});

test('same-run replay and an unavailable camera must not refresh an old sighting',()=>{
  const d=new TacticsMacroDigest();
  feed(d,view(),upsert(enemy(44,false,77)));
  d.consume(message([upsert(enemy(22,true,55))],{replayed:true}),{runRef:run});
  const record=recovery(d).building_memory[0];
  assert.equal(record.position.x,44);
  assert.equal(record.currently_observed,false);
  feed(d,upsert(enemy(100,true,123)),replace('observe_view',{status:'rejected',reason:'busy'}));
  assert.notEqual(recovery(d).building_memory[0].currently_observed,true);
  feed(d,view(),upsert(enemy(100,true,137)));
  assert.equal(recovery(d).building_memory[0].currently_observed,true);
});

function fixture(){
  let now=0;
  const text={operator:[],tactics:[],interaction:[]};
  const client=new ThreeRoleClient({rpc:{async request(method,{threadId,input}){
    assert(['turn/steer','turn/start'].includes(method));
    text[threadId].push(...JSON.parse(input[0].text));
    return {turnId:'turn',turn:{id:'turn'}};
  }},store:{async append(){},async close(){}}});
  client.runRef=run;
  client.tacticsDigest.now=()=>now;
  for(const role of ['tactics','interaction'])client.roles[role]=new RoleInput(client,role,role,{compactModelInput:true});
  const tactics=client.roles.tactics;
  client.bindings.set('tactics','tactics');
  client.receive({method:'turn/started',params:{threadId:'tactics',turn:{id:'turn'}}});
  const retry=phase=>client.updateTacticsDigestRetry({role:'tactics',threadId:'tactics',turnId:'turn',runRef:run,
    phase,requestId:'sample'});
  const send=async(t,...records)=>{
    now=t;
    await client.fanout(JSON.stringify([message(records)]),async v=>{text.operator.push(...JSON.parse(v));});
  };
  const settle=async()=>{await tactics.tail;await client.roles.interaction.tail;await new Promise(r=>setImmediate(r));};
  const summaries=()=>text.tactics.flatMap(m=>m.records??[]).filter(r=>r.source==='tactics_macro_digest');
  const recover=()=>client.deliverRoleRecovery('tactics',tactics,{run,generation:'gen'});
  return {client,tactics,retry,send,settle,text,summaries,recover};
}

test('three-role fanout, actual model text and recovery preserve only intended information',async()=>{
  const {send,settle,text,summaries,recover}=fixture();
  await send(0,roster(),view(),upsert(enemy()),replace('objectives',{status:'observed',text:'Objective'}));
  await settle();
  assert.match(JSON.stringify(text.operator),/ground_remains/);
  assert.match(JSON.stringify(text.interaction),/Objective/);
  assert.doesNotMatch(JSON.stringify(text.interaction),/ground_remains|building_memory|building_changes|Barracks/);
  const initial=summaries()[0].result.building_changes.upsert;
  await send(15001,replace('resources',{status:'observed',minerals:500}));
  await settle();
  assert.doesNotMatch(JSON.stringify(summaries().at(-1)),/building_changes|building_memory|enemy_fog_buildings/);
  recover();
  await settle();
  const recovered=summaries().at(-1).result;
  assert.deepEqual(sort(recovered.building_memory),sort(initial));
  assert.doesNotMatch(JSON.stringify(text.tactics),/ground_remains|humanoid|entity:1111|remembered_buildings/);
  await send(30001,roster(140));
  await settle();
  const update=summaries().at(-1).result;
  assert.equal(update.building_memory,undefined);
  assert.deepEqual(update.building_changes.upsert.map(b=>b.position.x),[140]);
  assert.ok(!update.clear?.includes('building_memory'));
});

test('a held recovery supplies the whole map exactly once after sampling resumes',async()=>{
  const {tactics,retry,send,settle,summaries,recover}=fixture();
  await send(0,roster(),view(),upsert(enemy()));
  await settle();
  let unblock;
  tactics.tail=new Promise(r=>{unblock=r;});
  recover();
  await send(15500,roster(180));
  retry('retrying');unblock();
  await settle();
  assert.equal(summaries().length,1);
  retry('sampling_ended');await settle();
  assert.equal(summaries().length,2);
  assert.deepEqual(summaries()[1].result.building_memory.map(b=>b.position.x),[180,512]);
  await send(33000,roster(220));
  await settle();
  assert.deepEqual(summaries()[2].result.building_changes.upsert.map(b=>b.position.x),[220]);
  assert.equal(summaries()[2].result.building_memory,undefined);
});

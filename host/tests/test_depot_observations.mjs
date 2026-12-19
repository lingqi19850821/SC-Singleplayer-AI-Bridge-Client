import test from 'node:test';
import assert from 'node:assert/strict';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';

const run='match',a='entity:aaaaaaaaaaaaaaaa',b='entity:bbbbbbbbbbbbbbbb',c='entity:cccccccccccccccc';
const position=x=>({x,y:144});
const exact=(mineral,gas,observed_tick_ms)=>({mineral,gas,observed_tick_ms});
const rough=(total_at_least,observed_tick_ms,last_exact)=>({total_at_least,observed_tick_ms,
  ...(last_exact?{last_exact}:{})});
const unknown={status:'unknown'};
const base=(x,gatherers)=>({name:'Terran Command Center',position:position(x),building:true,
  harvest_zones:{mineral:[[[55,66]]]},...(gatherers?{gatherers}:{})});
const replace=(source,result)=>({source,update:'replace',result});
const patch=(source,set,remove=[])=>({source,update:'patch',result:{set,remove}});
const roster=(units,observed_tick_ms)=>replace('own_units',{status:'observed',units,observed_tick_ms});
const sample=(id,reading)=>patch('own_units',{['/units/'+id+'/gatherers']:reading});
const site=(x,tick,kind='mineral')=>({position:position(x),resource_kind:kind,presence:'observed_present',
  observed_tick_ms:tick,form:kind==='gas'?'geyser':'mineral_field',relation:'neutral',
  temporal:'last_observed',remaining:{status:'unknown',value:7890}});
const sites=rows=>replace('resource_sites',{status:'observed',sites:rows,observed_tick_ms:999});
const message=(records,flags={})=>({type:'information',run_ref:run,records,...flags});
const feed=(d,...records)=>d.consume(message(records),{runRef:run});
const recover=d=>d.recoveryRecords().find(r=>r.source==='tactics_macro_digest').result;
const delivered=d=>d.takeDigest({force:true}).result;

test('two depots in one sector keep separate observations across looks and periodic deliveries',()=>{
  const d=new TacticsMacroDigest();
  feed(d,roster({[a]:base(100,unknown),[b]:base(300,unknown),
    [c]:{name:'Terran SCV',position:position(781),gathering:'mineral'},
    'entity:secondWorker':{name:'Terran SCV',position:position(850)}},1));
  const first=d.takeDigest({now:0}).result;
  const [one,two]=first.building_changes.upsert;
  assert.deepEqual([one.id,two.id],['B1','B2']);
  assert.deepEqual(one.gatherers,unknown);
  assert.equal(first.own_summary.gatherers_by_base,undefined);
  const earlier=exact(17,4,10),latest=rough(30,16,earlier),other=rough(20,14);
  for(const event of [sample(a,earlier),sample(b,other),sample(a,latest),
    patch('own_units',{['/units/'+c+'/position/x']:782,'/observed_tick_ms':400})]){
    assert.equal(feed(d,event).majorEvent,false);
  }
  assert.equal(d.takeDigest({now:14999}),null);
  const next=d.takeDigest({now:15000}).result;
  assert.deepEqual(next.building_changes.upsert.map(r=>[r.id,r.gatherers]),[['B1',latest],['B2',other]]);
  assert.doesNotMatch(JSON.stringify(next),/harvest_zones|entity:|gathering|782|unassigned_gatherers/);
  feed(d,sample(a,rough(30,20,earlier)),sample(b,exact(20,0,22)),sample(b,rough(20,24)));
  assert.equal(d.takeDigest({now:30000}),null);
  assert.deepEqual(recover(d).building_memory[0].gatherers,rough(30,20,earlier));
  feed(d,sample(b,exact(0,0,40)));
  const changed=d.takeDigest({now:31000}).result.building_changes;
  assert.deepEqual(changed.upsert.map(r=>[r.id,r.gatherers]),[['B2',exact(0,0,40)]]);
  assert.deepEqual(recover(d).building_memory[0].gatherers,rough(30,20,earlier));
});

test('unavailable does not forget a count, a lifted depot loses it, a replacement gets its own ID',()=>{
  const d=new TacticsMacroDigest();
  feed(d,roster({[a]:base(100,exact(12,1,3))},4));
  delivered(d);
  feed(d,replace('own_units',{status:'unavailable'}));
  assert.deepEqual(recover(d).building_memory[0].gatherers,exact(12,1,3));
  feed(d,roster({[a]:base(100,exact(12,1,3))},6),
    patch('own_units',{['/units/'+a+'/position/x']:181},['/units/'+a+'/gatherers']));
  const lifted=delivered(d).building_changes.upsert[0];
  assert.equal(lifted.id,'B1');
  assert.equal(lifted.gatherers,undefined);
  feed(d,roster({[a]:base(100,unknown)},8));
  assert.deepEqual(delivered(d).building_changes.upsert[0].gatherers,unknown);
  feed(d,roster({[b]:base(100,exact(0,0,10))},11));
  const changes=delivered(d).building_changes;
  assert.deepEqual(changes.remove,['B1']);
  assert.equal(changes.upsert[0].id,'B2');
  assert.deepEqual(changes.upsert[0].gatherers,exact(0,0,10));
});

test('legal resource coordinates survive omission, fog and unavailable, only visibly_absent removes',()=>{
  const d=new TacticsMacroDigest();
  const m=site(11,1),g=site(24,2,'gas');
  feed(d,sites({mineralToken:m,gasToken:g}));
  const first=d.takeDigest({now:0}).result;
  assert.deepEqual(first.resource_changes.upsert,[
    {id:'R1',position:m.position,resource_kind:'mineral',form:m.form,relation:'neutral',observed_tick_ms:1},
    {id:'R2',position:g.position,resource_kind:'gas',form:g.form,relation:'neutral',observed_tick_ms:2},
  ]);
  assert.equal(first.resource_clusters.mineral_patches,1);
  assert.equal(first.resource_clusters.natural_geysers,1);
  assert.equal(first.resource_clusters.total_minerals_known,null);
  assert.doesNotMatch(JSON.stringify(first),/7890|gasToken|mineralToken|remaining/);
  feed(d,sites({mineralToken:{...m,observed_tick_ms:4},gasToken:g}));
  assert.equal(d.takeDigest({now:30000}),null);
  feed(d,sites({}),replace('resource_sites',{status:'unavailable'}));
  assert.deepEqual(recover(d).resource_memory.map(r=>r.observed_tick_ms),[4,2]);
  feed(d,sites({gasToken:{...g,form:'gas_building',relation:'own',observed_tick_ms:6}}));
  const update=delivered(d);
  assert.deepEqual(update.resource_changes.upsert.map(r=>[r.id,r.form,r.relation]),[['R2','gas_building','own']]);
  assert.deepEqual(update.resource_changes.remove,[]);
  feed(d,patch('resource_sites',{'/sites/mineralToken':{...m,presence:'visibly_absent',observed_tick_ms:8}}));
  assert.deepEqual(delivered(d).resource_changes,{remove:['R1'],upsert:[]});
  assert.deepEqual(recover(d).resource_memory.map(r=>r.id),['R2']);
});

test('a delayed receipt acknowledges its copies only, unaccepted and cross-run input never drains the maps',()=>{
  const d=new TacticsMacroDigest();
  feed(d,roster({[a]:base(100,exact(17,1,30))},35),sites({m:site(10,1)}));
  const before=d.takeDigest({now:0,stage:true});
  feed(d,sample(a,rough(20,42)),sites({m:{...site(10,6),presence:'visibly_absent'}}));
  before.commit();
  const staged=d.takeDigest({now:15000,stage:true});
  assert.deepEqual(staged.result.resource_changes.remove,['R1']);
  assert.deepEqual(staged.result.building_changes.upsert[0].gatherers,rough(20,42));
  assert.deepEqual(d.takeDigest({now:15000,preview:true}).result,staged.result);
  const recovery=recover(d);
  feed(d,sample(a,exact(3,1,52)),sites({m:site(10,9)}));
  d.buildings.accept(recovery);
  const stillPending=d.takeDigest({now:15000,stage:true});
  assert.deepEqual(stillPending.result.building_changes.upsert[0].gatherers,exact(3,1,52));
  assert.equal(stillPending.result.resource_changes.upsert.length,1);
  d.reset('second');
  stillPending.commit();
  d.consume(message([sites({m:site(50,3)})]),{runRef:'second'});
  d.consume(message([roster({},1)],{run_ref:'second'}),{runRef:'second'});
  assert.deepEqual(recover(d).resource_memory,[]);
  assert.deepEqual(recover(d).building_memory,[]);
});

test('1,700 resource points are retained and one coordinate correction needs only one row',()=>{
  const d=new TacticsMacroDigest();
  const all=Object.fromEntries(Array.from({length:1700},(_,i)=>['site:'+i,site(i*2,1)]));
  feed(d,sites(all));
  assert.equal(delivered(d).resource_changes.upsert.length,1700);
  feed(d,patch('resource_sites',{'/sites/site:0/position/x':1,'/sites/site:0/observed_tick_ms':3}));
  assert.deepEqual(delivered(d).resource_changes.upsert.map(r=>r.position.x),[1]);
  assert.equal(recover(d).resource_memory.length,1700);
});

test('cached and retired input cannot leak into a later live patch for another depot or site',()=>{
  for(const flags of [{replayed:true,historical:true},{type:'context_recovery'},
    {run_ref:'old',current_run_ref:run,historical:true}]){
    const d=new TacticsMacroDigest();
    const current=exact(10,2,50);
    feed(d,roster({[a]:base(100,current),[b]:base(300,unknown)},60),sites({m:site(40,31)}));
    delivered(d);
    const snapshot=recover(d);
    d.consume(message([roster({[a]:base(100,exact(99,8,1)),[b]:base(300,unknown)},2),
      sites({m:{...site(40,2),presence:'visibly_absent'}})],flags),{runRef:run});
    assert.deepEqual(recover(d).building_memory,snapshot.building_memory);
    assert.deepEqual(recover(d).resource_memory,snapshot.resource_memory);
    feed(d,sample(b,rough(20,62)),patch('resource_sites',{'/sites/g':site(505,59,'gas')}));
    assert.deepEqual(recover(d).building_memory[0].gatherers,current);
    assert.deepEqual(recover(d).resource_memory.map(r=>r.position.x),[40,505]);
  }
});

test('only public observation fields are projected, clock-only updates remain quiet',()=>{
  const d=new TacticsMacroDigest();
  const exactBefore=exact(17,4,10);
  const reading=rough(30,14,exactBefore);
  feed(d,roster({[a]:base(8,{...reading,internal:'private',last_exact:{...exactBefore,hidden:true}})},16),
    sites({m:{...site(10,15),footprint:{left:7},remaining:{status:'last_observed',value:300}},
      bad:{...site(-1,4),position:position(-1)},unknown:{...site(50,2),presence:'unknown'}}));
  const first=delivered(d);
  assert.deepEqual(first.building_changes.upsert[0].gatherers,reading);
  assert.deepEqual(first.resource_changes.upsert.map(r=>r.position.x),[10]);
  assert.equal(first.resource_clusters.total_minerals_known,300);
  assert.doesNotMatch(JSON.stringify(first.resource_changes),/footprint|remaining|300/);
  const revised=rough(30,20,exact(17,4,18));
  feed(d,sample(a,revised));
  assert.equal(d.takeDigest({force:true}),null);
  assert.deepEqual(recover(d).building_memory[0].gatherers,revised);
  feed(d,sample(a,rough(30,27,exact(18,4,24))));
  assert.deepEqual(delivered(d).building_changes.upsert[0].gatherers,rough(30,27,exact(18,4,24)));
});

test('same-run cold outbox replay still bootstraps the first live patches',()=>{
  const d=new TacticsMacroDigest();
  d.consume(message([roster({[a]:base(100,unknown)},1),sites({m:site(55,2)})],
    {historical:true,replayed:true,current_run_ref:run}),{runRef:run});
  assert.deepEqual(recover(d).resource_memory,[]);
  assert.deepEqual(recover(d).building_memory,[]);
  feed(d,replace('resource_sites',{status:'rejected',reason:'busy'}),
    patch('own_units',{'/units/missing/gatherers':exact(2,1,8)}));
  assert.deepEqual(recover(d).resource_memory,[]);
  assert.deepEqual(recover(d).building_memory,[]);
  feed(d,sample(a,exact(4,2,10)),patch('resource_sites',{'/sites/g':site(66,12,'gas')}));
  assert.deepEqual(recover(d).resource_memory.map(r=>r.position.x),[55,66]);
  assert.deepEqual(recover(d).building_memory[0].gatherers,exact(4,2,10));
});

test('model projection, compact recovery and a deferred rebase carry both maps without waking early',async()=>{
  let now=0;
  const inputByRole={operator:[],tactics:[],interaction:[]};
  const client=new ThreeRoleClient({rpc:{async request(method,{threadId,input}){
    assert.ok(['turn/steer','turn/start'].includes(method));
    inputByRole[threadId].push(...JSON.parse(input[0].text));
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
    await client.fanout(JSON.stringify([message(records)]),async v=>{inputByRole.operator.push(...JSON.parse(v));});
  };
  const settle=async()=>{await tactics.tail;await client.roles.interaction.tail;await new Promise(r=>setImmediate(r));};
  const summaries=()=>inputByRole.tactics.flatMap(m=>m.records??[]).filter(r=>r.source==='tactics_macro_digest');
  const rebase=generation=>client.deliverRoleRecovery('tactics',tactics,{run,generation});
  await send(0,roster({[a]:base(100,unknown),[b]:base(300,unknown)},1),sites({m:site(22,2)}),
    replace('objectives',{status:'observed',text:'Objective'}));
  await settle();
  assert.equal(summaries()[0].result.resource_changes.upsert[0].position.x,22);
  await send(9000,sample(a,exact(3,1,100)),sites({m:site(22,2),g:site(333,99,'gas')}));
  await send(14000,sample(b,rough(20,104)));
  await settle();
  assert.equal(summaries().length,1);
  await send(15000,sample(a,exact(5,1,130)));
  await settle();
  const second=summaries()[1];
  assert.equal(second.update,'delta');
  assert.deepEqual(second.result.building_changes.upsert.map(r=>r.gatherers),[exact(5,1,130),rough(20,104)]);
  assert.deepEqual(second.result.resource_changes.upsert.map(r=>r.position.x),[333]);
  rebase('one');await settle();
  const snapshot=summaries()[2].result;
  assert.deepEqual(snapshot.building_memory,second.result.building_changes.upsert);
  assert.deepEqual(snapshot.resource_memory.map(r=>r.position.x),[22,333]);
  await send(30000,replace('resources',{status:'observed',minerals:600}));
  await settle();
  assert.doesNotMatch(JSON.stringify(summaries()[3]),/resource_memory|building_memory|resource_changes|building_changes/);
  let resume;
  tactics.tail=new Promise(resolve=>{resume=resolve;});
  rebase('two');
  await send(47000,sample(a,rough(30,456,exact(5,1,130))),sites({gas2:site(444,46,'gas')}));
  retry('retrying');resume();await settle();
  assert.equal(summaries().length,4);
  retry('sampling_ended');await settle();
  const full=summaries()[4].result;
  assert.deepEqual(full.resource_memory.map(r=>r.position.x),[22,333,444]);
  assert.deepEqual(full.building_memory.map(r=>r.gatherers),[rough(30,456,exact(5,1,130)),rough(20,104)]);
  await send(63000,sample(a,exact(12,1,603)));
  await settle();
  assert.deepEqual(summaries()[5].result.building_changes.upsert.map(r=>r.id),['B1']);
  assert.doesNotMatch(JSON.stringify(summaries()[5]),/resource_memory|building_memory|resource_changes/);
  assert.match(JSON.stringify(inputByRole.operator),/harvest_zones/);
  assert.match(JSON.stringify(inputByRole.interaction),/Objective/);
  assert.doesNotMatch(JSON.stringify(inputByRole.interaction),/gatherers|resource_changes|resource_sites|entity:|harvest_zones/);
  assert.doesNotMatch(JSON.stringify(inputByRole.tactics),/harvest_zones|remaining|entity:|resource_sites|own_units/);
});

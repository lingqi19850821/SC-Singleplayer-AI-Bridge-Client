import assert from 'node:assert/strict';
import test from 'node:test';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {PlayerInformationState} from '../player_information_state.mjs';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';
const source='observe_view',run='current:1',token='entity:carrier';
const enemy=(states,more={})=>({entity_token:token,name:'Terran Battlecruiser',relation:'enemy',
  player_slot:7,position:{x:123,y:987},visible_states:states,...more});
const view=units=>({status:'observed',observed_tick_ms:123,units});
const replace=(result,roleSource=source)=>({source:roleSource,update:'replace',result});
const patch=(set={},remove=[])=>({source,update:'patch',result:{set,remove}});
const message=(records,extra={})=>({type:'information',run_ref:run,current_run_ref:run,records,...extra});
function deliver(d,records,extra){return d.consume([message(records,extra)],{runRef:run});}
const rows=d=>d.payload.visible_unit_effects?.units??[];

test('exposes only the observed target and distinguishes the three simultaneous states',()=>{
  const d=new TacticsMacroDigest();
  deliver(d,[replace(view({[token]:enemy(['cloaked','irradiated','locked_down','defensive_matrix']),
    'entity:nearby':enemy([],{entity_token:'entity:nearby'})})),
    replace({events:[{sequence:2,kind:'own_under_attack',feedback:'visible_weapon_impact',weapon:{name:'iIrradiate'}}]},'events')]);
  assert.deepEqual(rows(d),[{entity_token:token,name:'Terran Battlecruiser',relation:'enemy',player_slot:7,
    visible_states:['locked_down','irradiated','defensive_matrix']}]);
  assert.equal(d.payload.visible_unit_effects.observed_tick_ms,123);
  assert.equal(d.payload.enemy_observed.total,2);
  assert.equal(rows(d)[0].position,undefined);
  assert.equal(rows(d)[0].timer,undefined);
  assert.equal(d.recoveryRecords().find(r=>r.source==='tactics_macro_digest').result.visible_unit_effects,undefined);
});
test('expiration, offscreen removal and a retained selection never report an offscreen effect',()=>{
  const d=new TacticsMacroDigest();
  deliver(d,[replace(view([enemy(['locked_down','irradiated'])]))]);
  assert.equal(rows(d).length,1);
  assert.equal(deliver(d,[patch({'/units/0/visible_states':['irradiated']})]).majorEvent,true);
  assert.deepEqual(rows(d)[0].visible_states,['irradiated']);
  deliver(d,[patch({},['/units/0']),replace({status:'observed',panel:enemy(['irradiated'])},'selected_panel'),
    replace({status:'observed',units:[enemy(['irradiated'])]},'own_units')]);
  assert.equal(d.payload.visible_unit_effects,undefined);
});
test('an ordinary busy read keeps aggregate counts, withholds current effects, then accepts a fresh patch',()=>{
  const d=new TacticsMacroDigest();
  deliver(d,[replace(view({[token]:enemy(['locked_down'])}))]);
  deliver(d,[replace({status:'rejected',reason:'busy'})]);
  assert.equal(d.payload.enemy_observed.total,1);
  assert.equal(d.payload.visible_unit_effects,undefined);
  deliver(d,[patch({'/observed_tick_ms':200})]);
  assert.equal(d.payload.visible_unit_effects.observed_tick_ms,200);
  deliver(d,[replace({...view({[token]:enemy(['locked_down'])}),temporal:'last_observed_not_current'})]);
  assert.equal(d.payload.visible_unit_effects,undefined);
});
test('same-run replay, foreign episodes, and a malformed patch do not revive an old spell',()=>{
  const d=new TacticsMacroDigest();
  deliver(d,[replace(view({[token]:enemy([])}))]);
  deliver(d,[replace(view({[token]:enemy(['defensive_matrix'])}))],{replayed:true});
  deliver(d,[patch({'/observed_tick_ms':150})]);
  assert.deepEqual(rows(d),[]);
  deliver(d,[replace(view({[token]:enemy(['irradiated'])}))],{run_ref:'old',historical:true});
  assert.deepEqual(rows(d),[]);
  deliver(d,[patch({'/units/missing/visible_states':['irradiated']})]);
  assert.deepEqual(rows(d),[]);
  deliver(d,[replace(view({[token]:enemy(['defensive_matrix'])}))]);
  d.reset('next');
  assert.deepEqual(rows(d),[]);
});
test('Operator recovery omits cached spells while leaving original live data and previous ordinary fields intact',()=>{
  const s=new PlayerInformationState();
  s.prepare(JSON.stringify([message([replace(view({[token]:enemy(['cloaked','irradiated'])})),
    replace({status:'observed',panel:{status_text:'Detector',visible_states:['defensive_matrix']}},'selected_panel')])])).commit();
  const r=s.recoveryMessage();
  assert.deepEqual(r.records[0].result.units[token].visible_states,['cloaked']);
  assert.equal(r.records[1].result.panel.visible_states,undefined);
  assert.equal(r.records[1].result.panel.status_text,'Detector');
  assert.deepEqual(s.view.units[token].visible_states,['cloaked','irradiated']);
});

const fleet=(center=7,trend='W')=>({count:8,cells:[5,6],
  cell_counts:[0,0,0,0,center,8-center,0,0,0],trend});

test('only launched fighters on screen remain visible in the ordinary Tactics digest without extra wakeups',()=>{
  const d=new TacticsMacroDigest();
  const sight=(tick,enemy)=>replace({...view({}),observed_tick_ms:tick,interceptors:enemy?{enemy}:{}});
  deliver(d,[sight(10)]);
  d.takeDigest({now:0});
  assert.equal(deliver(d,[sight(20,{...fleet(),x:42,target:'private',parent:'not_visible'})]).majorEvent,false);
  assert.equal(d.takeDigest({now:4000}),null);
  const first=d.takeDigest({now:15000});
  assert.equal(first.result.enemy_observed.total,0);
  assert.deepEqual(first.result.viewport_interceptors,{observed_tick_ms:20,groups:{enemy:fleet()}});
  assert.equal(first.result.recent_interceptors,undefined);
  assert.equal(deliver(d,[patch({'/interceptors/enemy/cell_counts/4':1,
    '/interceptors/enemy/cell_counts/5':7,'/interceptors/enemy/trend':'E','/observed_tick_ms':30})]).majorEvent,false);
  assert.equal(d.takeDigest({now:22000}),null);
  const latest=d.takeDigest({now:30000});
  assert.deepEqual(latest.result.viewport_interceptors.groups.enemy,fleet(1,'E'));
  assert.equal(d.recoveryRecords().find(r=>r.source==='tactics_macro_digest').result.viewport_interceptors,undefined);
  deliver(d,[sight(40)]);
  const absent=d.takeDigest({now:45000});
  assert.equal(absent.result.viewport_interceptors,undefined);
  assert.equal(absent.result.recent_interceptors,undefined);
  assert.equal(d.takeDigest({now:60000}),null);
});

test('brief sightings survive to one accepted digest, stay historical and cannot cross runs or a late commit',()=>{
  const d=new TacticsMacroDigest();
  const shot=tick=>deliver(d,[replace({...view({}),observed_tick_ms:tick,interceptors:{enemy:fleet()}})]);
  const clear=()=>deliver(d,[replace(view({}))]);
  clear();d.takeDigest({now:0});
  shot(100);clear();
  assert.equal(d.takeDigest({now:8000}),null);
  const first=d.takeDigest({now:15000,stage:true});
  assert.deepEqual(first.result.recent_interceptors,{enemy:100});
  assert.equal(first.result.viewport_interceptors,undefined);
  assert.equal(d.recoveryRecords().find(r=>r.source==='tactics_macro_digest').result.recent_interceptors,undefined);
  const retry=d.takeDigest({now:15001,stage:true});
  assert.deepEqual(retry.result.recent_interceptors,{enemy:100});
  shot(140);clear();retry.commit();
  assert.deepEqual(d.takeDigest({now:30001}).result.recent_interceptors,{enemy:140});
  assert.equal(d.takeDigest({now:45001}),null);
  shot(200);clear();d.reset('next');
  assert.equal(d.payload.recent_interceptors,undefined);
});

test('legacy grid, busy and stale observations do not invent a fighter track or a carrier',()=>{
  const d=new TacticsMacroDigest();
  const legacy={count:3,cells:[2,6]};
  const observation=replace({...view({}),interceptors:{enemy:legacy}});
  for(const extra of [{replayed:true},{historical:true},{run_ref:'other',historical:true}]){
    deliver(d,[observation],extra);
    assert.equal(d.payload.viewport_interceptors,undefined);
    assert.equal(d.payload.recent_interceptors,undefined);
  }
  deliver(d,[observation]);
  assert.deepEqual(d.payload.viewport_interceptors.groups.enemy,legacy);
  deliver(d,[replace({status:'rejected',reason:'busy'})]);
  assert.equal(d.payload.viewport_interceptors,undefined);
  deliver(d,[patch({'/observed_tick_ms':200})]);
  assert.deepEqual(d.payload.viewport_interceptors.groups.enemy,legacy);
  deliver(d,[replace({...view({}),temporal:'last_observed_not_current',interceptors:{enemy:fleet()}})]);
  assert.equal(d.payload.viewport_interceptors,undefined);
  assert.equal(d.payload.enemy_observed.total,0);
});

test('the real Host fanout sends screen effects and slot legend to the two playing roles only',async()=>{
  const calls=[],operatorInputs=[];
  const client=new ThreeRoleClient({rpc:{async request(method,params){
    if(!['turn/start','turn/steer'].includes(method))throw new Error(method);
    calls.push({thread:params.threadId,messages:JSON.parse(params.input[0].text)});
    return method==='turn/steer'?{turnId:params.expectedTurnId}:{turn:{id:'turn'}};
  }},store:{async append(){},async close(){}}});
  client.runRef=run;
  for(const role of ['tactics','interaction']){
    client.roles[role]=new RoleInput(client,role,role);
    client.bindings.set(role,role);
  }
  client.receive({method:'turn/started',params:{threadId:'tactics',turn:{id:'t'}}});
  const legend={status:'observed',mode:'player_colors',own_player_slot:2,
    slots:Array.from({length:12},(_,i)=>({player_slot:i+1,map_rgb:[i,0,0],minimap_rgb:[i,0,0],
      minimap_color_source:'player_color'}))};
  const send=async records=>{
    await client.fanout(JSON.stringify([message(records)]),async value=>{
      operatorInputs.push(...JSON.parse(value));
      return {status:'accepted'};
    });
    await client.roles.tactics.tail;await client.roles.interaction.tail;
    await new Promise(resolve=>setImmediate(resolve));
  };
  const settleView=view({[token]:enemy(['locked_down','defensive_matrix']),
    'entity:other':enemy([],{entity_token:'entity:other',player_slot:3})});
  settleView.interceptors={enemy:fleet()};
  await send([replace({status:'available',world_pixels:{width_px:4096,height_px:4096},player_colors:legend},
    'minimap_geometry'),replace(settleView)]);
  const received=thread=>calls.filter(call=>call.thread===thread).flatMap(c=>c.messages).flatMap(m=>m.records??[]);
  const digest=received('tactics').find(r=>r.source==='tactics_macro_digest').result;
  assert.equal(digest.visible_unit_effects.units[0].entity_token,token);
  assert.deepEqual(digest.visible_unit_effects.units[0].visible_states,['locked_down','defensive_matrix']);
  assert.deepEqual(digest.enemy_observed.groups_by_player_slot.map(g=>g.player_slot),[3,7]);
  assert.equal(digest.player_colors.slots[6].player_slot,7);
  assert.deepEqual(digest.viewport_interceptors.groups.enemy,fleet());
  assert.deepEqual(operatorInputs[0].records.find(r=>r.source==='observe_view').result.interceptors.enemy,fleet());
  assert.ok(!received('tactics').some(r=>r.source==='observe_view'));
  assert.ok(operatorInputs.flatMap(m=>m.records??[]).some(r=>r.source==='observe_view'&&r.result.units[token].player_slot===7));
  assert.deepEqual(received('interaction'),[]);
});

test('Operator replay does not republish a screen-only effect from a stored unit or nested patch',()=>{
  const s=new PlayerInformationState();
  const prepare=(records,extra)=>s.prepare(JSON.stringify([message(records,extra)]));
  const begin=prepare([replace(view({[token]:enemy(['cloaked','irradiated'])}))],{replayed:true});
  assert.deepEqual(JSON.parse(begin.text)[0].records[0].result.units[token].visible_states,['cloaked']);
  begin.commit();
  const update=prepare([patch({['/units/'+token+'/visible_states/1']:'defensive_matrix'})],{replayed:true});
  assert.deepEqual(JSON.parse(update.text)[0].records[0].result.set,{});
  update.commit();
  assert.deepEqual(s.view.units[token].visible_states,['cloaked','defensive_matrix']);
});

const recallArea={kind:'recall',visible_bounds_px:{left:100,right:170,top:25,bottom:86}};
const spellView=(tick,areas=[],states=[])=>({...view({[token]:enemy(states)}),observed_tick_ms:tick,visible_effects:areas});

test('Recall counts only visible areas, never infers a caster, destination or allegiance',()=>{
  const d=new TacticsMacroDigest();
  const sample=spellView(40,[{...recallArea,caster:'private',target:'hidden'},recallArea,
    {kind:'dark_swarm'}, {kind:'recall'}, {...recallArea,visible_bounds_px:{left:3,right:1,top:0,bottom:1}}]);
  deliver(d,[replace(sample)]);
  const first=d.takeDigest({now:0}).result;
  assert.deepEqual(first.visible_recall,{observed_tick_ms:40,count:2});
  assert.doesNotMatch(JSON.stringify(first),/private|hidden|visible_bounds_px/);
  deliver(d,[patch({'/observed_tick_ms':41,'/visible_effects':[]})]);
  const clear=d.takeDigest({now:4000}).result;
  assert.equal(clear.visible_recall,undefined);
  assert.equal(clear.recent_spell_sightings,undefined);
  for(const meta of [{replayed:true},{historical:true},{type:'context_recovery'},{run_ref:'old'}]){
    deliver(d,[replace(sample)],meta);
    assert.equal(d.payload.visible_recall,undefined);
  }
  deliver(d,[{...replace(sample),restored_from_cache:true}]);
  assert.equal(d.payload.visible_recall,undefined);
  assert.equal(d.payload.recent_spell_sightings,undefined);
});

test('brief Recall and Stasis sightings survive until acceptance without becoming current or crossing a run',()=>{
  const d=new TacticsMacroDigest();
  const sample=(tick,active)=>deliver(d,[replace(active?
    spellView(tick,[recallArea],['stasis_field']):spellView(tick))]);
  sample(10,false);d.takeDigest({now:0});
  sample(20,true);sample(30,false);
  assert.equal(d.takeDigest({now:100}),null);
  const first=d.takeDigest({now:3000,stage:true});
  const history={recall:{observed_tick_ms:20,count:1},stasis_field:{observed_tick_ms:20,count:1}};
  assert.deepEqual(first.result.recent_spell_sightings,history);
  assert.equal(first.result.visible_unit_effects,undefined);
  assert.equal(first.result.visible_recall,undefined);
  assert.doesNotMatch(JSON.stringify(d.recoveryRecords()),/stasis_field|recall|recent_spell/);
  const retry=d.takeDigest({now:3001,stage:true});
  assert.deepEqual(retry.result.recent_spell_sightings,history);
  sample(40,true);sample(50,false);retry.commit();
  assert.equal(d.takeDigest({now:6500}).result.recent_spell_sightings.recall.observed_tick_ms,40);
  assert.equal(d.takeDigest({now:25000}),null);
  sample(70,true);d.reset('next');first.commit();
  assert.doesNotMatch(JSON.stringify(d.payload),/stasis_field|recall|recent_spell/);
});

test('cached and replayed macro snapshots discard current and recent spell fields',()=>{
  const s=new PlayerInformationState();
  const spells=replace({run_ref:run,resources:{minerals:50},visible_recall:{count:1},
    visible_unit_effects:{units:[enemy(['stasis_field'])]},
    recent_spell_sightings:{recall:{count:1}}},'tactics_macro_digest');
  s.prepare(JSON.stringify([message([spells])])).commit();
  assert.doesNotMatch(JSON.stringify(s.recoveryMessage()),/recall|stasis_field|recent_spell/);
  const replay=s.prepare(JSON.stringify([message([spells],{replayed:true})]));
  assert.doesNotMatch(replay.text,/recall|stasis_field|recent_spell/);
  assert.match(replay.text,/minerals/);
});

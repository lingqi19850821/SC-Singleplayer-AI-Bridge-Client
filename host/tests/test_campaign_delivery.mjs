import test from 'node:test';
import assert from 'node:assert/strict';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {readPlayerReference} from '../player_reference.mjs';
import {deltaRecord} from '../information_projection.mjs';

const worker='entity:1234567890abcdef',site='entity:2234567890abcdef';
const view='observe_view';
const message=(record,extra={})=>({type:'information',run_ref:'current',records:[record],...extra});
const replace=(result,source=view)=>({source,update:'replace',result});
const patch=(set,remove=[],source=view)=>({source,update:'patch',result:{set,remove}});
function accept(state,record,extra){
  const task=state.prepare(JSON.stringify([message(record,extra)]));
  const projected=JSON.parse(compactInformationForModel(task.text,state))[0].records[0];
  task.commit();
  return projected.result;
}

test('Operator sees a whole fresh grid on the same view packet, including same-coverage concentration and reversal',()=>{
  const s=new PlayerInformationState();
  const grid={count:8,cells:[5,6],cell_counts:[0,0,0,0,7,1,0,0,0],trend:'W'};
  const carrier={entity_token:worker,name:'Protoss Carrier',relation:'enemy',position:{x:80,y:123}};
  accept(s,replace({status:'observed',observed_tick_ms:1,units:{[worker]:carrier},interceptors:{enemy:grid}}));
  const out=accept(s,patch({'/interceptors/enemy/cell_counts/4':1,'/interceptors/enemy/cell_counts/5':7,
    '/interceptors/enemy/trend':'E','/observed_tick_ms':21,['/units/'+worker+'/position/x']:81}));
  const current={...grid,cell_counts:[0,0,0,0,1,7,0,0,0],trend:'E'};
  assert.deepEqual(out.set['/interceptors'],{enemy:current});
  assert.deepEqual(out.xy[worker],[81,null]);
  assert.deepEqual(s.view.units[worker].position,{x:81,y:123});
  assert.deepEqual(accept(s,patch({'/observed_tick_ms':41})).set['/interceptors'],{enemy:current});
  assert.equal(accept(s,patch({},['/interceptors/enemy/trend'])).set['/interceptors'].enemy.trend,undefined);
  assert.deepEqual(accept(s,patch({},['/interceptors/enemy'])).remove,['/interceptors/enemy']);
  assert.equal(s.recoveryMessage({run:'current',generation:1}).records.find(r=>r.source===view).result.interceptors,undefined);
});

test('normal Operator context preserves brood zero, coarse fighters and distinct visible areas',()=>{
  const state=new PlayerInformationState();
  const area={kind:'psionic_storm',visible_bounds_px:{left:10,right:50,top:5,bottom:20}};
  const frame={status:'observed',units:{[site]:{entity_token:site,relation:'own',larva_count:0}},
    interceptors:{enemy:{count:3,cells:[1,9]}},visible_effects:[area,area]};
  const delivered=accept(state,replace(frame));
  assert.equal(delivered.units[site].larva_count,0);
  assert.deepEqual(delivered.interceptors,frame.interceptors);
  assert.deepEqual(delivered.visible_effects,[area,area]);
  const movement=accept(state,patch({'/interceptors/enemy/cells/0':5}));
  assert.equal(movement.set['/interceptors/enemy/cells/0'],5);
  assert.deepEqual(state.view.interceptors.enemy,{count:3,cells:[5,9]});
  accept(state,patch({'/interceptors/enemy/cells':[5]}));
  assert.deepEqual(state.view.interceptors.enemy,{count:3,cells:[5]});
  const delta=accept(state,patch({['/units/'+site+'/larva_count']:1,'/visible_effects':[]},['/interceptors/enemy']));
  assert.equal(delta.unit_fields[site].larva_count,1);
  assert.deepEqual(delta.set['/visible_effects'],[]);
  assert.deepEqual(delta.remove,['/interceptors/enemy']);
  assert.equal(state.view.units[site].larva_count,1);
  assert.deepEqual(state.view.interceptors,{});
});

test('a builder has a site marker, and stop-repair clears only the named worker',()=>{
  const state=new PlayerInformationState();
  const actor={entity_token:worker,position:{x:61,y:34},name:'Terran SCV',
    position_basis:'construction_site',constructing:true,construction_target:site};
  const roster={status:'observed',units:{[site]:{builder:worker},[worker]:actor}};
  const own=accept(state,replace(roster,'own_units'));
  assert.equal(own.units[worker].construction_target,site);
  assert.equal(own.units[site].builder,worker);
  const select=row=>({selection:{pid:7,process_creation:'134389552027987843',epoch:3,generation:2,count:1},
    owned:true,positions_observed_tick_ms:60,members:[row]});
  const first=select({...actor,position:{x:10,y:30}});
  const unrelated={...actor,construction_target:'entity:another'};
  const delta=deltaRecord({source:'current_selection',update:'replace',result:select(unrelated)},first,roster);
  assert.equal(delta?.result.positions_from_own_units,undefined);
  const workers={status:'observed',units:{[worker]:{repairing:true},[site]:{repairing:true}}};
  accept(state,replace(workers));
  const end=accept(state,patch({},['/units/'+worker+'/repairing']));
  assert.deepEqual(end.remove,['/units/'+worker+'/repairing']);
  assert.deepEqual(state.view.units[worker],{});
  assert.equal(state.view.units[site].repairing,true);
});

test('Tactics only gets attached states from legal live rows and clears them on loss',()=>{
  const digest=new TacticsMacroDigest(),state=new PlayerInformationState();
  const effects=['locked_down','irradiated','defensive_matrix','stasis_field','plagued'];
  const frame=replace({status:'observed',observed_tick_ms:85,units:{[worker]:{entity_token:worker,
    relation:'enemy',visible_states:effects}},visible_effects:[{kind:'dark_swarm'}],
    interceptors:{enemy:{count:2,cells:[3,6]}}});
  digest.consume([message(frame)],{runRef:'current'});
  assert.deepEqual(digest.payload.visible_unit_effects.units[0].visible_states,effects);
  digest.consume([message(patch({},['/units/'+worker]))],{runRef:'current'});
  assert.equal(digest.payload.visible_unit_effects,undefined);
  accept(state,frame);
  const recovery=state.recoveryMessage().records.find(r=>r.source===view).result;
  assert.deepEqual(recovery.units[worker].visible_states,[]);
  assert.equal(recovery.visible_effects,undefined);
  assert.equal(recovery.interceptors,undefined);
  const old=accept(state,patch({'/interceptors/enemy/count':4,'/interceptors/enemy/cells/1':9,'/visible_effects/0/kind':'psionic_storm',
    ['/units/'+worker+'/visible_states/0']:'plagued'}),{replayed:true});
  assert.doesNotMatch(JSON.stringify(old),/plagued|psionic_storm|interceptors/);
  assert.deepEqual(state.view.interceptors.enemy,{count:4,cells:[3,9]});
});

test('the installed source manual lookup exposes the new parameters and live state rules',()=>{
  for(const [mode,query,keys] of [['op','select_at',['larva_of','gathering','entity_token']],
      ['op','select_same_type',['larva:true','x,y']],
      ['topic','automatically-supplied-fields',['repairing','construction_site','larva_count','hatching_target',
        'stasis_field','plagued','psionic_storm','interceptors','3x3 screen grid','7–9 bottom','scarab','cell_counts','trend','Carrier','viewport_interceptors','recent_interceptors']]]){
    const value=readPlayerReference({mode,query});
    assert.equal(value.status,'ok');
    for(const key of keys)assert.ok(JSON.stringify(value.excerpts).includes(key),key);
  }
});

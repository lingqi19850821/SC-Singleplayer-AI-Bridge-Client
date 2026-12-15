import test from 'node:test';
import assert from 'node:assert/strict';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';
import {deltaRecord} from '../information_projection.mjs';

const one='entity:0123456789abcdef',two='entity:1123456789abcdef',worker='entity:2123456789abcdef';
const workerRow={entity_token:worker,name:'Terran SCV',type_token:'type:a',
  bounds_px:[8,9,8,10],position_basis:'gathering_site',gathering:'mineral',position:{x:342,y:168}};
const base=(id,x,mineral,gas)=>({entity_token:id,name:'Terran Command Center',position:{x,y:52},
  bounds_px:[58,41,58,41],gatherers:{mineral,gas}});
const roster={status:'observed',observed_tick_ms:60,
  units:{[one]:base(one,30,0,1),[two]:base(two,1270,1,0),[worker]:workerRow},
  unassigned_gatherers:{mineral:3,gas:2}};
const replace=result=>({source:'own_units',update:'replace',result});
const swap={source:'own_units',update:'patch',result:{set:{
  ['/units/'+one+'/gatherers/mineral']:1,['/units/'+two+'/gatherers/mineral']:0,
  '/observed_tick_ms':80},remove:[]}};
const message=(...records)=>({type:'information',run_ref:'r',records});

test('each actual receiver has separate counts in the ordinary Tactics digest, no identity or pixel leaks',()=>{
  const digest=new TacticsMacroDigest();
  const eat=record=>digest.consume([message(record)],{runRef:'r'});
  eat(replace(roster));
  const initial=digest.takeDigest({now:0}).result;
  const {gatherers_by_base:depots,unassigned_gatherers:pending}=initial.own_summary;
  assert.deepEqual(depots,[
    {name:'Terran Command Center',sector:'bucket:0,0',mineral:0,gas:1},
    {name:'Terran Command Center',sector:'bucket:2,0',mineral:1,gas:0},
  ]);
  assert.deepEqual(pending,{mineral:3,gas:2});
  assert.doesNotMatch(JSON.stringify(initial),/entity:|gathering_site|bounds_px|"position":/);
  eat(swap);
  assert.equal(digest.takeDigest({now:14999}),null);
  const later=digest.takeDigest({now:15000}).result.own_summary;
  assert.deepEqual(later.gatherers_by_base.map(base=>base.mineral),[1,0]);
  eat(replace({...roster,temporal:'last_observed_not_current'}));
  assert.equal(digest.takeDigest({force:true,now:16000}).result.own_summary.gatherers_by_base,undefined);
  digest.reset('r');
  const {unassigned_gatherers,...legacy}=roster;
  eat(replace(legacy));
  const old=digest.takeDigest({now:0}).result.own_summary;
  assert.equal(old.gatherers_by_base,undefined);
  assert.equal(old.unassigned_gatherers,undefined);
});

test('the operator keeps sizes, one count per base and the resource marker through deltas and recovery',()=>{
  const state=new PlayerInformationState();
  const send=record=>{
    const task=state.prepare(JSON.stringify([message(record)]));
    const out=JSON.parse(compactInformationForModel(task.text,state))[0].records[0];
    task.commit();return out;
  };
  const {result:{units}}=send(replace(roster));
  assert.equal(units[worker].gathering,'mineral');
  assert.equal(units[worker].position_basis,'gathering_site');
  assert.deepEqual(units[worker].bounds_px,[8,9,8,10]);
  assert.deepEqual(units[two].gatherers,{mineral:1,gas:0});
  const patch=send(swap);
  assert.deepEqual(patch.result.unit_fields,{[one]:{'gatherers/mineral':1},[two]:{'gatherers/mineral':0}});
  assert.equal(patch.result.xy,undefined);
  const recovered=state.recoveryMessage().records.find(r=>r.source==='own_units').result;
  assert.equal(recovered.units[one].gatherers.mineral,1);
  assert.equal(recovered.units[two].gatherers.mineral,0);
  assert.deepEqual(recovered.units[worker],workerRow);
});

test('selection only shares matching resource markers, releasing the job clears both tags',()=>{
  const select=row=>({selection:{pid:7,process_creation:'134389552027987843',epoch:3,generation:2,count:1},
    owned:true,positions_observed_tick_ms:60,members:[row]});
  const delta=(before,after)=>deltaRecord({source:'current_selection',update:'replace',
    result:select(after)},select(before),roster).result;
  const before={...workerRow,position:{x:14,y:22}};
  assert.equal(delta(before,workerRow).positions_from_own_units,true);
  const gas=delta(before,{...workerRow,gathering:'gas'});
  assert.equal(gas.positions_from_own_units,undefined);
  assert.deepEqual(gas.member_changes[worker].position,workerRow.position);
  const {gathering,position_basis,...released}=workerRow;
  const next=delta(before,released);
  assert.deepEqual(next.member_changes[worker].clear.sort(),['gathering','position_basis']);
  assert.deepEqual(next.member_changes[worker].position,released.position);
});

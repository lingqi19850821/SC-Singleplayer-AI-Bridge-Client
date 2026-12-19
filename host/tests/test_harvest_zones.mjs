import test from 'node:test';
import assert from 'node:assert/strict';
import {PlayerInformationState, compactInformationForModel} from '../player_information_state.mjs';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';
import {INTERACTION_ALLOWED_SOURCES} from '../coordinator.mjs';
import {rolePrompt} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';
import {actionToolResult} from '../codex_player_driver.mjs';

const id='entity:0123456789abcdef';
const zones={mineral:[[[117,1813],[373,1669],[395,1669],[395,1963],[245,1963]]],
             gas:[[[373,1669],[395,1669],[747,1845],[747,1867],[725,1867],[373,1691]]]};
const base={name:'Zerg Hatchery',entity_token:id,position:{x:384,y:1680},
  gatherers:{mineral:4,gas:1},harvest_zones:zones};
const replace={source:'own_units',update:'replace',result:{status:'observed',units:{[id]:base},
  observed_tick_ms:12,unassigned_gatherers:{mineral:0,gas:0}}};
const message=record=>({type:'information',run_ref:'r',records:[record]});

test('operator receives polygons, recovery, changed corners and removal',()=>{
  const state=new PlayerInformationState();
  const send=record=>{
    const task=state.prepare(JSON.stringify([message(record)]));
    const out=JSON.parse(compactInformationForModel(task.text,state))[0].records[0];
    task.commit();
    return out.result;
  };
  assert.deepEqual(send(replace).units[id].harvest_zones,zones);
  const path='/units/'+id+'/harvest_zones';
  const patch=send({source:'own_units',update:'patch',result:{
    set:{[path+'/gas/0/1/0']:399},remove:[path+'/mineral']}});
  assert.equal(patch.unit_fields[id]['harvest_zones/gas/0/1/0'],399);
  assert.deepEqual(patch.remove,[path+'/mineral']);
  const restored=state.recoveryMessage().records.find(r=>r.source==='own_units');
  assert.equal(restored.restored_from_cache,true);
  assert.equal(restored.result.units[id].harvest_zones.gas[0][1][0],399);
  assert.equal(restored.result.units[id].harvest_zones.mineral,undefined);
  send({source:'own_units',update:'patch',result:{set:{},remove:[path]}});
  assert.equal(state.ownUnits.units[id].harvest_zones,undefined);
});

test('other roles retain the existing summary and source boundaries',()=>{
  const digest=new TacticsMacroDigest();
  digest.consume([message(replace)],{runRef:'r'});
  const value=digest.takeDigest({now:0}).result;
  assert.equal(value.own_summary.gatherers_by_base[0].mineral,4);
  assert.doesNotMatch(JSON.stringify(value),/harvest_zones|1813|1963/);
  assert.equal(INTERACTION_ALLOWED_SOURCES.includes('own_units'),false);
  for(const role of ['interaction','tactics']) assert.doesNotMatch(rolePrompt(role),/harvest_zones/);
});

test('only Operator gets larva movement limits for single and mixed selections',()=>{
  const reminder = /Larvae move around.*Hatchery.*block construction/i;
  const orders = /ignore all movement orders, whether selected alone or with other units/i;
  const operator = rolePrompt('operator');
  assert.match(operator, reminder);
  const larva = operator.split(/\r?\n- /).find(item => item.startsWith('Larvae ')) ?? '';
  assert.match(larva.replace(/\s+/g, ' '), orders);
  assert.match(larva, /API omits their live positions/);
  assert.doesNotMatch(operator, /place buildings a little farther away/);
  for (const role of ['interaction', 'tactics']) {
    assert.doesNotMatch(rolePrompt(role), reminder);
    assert.doesNotMatch(rolePrompt(role), orders);
  }
});

test('manual and operator describe a display field, placement remains unchanged',()=>{
  const manual=readPlayerReference({mode:'topic',query:'automatically-supplied-fields'});
  const text=manual.excerpts.map(row=>row.text).join(' ');
  for(const source of [text,rolePrompt('operator')]){
    assert.match(source,/harvest_zones/);
    assert.match(source,/informational only/i);
  }
  const grid={status:'observed',grid:['GFR'],grid_origin:{x:192,y:1696},footprint:{width:96,height:64}};
  const result=actionToolResult({feedback:{placement_grid:grid}},true,false,true);
  assert.deepEqual(JSON.parse(result.contentItems[0].text).feedback.placement_grid,grid);
});

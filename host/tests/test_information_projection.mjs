import test from 'node:test';
import assert from 'node:assert/strict';
import {PlayerInformationState,encodeInformationInput,compactInformationForModel,applyInformationPatch} from '../player_information_state.mjs';
import {actionToolResult} from '../codex_player_driver.mjs';
import {compactCard} from '../information_projection.mjs';

const ticket={pid:12,process_creation:'134389552027987843',epoch:7,generation:1,count:1};
const token='entity:001c16f807508814';
const marine={entity_token:token,position:{x:120,y:120},name:'Terran Marine',type_token:'type:10',hp:36};
const selected=(member=marine,t=ticket)=>({selection:t,owned:true,members:[member]});
const replace=(source,result)=>({source,update:'replace',result});
const selection=(member,t)=>({...replace('current_selection',selected(member,t)),feedback_revision:1});
const wire=(records,extra={})=>encodeInformationInput([{type:'information',run_ref:'a',records,...extra}]);
function send(state,records,{commit=true,extra={}}={}){
  const task=state.prepare(wire(records,extra));
  const projected=JSON.parse(compactInformationForModel(task.text,state))[0];
  if(commit)task.commit();
  return projected.records;
}
test('only the accepted selection is used, invalidation and rebase are full snapshots',()=>{
  const state=new PlayerInformationState();
  assert.equal(send(state,[selection()])[0].update,'replace');
  const change={...marine,hp:20,energy:0};
  assert.equal(send(state,[selection(change)],{commit:false})[0].update,'delta');
  const updated=send(state,[selection({...change,position:{x:1,y:2}})])[0];
  assert.deepEqual(updated.result.member_changes[token],{position:{x:1,y:2},hp:20,energy:0});
  assert.deepEqual(send(state,[selection()])[0].result.member_changes[token].clear,['energy']);
  for(const other of [selection({...change,type_token:'morph'}),selection({...marine,entity_token:'entity:b'}),
      selection(marine,{...ticket,process_creation:'134389552027987842'}),selection(marine,{...ticket,generation:2})])
    assert.equal(send(state,[other],{commit:false})[0].update,'replace');
  const stale=state.prepare(wire([selection(change)]));
  state.rememberFeedback('current_selection',{fresh:true,result:selected({...marine,hp:15})});
  stale.commit();
  assert.equal(state.recoveryMessage().records[0].result.members[0].hp,15);
  assert.equal(send(state,[selection()])[0].update,'replace');
  for(const extra of [{historical:true},{replayed:true},{run_ref:'b'},{type:'context_recovery'}])
    assert.equal(send(state,[selection(change)],{extra,commit:false})[0].update,'replace');
  assert.equal(state.records.get('current_selection').result.members[0].hp,36);
});

test('selection shares only positions from an identical, same-tick, same-message roster',()=>{
  const state=new PlayerInformationState();
  const row={...marine,knowledge_token:marine.type_token,bounds_px:[8,9,8,10]};
  const {type_token,...peer}=row;
  const current=(t,x,hp=36)=>replace('current_selection',{
    ...selected({...row,position:{x,y:120},hp}),positions_observed_tick_ms:t});
  const roster=(t,x,fields={})=>replace('own_units',{status:'observed',observed_tick_ms:t,
    units:{[token]:{...peer,position:{x,y:120},...fields}}});
  send(state,[current(10,120),roster(10,120)]);
  const patch={source:'own_units',update:'patch',result:{set:{
    '/observed_tick_ms':20,['/units/'+token+'/position/x']:55},remove:[]}};
  const linked=send(state,[patch,current(20,55,11)])[1];
  assert.deepEqual(linked.result,{member_changes:{[token]:{hp:11}},positions_observed_tick_ms:20,
    positions_from_own_units:true});
  assert.deepEqual(state.states.get('current_selection').members[0].position,{x:55,y:120});
  for(const peers of [[],[roster(29,60)],[roster(30,61)],[roster(30,60,{entity_token:'entity:b'})],
    [roster(30,60,{knowledge_token:'type:other'})],[roster(30,60,{position_basis:'carrier'})],
    [roster(30,60),roster(30,60)]]){
    const result=send(state,[current(30,60),...peers],{commit:false})[0].result;
    assert.equal(result.positions_from_own_units,undefined);
    assert.deepEqual(result.member_changes[token].position,{x:60,y:120});
  }
  const recovered=state.recoveryMessage({generation:3});
  const [model]=JSON.parse(compactInformationForModel(encodeInformationInput([recovered]),state));
  assert.equal(model.record_defaults.temporal,'cached_observation_not_new_observation');
  for(const r of model.records){
    const original=recovered.records.find(v=>v.source===r.source);
    assert.equal(r.update,'replace');
    assert.deepEqual({...model.record_defaults,...r,result:original.result},original);
  }
  assert.equal(model.records.find(r=>r.source==='current_selection').result.members[0].position.x,55);
  const mixed=structuredClone(recovered);
  mixed.records[0].temporal='observed';
  const [unfolded]=JSON.parse(compactInformationForModel(encodeInformationInput([mixed]),state));
  assert.equal(unfolded.record_defaults,undefined);
  assert.equal(unfolded.records[0].temporal,'observed');
});

test('unit grouping preserves precision, null axis, changed motion, removal, insertion and irregular paths',()=>{
  const state=new PlayerInformationState();
  const before={units:{[token]:{...marine,bounds_px:[8,9,8,10],motion:{dx:1,dy:0,dir:'E',dt_ms:93}}}};
  send(state,[replace('observe_view',before)]);
  const q='/units/'+token;
  const patch={set:{[q+'/position/x']:0,[q+'/tile_position/x']:0,[q+'/hp']:21,
    '/observed_tick_ms':105,'/units/entity:b':{entity_token:'entity:b',position:{x:14,y:12},bounds_px:[8,9,8,10]}},
    remove:[q+'/motion']};
  // Supply the full canonical tile pair to exercise normal RFC6901 validation.
  before.units[token].tile_position={x:3,y:3};
  send(state,[replace('observe_view',before)]);
  const result=send(state,[{source:'observe_view',update:'patch',result:patch}])[0].result;
  assert.deepEqual(result.unit_fields[token].xy,[0,null]);
  assert.deepEqual(result.remove,[q+'/motion']);
  assert.deepEqual(result.unit_fields[token],{hp:21,xy:[0,null]});
  assert.deepEqual(result.add_units['entity:b'].bounds_px,[8,9,8,10]);
  assert.deepEqual(result.set,{'/observed_tick_ms':105});
  assert.deepEqual(state.view,applyInformationPatch(before,patch));
  assert.equal(state.recoveryMessage().records[0].result.units[token].motion,undefined);
  assert.throws(()=>applyInformationPatch(before,result),/invalid public information patch/);
  const mixed=wire([{source:'observe_view',update:'patch',result:{remove:[],set:{
    [q+'/position/x']:33,[q+'/tile_position/x']:7,'/units/entity:a~1b/position/y':11}}}]);
  const check=JSON.parse(compactInformationForModel(mixed))[0].records[0].result;
  assert.equal(check.unit_fields[token]['tile_position/x'],7);
  assert.equal(check.set['/units/entity:a~1b/position/y'],11);
});

test('every visible unit keeps dimensions on first delivery and recovery, for all relations',()=>{
  const state=new PlayerInformationState();
  const units=Object.fromEntries(['enemy','own','allied','neutral'].map((relation,index)=>{
    const id='entity:'+index;
    return [id,{relation,entity_token:id,bounds_px:[8+index,9,8,10],...(index===1?{}:{position:{x:48,y:17}})}];
  }));
  units['entity:building']={relation:'enemy',position_basis:'observed_visible_point',
    position:{x:2,y:2},bounds_px:[48,40,56,32]};
  const first=send(state,[replace('observe_view',{status:'observed',units})])[0].result.units;
  const move=send(state,[{source:'observe_view',update:'patch',result:{
    set:{'/units/entity:0/position/x':20},remove:[]}}])[0].result;
  assert.deepEqual(move.xy['entity:0'],[20,null]);
  assert.ok(!JSON.stringify(move).includes('bounds_px'));
  const recovery=JSON.parse(compactInformationForModel(encodeInformationInput([state.recoveryMessage({generation:2})])))[0];
  const recovered=recovery.records.find(r=>r.source==='observe_view').result.units;
  for(const [id,row] of Object.entries(units))for(const copy of [first,recovered]){
    assert.deepEqual(copy[id].bounds_px,row.bounds_px);
    assert.equal(copy[id].relation,row.relation);
  }
  assert.equal(recovered['entity:0'].position.x,20);
  assert.equal(recovered['entity:1'].position,undefined);
});

test('card tickets remain reconstructible and the old tool response stays available',()=>{
  const base={...ticket,card_generation:4};
  const buttons=[1,2,3].map(slot=>({slot,button:{...base,slot},enabled:slot!==1,disabled_text:slot===1?'blocked':''}));
  const card={status:'observed',buttons,production_queue:[3]};
  const response={result:{status:'applied'},feedback:{non_atomic:true,command_card:{fresh:true,result:card},
    placement_grid:{status:'observed',grid:['GRF'],engine_click_offset:{x:7,y:3},raster:{encoding:'png_base64',data:'abc'}}}};
  const raw=structuredClone(response);
  const result=actionToolResult(response,true,false,true);
  const {command_card,placement_grid}=JSON.parse(result.contentItems[0].text).feedback;
  assert.deepEqual(command_card.result.buttons.map(row=>({...row,button:{...command_card.result.button_base,slot:row.slot}})),buttons);
  assert.equal(command_card.fresh,true);
  assert.deepEqual(placement_grid,{status:'observed',grid:['GRF'],engine_click_offset:{x:7,y:3}});
  const full=JSON.parse(actionToolResult(response,true,false).contentItems[0].text).feedback;
  assert.deepEqual(full.command_card.result,card);
  assert.deepEqual(full.placement_grid.color_rows,['🟩🟥🟨']);
  assert.equal(actionToolResult(response,true,true,true).contentItems[1].type,'inputImage');
  assert.deepEqual(response,raw);
  card.buttons[1].button.card_generation++;
  assert.equal(compactCard(card),card);
});

test('first learned facts, revisions, simultaneous modes, lost facts and a new mission',()=>{
  const a={name:'Tank',token:'type:1',status:'prior_mission',skills:[{slot:1,name:'Move'}]};
  const b={name:'Tank',token:'type:2',status:'current_mission',skills:[{slot:2,name:'Change Mode'}]};
  const table=units=>replace('learned_capabilities',{status:'observed',units});
  const state=new PlayerInformationState();
  assert.equal(send(state,[table([a,b])])[0].update,'replace');
  const updated={...a,status:'current_mission'};
  const diff=send(state,[table([updated,b])])[0];
  assert.equal(diff.update,'delta');
  assert.deepEqual(diff.result.capability_changes,{upsert:[updated],remove:[]});
  assert.deepEqual(state.recoveryMessage().records[0].result.units,[updated,b]);
  assert.deepEqual(send(state,[table([b])])[0].result.capability_changes.remove,['type:1']);
  assert.equal(send(state,[table([b,b])])[0].update,'replace');
  assert.equal(send(state,[table([b])],{extra:{run_ref:'new'}})[0].update,'replace');
});

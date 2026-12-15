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
  await send([replace({status:'available',world_pixels:{width_px:4096,height_px:4096},player_colors:legend},
    'minimap_geometry'),replace(settleView)]);
  const received=thread=>calls.filter(call=>call.thread===thread).flatMap(c=>c.messages).flatMap(m=>m.records??[]);
  const digest=received('tactics').find(r=>r.source==='tactics_macro_digest').result;
  assert.equal(digest.visible_unit_effects.units[0].entity_token,token);
  assert.deepEqual(digest.visible_unit_effects.units[0].visible_states,['locked_down','defensive_matrix']);
  assert.deepEqual(digest.enemy_observed.groups_by_player_slot.map(g=>g.player_slot),[3,7]);
  assert.equal(digest.player_colors.slots[6].player_slot,7);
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

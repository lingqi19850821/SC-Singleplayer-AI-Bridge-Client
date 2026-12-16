import test from 'node:test';
import assert from 'node:assert/strict';
import {ROLES,rolePrompt,roleTools} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';
import {ThreeRoleClient,RoleInput} from '../coordinator.mjs';
import {PlayerInformationState,compactInformationForModel} from '../player_information_state.mjs';

const flatten=text=>text.replace(/`/g,'').replace(/\s+/g,' ');
const manual=(mode,query)=>{
  const response=readPlayerReference({mode,query});
  assert.equal(response.status,'ok');
  return flatten(response.excerpts.map(row=>row.text).join(' '));
};

test('thread creation carries compaction and learning rules without granting another role control',async()=>{
  let current;
  const client=new ThreeRoleClient({rpc:{async request(method,params){
    assert.equal(method,'thread/start');
    current=params;
    return {thread:{id:params.model},model:params.model,reasoningEffort:'medium',instructionSources:[]};
  }}});
  for(const role of ROLES){
    await client.startRoleThread(role,{model:role,effort:'medium'});
    const text=flatten(current.baseInstructions);
    assert.equal(current.baseInstructions,rolePrompt(role));
    assert.deepEqual(current.dynamicTools,roleTools(role));
    assert.match(text,/without advance warning.*host_role_status/);
    assert.match(text,/Interaction compaction does not pause play/);
    assert.match(text,/Tactics compaction does not pause play.*Operator makes independent decisions/);
    assert.match(text,/pauses for Operator compaction.*verifies resumption.*player's pause remains/);
    assert.match(text,/turn_checkpoint_recommended.*separate from context compaction/);
    assert.match(text,/single-selected.*stable for two continuous seconds/);
    assert.match(text,/without explaining what an ability does/);
    assert.doesNotMatch(text,/One worker extracts|aligned_to_parent|design concrete experiments|experiment target|queue routine production|victim_entity_token/i);
    const has=name=>current.dynamicTools.some(t=>t.name===name);
    assert.equal(has('scapi_action'),role==='operator');
    assert.equal(has('scapi_role_ready'),role!=='operator');
    assert.equal(has('scapi_context_ready'),role==='operator');
    assert.equal(has('scapi_accept_handover'),role==='operator');
  }
});

test('Operator gets unranked grid and snap estimates, Tactics sets goals, manual retains mining facts',()=>{
  const op=flatten(rolePrompt('operator')), tactics=flatten(rolePrompt('tactics'));
  assert.match(op,/Addons use the same grid.*both footprints.*engine_click_offset/);
  assert.match(op,/friendly fire.*48px.*80px.*72px.*200px.*not mandatory exclusion zones/);
  assert.match(op,/action_chain_blind_screen_attack_after_camera/);
  assert.match(op,/no shuttle coordinates/);
  assert.match(tactics,/leave pixel-level execution to Operator/);
  assert.match(tactics,/omits live travel coordinates/);
  assert.doesNotMatch(tactics,/Direct .?Operator.? to select|have Operator test|engine_click_point/);
  const fields=manual('topic','automatically-supplied-fields');
  assert.match(fields,/One worker extracts from a mineral patch at a time/);
  assert.match(fields,/gathering_site/);
  assert.match(fields,/victim_type_name.*victim_type_token/);
  const target=manual('op','target_at');
  assert.match(target,/Addons.*feedback.placement_grid.*engine_click_offset/);
  assert.doesNotMatch(target,/aligned_to_parent|lift, flight|no_green_preview_yet/);
  assert.match(manual('topic','automatic-information'),/scapi_context_ready/);
  for(const source of [op,tactics,fields]){
    assert.match(source,/time out of sight/);
    assert.match(source,/Building identities can persist/i);
    assert.doesNotMatch(source,/victim_entity_token|(?:10|ten)[ -]?(?:seconds?|s)\b|10000\s*ms/i);
  }
});

test('Operator alone sees individual offscreen enemy contact identity, with no inferred death',async()=>{
  const contact={kind:'offscreen_enemy_contact',sequence:2,contact:5,observed_tick_ms:5010,
    entity_token:'entity:abcdef0123456789',minimap_pixel:{x:52,y:408}};
  const stale={kind:'contact_no_longer_current',contact:5,sequence:3,observed_tick_ms:5500};
  const inputs={operator:[],tactics:[],interaction:[]};
  const client=new ThreeRoleClient({rpc:{async request(method,{threadId,input}){
    inputs[threadId].push(...JSON.parse(input[0].text));
    return {turn:{id:'turn-'+threadId}};
  }}});
  client.runRef='fixture';
  for(const role of ['tactics','interaction']){
    client.roles[role]=new RoleInput(client,role,role);
    client.bindings.set(role,role);
  }
  const state=new PlayerInformationState();
  await client.fanout(JSON.stringify([{type:'information',run_ref:'fixture',records:[
    {source:'events',update:'append',result:{events:[contact,stale]}}]}]),async raw=>{
      const batch=state.prepare(raw);
      inputs.operator.push(...JSON.parse(compactInformationForModel(batch.text,state)));
      batch.commit();
      return {status:'accepted'};
    });
  await Promise.all([client.roles.tactics.tail,client.roles.interaction.tail]);
  assert.deepEqual(inputs.operator[0].records[0].result.events,[contact,stale]);
  for(const role of ['tactics','interaction']){
    assert.ok(!JSON.stringify(inputs[role]).includes(contact.entity_token));
  }
  assert.equal(client.tacticsDigest.visibleLosses,null);
});

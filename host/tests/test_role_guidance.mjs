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

function checkNotebookGuidance(input) {
  const text=flatten(input);
  assert.match(text,/read notes explicitly/i);
  assert.match(text,/search, get or list/i);
  assert.match(text,/seeing a unit or building never triggers a notebook lookup/i);
  assert.match(text,/write returns its result without sending the note again/i);
  assert.doesNotMatch(text,/automatic (experience )?delivery pushes|just-(?:written|authored) entry|exact legitimately observed unit\/building name matches/i);
}

test('the player manual separates requested notes from automatic game information and Tips',()=>{
  const notes=manual('topic','authored-experience');
  checkNotebookGuidance(notes);
  assert.match(notes,/isolated_scope/);
  assert.match(notes,/history:true/);
  const automatic=manual('topic','automatic-information');
  assert.doesNotMatch(automatic,/Sources: [^.]*\bexperience\b|experience entries deduplicate/i);
  assert.match(automatic,/knowledge_updates/);
  assert.match(automatic,/type:"tips"/);
  assert.match(automatic,/first learning/i);
  assert.doesNotMatch(notes,/Tips unlock from.*enabled controls/);
});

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
    checkNotebookGuidance(current.baseInstructions);
    const notebook=current.dynamicTools.find(tool=>tool.name==='scapi_experience');
    checkNotebookGuidance(notebook.description);
    for(const op of ['search','get','list','record','revise','refute']){
      assert.ok(notebook.inputSchema.properties.operation.enum.includes(op));
    }
    assert.match(text,/without advance warning.*host_role_status/);
    assert.match(text,/Interaction compaction does not pause play/);
    assert.match(text,/Tactics compaction does not pause play.*Operator makes independent decisions/);
    assert.match(text,/pauses for Operator compaction.*verifies resumption.*player's pause remains/);
    assert.match(text,/Recovery records keep their original observation times/);
    assert.doesNotMatch(text,/turn_checkpoint_(recommended|continue)|end the current turn with empty or minimal text/i);
    assert.doesNotMatch(text,/keep (?:other|non-tool) output empty or minimal/i);
    assert.match(text,/Both use tools for communication\. Only Interaction addresses the player\./);
    assert.match(text,/real-time strategy \(RTS\)/);
    assert.match(text,/automatic game information and attack alerts stay on by default/i);
    assert.match(text,/scapi_delivery.*turn off any or all automatic reports/i);
    assert.doesNotMatch(text,/never disable .*threat wake-ups/i);
    assert.match(text,/single-selected.*stable for two continuous seconds/);
    assert.match(text,/without explaining what an ability does/);
    assert.doesNotMatch(text,/One worker extracts|aligned_to_parent|design concrete experiments|experiment target|queue routine production|victim_entity_token/i);
    const has=name=>current.dynamicTools.some(t=>t.name===name);
    assert.equal(has('scapi_delivery'),role!=='interaction');
    assert.equal(has('scapi_action'),role==='operator');
    assert.equal(has('scapi_role_ready'),role!=='operator');
    assert.equal(has('scapi_context_ready'),role==='operator');
    assert.equal(has('scapi_accept_handover'),role==='operator');
  }
});

test('Operator action schema, prompt and lookup separate optional waits from required finish reasons',()=>{
  const tool=roleTools('operator').find(t=>t.name==='scapi_action');
  const fields=tool.inputSchema.properties;
  assert.deepEqual(tool.inputSchema.required,['op']);
  assert.match(fields.purpose.description,/optional for wait_until.*required only for finish/i);
  for(const source of [fields.args.description,flatten(rolePrompt('operator')),manual('op','wait_until')]){
    assert.match(source,/wake_on_threat defaults to false.*true/i);
    assert.match(source,/event_kinds/i);
    assert.doesNotMatch(source,/threat_wake_required|false is always rejected/i);
  }
  for(const source of [flatten(rolePrompt('operator')),manual('op','wait_until')]){
    assert.match(source,/wait_until.*purpose is optional/i);
    assert.match(source,/named threats.*automatic reports and attack alerts continue on enabled feeds/i);
    assert.match(source,/events.*array/i);
  }
  assert.match(manual('op','finish'),/requires top-level purpose/i);
  assert.match(flatten(rolePrompt('operator')),/only when.*requires time/i);
});

test('Operator gets unranked grid and snap estimates, Tactics sets goals, manual retains mining facts',()=>{
  const op=flatten(rolePrompt('operator')), tactics=flatten(rolePrompt('tactics'));
  assert.match(op,/Addons use the same grid.*both footprints.*engine_click_offset/);
  assert.match(op,/friendly fire.*48px.*80px.*72px.*200px.*not mandatory exclusion zones/);
  assert.doesNotMatch(op,/action_chain_blind_screen_attack_after_camera/);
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

test('manual explains snap consequences without prescribing movement or camera order',()=>{
  const access=manual('topic','settings-and-legal-access');
  const actions=manual('topic','actions');
  const advice=/avoid placing|unless intentionally attacking|click (?:clear|empty) ground|prefer move_selected|safe patterns|put camera at the end|move the camera first/i;
  assert.doesNotMatch(access,advice);
  assert.match(access,/rescuable:true.*proximity.*attack_move.*direct attack/i);
  for(const text of [actions,manual('op','attack_move'),manual('op','patrol'),manual('op','action_chain')]){
    assert.doesNotMatch(text,advice);
    assert.match(text,/attack_move snaps to a unit or building.*direct attack.*regardless of side/i);
    assert.match(text,/48px.*80px.*72px.*200px/);
    assert.match(text,/move_selected.*move_minimap.*attack_move_minimap.*patrol_minimap.*never snap/);
    assert.doesNotMatch(text,/action_chain_blind_screen_attack_after_camera/);
  }
});

test('both playing roles distinguish live views, digest changes, lookups and recovery',()=>{
  for(const role of ['operator','tactics']){
    const text=flatten(rolePrompt(role));
    assert.match(text,/Operator gets.*observe_view.*full own_units.*exact positions.*offscreen.*selection.*action results/);
    assert.match(text,/Only Operator sees ground remains on the current screen.*Recovery omits them/i);
    assert.match(text,/Tactics gets immediate.*tactics_macro_digest.*sector.*exact positions for new or changed buildings.*no raw viewport/i);
    assert.match(text,/Tactics receives knowledge_updates with the next digest.*query earlier/i);
    assert.match(text,/both.*source[=:]"minimap".*Tactics.*minimap image only.*Operator.*viewport image/i);
    assert.match(text,/Operator recovers.*own building positions.*no full enemy building history/i);
    assert.match(text,/Tactics recovers.*all known buildings.*last sighting.*sector/i);
    assert.doesNotMatch(text,/enemy_fog_buildings|risky assault|after a major failure|hero death/i);
  }
  const text=flatten(rolePrompt('tactics'));
  assert.match(text,/building_changes.*upsert.*whole rows.*remove.*IDs.*no change.*keep.*digest replacement/i);
  assert.match(text,/building_memory.*replaces.*table/i);
  assert.match(text,/currently_observed.*last sighting/i);
  assert.match(text,/removal.*does not prove death/i);
});

test('depot observations use one clock, two delivery paths and no allocation advice',()=>{
  const op=flatten(rolePrompt('operator')), tactics=flatten(rolePrompt('tactics'));
  const fields=manual('topic','automatically-supplied-fields');
  for(const text of [op,tactics,fields]){
    assert.match(text,/gatherers.*view center.*floor\(N\s*\/\s*10\).*seconds/i);
    assert.match(text,/after 1s.*total_at_least.*last_exact/i);
    assert.match(text,/observed_tick_ms/i);
    assert.doesNotMatch(text,/\b(?:3|three) (?:workers|drones|probes|scvs) (?:per|on|for) (?:gas|each)/i);
  }
  assert.match(op,/offscreen.*last observed/i);
  assert.match(op,/Tactics.*digest.*building ID/i);
  assert.match(tactics,/building_changes.*gatherers.*latest.*per base/i);
  assert.match(tactics,/resource_changes.*upsert.*remove.*resource_memory/);
  assert.match(fields,/visibly_absent/);
  assert.doesNotMatch(rolePrompt('interaction'),/total_at_least|resource_changes|harvest_zones/);
});

test('ground remains are transient visual evidence for Operator alone',()=>{
  const text=flatten(rolePrompt('operator'));
  assert.match(text,/observe_view\.ground_remains.*kind,x,y.*map pixels/i);
  assert.match(text,/humanoid.*ghost_like.*egg.*hydralisk.*small_building_rubble.*large_building_rubble.*size only/);
  assert.match(text,/cannot be targeted.*do not block.*original type.*owner.*another death/i);
  assert.match(text,/discard.*out of view.*recovery.*does not replay/i);
  for(const role of ['tactics','interaction']){
    assert.doesNotMatch(rolePrompt(role),/ground_remains|building_rubble/);
  }
});

test('gameplay protocols keep fresh authority and do not prescribe play',()=>{
  for(const role of ['operator','tactics']){
    const text=flatten(rolePrompt(role));
    assert.match(text,/actions_allowed=true/);
    assert.match(text,/after (?:a )?load.*run_ref.*action_seq.*fresh/i);
    assert.match(text,/scapi_session_ready.*stage.*run_ref.*generation.*challenge_id.*ready:true/);
    assert.match(text,/never replay.*unknown outcome/i);
    assert.doesNotMatch(text,/reasoning effort|turn_checkpoint_|place buildings a little farther away/i);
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

test('Recall guidance describes the visible effect and the role observation fields only',()=>{
  const operator=flatten(rolePrompt('operator'));
  const tactics=flatten(rolePrompt('tactics'));
  const fields=manual('topic','automatically-supplied-fields');
  function section(text,from,to){
    const start=text.indexOf(from),end=text.indexOf(to,start+from.length);
    assert.ok(start>=0&&end>start,from);
    return text.slice(start,end);
  }
  const op=section(operator,'A recall in observe_view.visible_effects','observe_view.ground_remains');
  const tac=section(tactics,'visible_recall.count','viewport_interceptors.groups');
  const info=section(fields,'observe_view.visible_effects lists','projectile:');
  const status=section(fields,'visible_recall gives','building_appearance can');
  assert.match(op,/visible_bounds_px/);
  assert.match(info,/recall/i);
  assert.match(tac,/recent_spell_sightings/);
  assert.match(status,/observed_tick_ms/);
  for(const entry of [op,tac,info,status]){
    assert.doesNotMatch(entry,/\b(?:caster|allegiance|side|source|direction|destination|transported|teleport|cast|arrival|departure)\b|either end/i);
  }
});

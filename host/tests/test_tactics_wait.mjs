import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {ThreeRoleClient,RoleInput} from '../coordinator.mjs';
import {rolePrompt,roleTools} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

const replace=(source,result)=>({source,update:'replace',result});
const resources=(minerals,gas=0)=>replace('resources',{status:'observed',minerals,gas});
const events=(...rows)=>({source:'events',update:'append',result:{events:rows}});
const loss=(sequence,category='unit',relation='own')=>({kind:'visible_death',sequence,category,relation,
  name:'never expose the victim',entity_token:'private-loss'});
const hit=sequence=>({kind:'own_under_attack',sequence,offscreen:true,location_alert:true,
  minimap_pixel:{x:9,y:7},camera_target:{x:120,y:96}});

async function setup(t,initial=[resources(100)]){
  const inputs=[],logs=[],operator=[],replies=new Map(),requests=[];
  let now=0,serial=0;
  const client=new ThreeRoleClient({rpc:{
    async request(method,params){
      requests.push(method);
      if(method==='turn/interrupt')return {};
      assert.ok(['turn/steer','turn/start'].includes(method));
      inputs.push({role:params.threadId,batch:JSON.parse(params.input[0].text)});
      return method==='turn/steer'?{turnId:params.expectedTurnId}:{turn:{id:'turn'}};
    },
    respond(id,result){assert.ok(!replies.has(id));replies.set(id,JSON.parse(result.contentItems[0].text));},
  },store:{async append(type,data){logs.push({...data,type});},async close(){}}});
  client.runRef='r';client.tacticsDigest.now=()=>now;
  client.session={episodeId:'ep',generation:'g',phase:'playing',actionsAllowed:true,runRef:'r'};
  for(const role of ['operator','tactics','interaction']){
    client.bindings.set(role,role);
    client.roles[role]=new RoleInput(client,role,role,{compactModelInput:true});
  }
  const role=client.roles.tactics;
  role.activeTurn='turn';
  client.operator={deliver:async text=>{operator.push(text);},transport:{request(){assert.fail('game transport used');}}};
  t.after(()=>{role.retire();client.clearRouteTimers('test');});
  const settle=async()=>{await role.tail;await tick();await role.tail;await tick();};
  const send=async (at,records,meta={})=>{
    now=at;
    return client.fanout(JSON.stringify([{type:'information',run_ref:'r',records,...meta}]),
      async value=>{operator.push(value);return 'operator-accepted';});
  };
  const deliver=async(...args)=>{assert.equal(await send(...args),'operator-accepted');await settle();};
  const batches=()=>inputs.filter(row=>row.role==='tactics').map(row=>row.batch);
  const input=()=>batches().at(-1)?.at(-1).tactics_input;
  const wait=(extra={},who='tactics',turnId='turn',callId)=>{
    const id=++serial;
    client.receive({id,method:'item/tool/call',params:{threadId:who,turnId,callId:callId??String(id),
      tool:'scapi_wait_for_update',arguments:{after_input:input(),...extra}}});
    return id;
  };
  const result=async id=>{await settle();assert.ok(replies.has(id),'expected a wait receipt');return replies.get(id);};
  await deliver(0,initial);
  return {client,role,logs,operator,replies,send,deliver,settle,batches,input,wait,result,requests};
}

test('only Tactics can register a wait in a current playing turn',async t=>{
  const f=await setup(t);
  assert.ok(Number.isSafeInteger(f.input()));
  for(const who of ['operator','interaction']){
    assert.equal((await f.result(f.wait({},who))).reason,'role_tool_not_allowed');
  }
  for(const args of [{after_input:0},{after_input:8},{purpose:null},{purpose:''},{purpose:'\u2063\n'},{purpose:'\\n'},
    {timeout_ms:-1},{minerals_at_least:2.5},{own_count:{name:'Zerg Drone',at_least:1,sector:'other'}},
    {wake_on_threat:'false'},{event_kinds:42},{event_kinds:[null]},{ignore_losses:true},{hidden_enemy:{}}])
    assert.equal((await f.result(f.wait(args))).status,'rejected');
  assert.equal((await f.result(f.wait({},'tactics','old'))).status,'rejected');
  f.client.session.phase='handoff_ready';
  assert.equal((await f.result(f.wait())).reason,'tactics_wait_not_playing');
  assert.equal(f.logs.filter(l=>l.type==='tactics_wait_started').length,0);
});

test('normal updates are coalesced without blocking the Operator, named resource conditions are OR',async t=>{
  const f=await setup(t);
  const id=f.wait({purpose:'等援军',minerals_at_least:400,gas_at_least:200});
  assert.equal((await f.result(f.wait())).reason,'tactics_wait_in_progress');
  await f.deliver(15000,[resources(250),replace('knowledge_updates',{entries:[{token:'a',revision:1}]})]);
  await f.deliver(30000,[resources(300)]);
  assert.equal(f.batches().length,1);
  assert.equal(f.operator.length,3);
  assert.equal(f.replies.has(id),false);
  await f.deliver(45000,[resources(350,200)]);
  assert.equal((await f.result(id)).triggered_by,'gas_at_least');
  assert.equal(f.batches().length,2);
  assert.match(JSON.stringify(f.batches().at(-1)),/knowledge_updates/);
  assert.equal(f.logs.find(l=>l.type==='tactics_wait_started').purpose,'等援军');
  assert.equal((await f.result(f.wait({minerals_at_least:350}))).triggered_by,'minerals_at_least');
  assert.equal(f.client.actionSeq,0);
});

test('own unit and building losses wake only by new digest counts, never by raw or repeated deaths',async t=>{
  const f=await setup(t,[resources(100),events(loss(1))]);
  const id=f.wait({minerals_at_least:900,event_kinds:['own_unit_lost']});
  assert.equal(Object.hasOwn(f.logs.find(row=>row.type==='tactics_wait_started'),'purpose'),false);
  await f.deliver(1800,[events(loss(2))]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(3000,[resources(150)]);
  assert.equal((await f.result(id)).triggered_by,'own_unit_lost');
  const again=f.wait({event_kinds:['own_building_lost']});
  await f.deliver(6000,[events(loss(2),loss(3,'unit','enemy'))]);
  await f.deliver(15000,[resources(155)]);
  await f.deliver(16000,[events(loss(4))],{replayed:true});
  await f.deliver(17000,[events(loss(5))],{historical:true});
  assert.equal(f.replies.has(again),false);
  await f.deliver(18000,[events(loss(6,'building'))]);
  assert.equal((await f.result(again)).triggered_by,'own_building_lost');
  const ongoing=f.wait({event_kinds:['own_unit_lost']});
  await f.deliver(21000,[events(loss(7),loss(8))]);
  assert.equal((await f.result(ongoing)).triggered_by,'own_unit_lost');
  assert.equal(f.role.information.states.get('tactics_macro_digest').visible_losses_this_run.own.units,4);
  assert.doesNotMatch(JSON.stringify(f.batches()),/visible_death|private-loss|never expose the victim/);
  assert.match(f.operator.at(-1),/visible_death/);
});

test('either neighbor wakes Tactics even when another condition is pending',async t=>{
  for(const from of ['interaction','operator']){
    const f=await setup(t),id=f.wait({timeout_ms:90000,minerals_at_least:999});
    assert.equal((await f.client.route(from,{to:'tactics',kind:'information',text:'change of plan'})).status,'queued');
    const out=await f.result(id);
    assert.equal(out.triggered_by,'role_message');
    assert.equal(f.batches().at(-1)[0].from,from);
    assert.equal(f.logs.filter(x=>x.type==='route_accepted').length,1);
  }
});

test('opt-in offscreen hit, objectives and named events wake; replay cannot',async t=>{
  const f=await setup(t);
  const first=f.wait({wake_on_threat:true});
  await f.deliver(100,[events(hit(1))]);
  assert.equal((await f.result(first)).triggered_by,'own_under_attack');
  const id=f.wait({event_kinds:['own_under_attack','objectives']});
  await f.deliver(200,[events(hit(1))]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(300,[replace('objectives',{text:'New objective'})]);
  assert.equal((await f.result(id)).triggered_by,'objectives');
  let seq=10;
  for(const kind of ['nuclear_launch_warning','nuclear_marker_seen','minimap_ping','text',
    'offscreen_non_enemy_contact','upgrade_completed','research_completed']){
    const ticket=f.wait({event_kinds:[kind]});
    await f.deliver(400,[events({kind,sequence:seq++})]);
    assert.equal((await f.result(ticket)).triggered_by,kind);
  }
  const pending=f.wait();
  await f.role.deliver([{type:'player_notice',text:'Check the current objective'}]);
  assert.equal(f.replies.has(pending),false);
  await f.client.route('operator',{to:'tactics',text:'status'});
  assert.equal((await f.result(pending)).triggered_by,'role_message');
});

test('digest threat, own counts, in-sector conditions and enemy cumulative losses use macro fields',async t=>{
  for(const kind of ['own_under_attack','enemy_in_view','offscreen_enemy_contact']){
    const f=await setup(t),id=f.wait({wake_on_threat:true});
    await f.deliver(3000,[events({kind,sequence:1})]);
    assert.equal((await f.result(id)).triggered_by,kind);
  }
  const f=await setup(t);
  const id=f.wait({own_count:{name:'Zerg Drone',at_least:2,sector:'NW'}});
  await f.deliver(15000,[replace('observe_view',{status:'observed',terrain:{world_pixels:{width:3000,height:3000}},units:{}}),
    replace('own_units',{status:'observed',units:[1,2].map(x=>({name:'Zerg Drone',position:{x,y:10}}))})]);
  assert.equal((await f.result(id)).triggered_by,'own_count');
  const next=f.wait({enemy_buildings_lost_at_least:1});
  await f.deliver(18000,[events(loss(1,'building','enemy'))]);
  assert.equal((await f.result(next)).triggered_by,'enemy_buildings_lost_at_least');
});

test('only a named completion since arming wakes at digest cadence, no raw building event leaks',async t=>{
  const f=await setup(t);
  const complete=(sequence,building_name)=>events({kind:'building_completed',sequence,building_name,camera_target:{x:11,y:42}});
  await f.deliver(100,[complete(1,'Hatchery')]);
  const id=f.wait({building_completed:'Hatchery'});
  await f.deliver(200,[complete(1,'Hatchery'),complete(2,'Spire')]);
  await f.deliver(500,[complete(3,'Hatchery')],{replayed:true});
  await f.deliver(15000,[resources(101)]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(15100,[complete(3,'Hatchery')]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(30000,[resources(101)]);
  assert.equal((await f.result(id)).triggered_by,'building_completed');
  assert.doesNotMatch(JSON.stringify(f.batches()),/camera_target|building_completed/);
});

test('a building table change wakes without claiming a kill or losing changes held while waiting',async t=>{
  const base=x=>replace('own_units',{status:'observed',units:[
    {entity_token:'entity:1234567890abcdef',building:true,name:'Terran Barracks',position:{x,y:55}}]});
  const f=await setup(t,[resources(120),base(75)]);
  const digest=()=>f.role.information.states.get('tactics_macro_digest');
  const building=digest().building_changes?.upsert[0]??digest().building_memory[0];
  const id=f.wait({building_changed:building.id});
  await f.deliver(15000,[resources(121)]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(30000,[base(135)]);
  assert.equal((await f.result(id)).triggered_by,'building_changed');
  assert.equal(digest().building_changes.upsert[0].position.x,135);
});

test('already queued or unobserved input defeats a late wait including a repeated run label',async t=>{
  const f=await setup(t),old=f.input(),gate=Promise.withResolvers();
  f.role.tail=gate.promise;
  const incoming=f.role.deliver([{type:'role_message',from:'operator',text:'Stop the advance'}]);
  const id=f.wait();
  await tick();
  assert.equal(f.replies.get(id).reason,'tactics_input_changed');
  gate.resolve();await incoming;
  assert.equal((await f.result(f.wait({after_input:old}))).reason,'tactics_input_changed');
  f.client.session.episodeId='new episode';
  assert.equal((await f.result(f.wait())).reason,'tactics_input_changed');
  assert.equal(f.logs.some(r=>r.type==='tactics_wait_started'),false);
});

test('routine input races no longer defeat waits and unchosen battle events do not cancel them',async t=>{
  const f=await setup(t),older=f.input();
  await f.deliver(15000,[resources(105)]);
  assert.ok(f.input()>older);
  const id=f.wait({after_input:older,minerals_at_least:400});
  await f.deliver(18000,[events(hit(1),loss(2),{kind:'enemy_in_view',sequence:3})]);
  await f.deliver(21000,[events({kind:'nuclear_launch_warning',sequence:4})]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(33000,[resources(410)]);
  assert.equal((await f.result(id)).triggered_by,'minerals_at_least');
  assert.match(JSON.stringify(f.batches()),/own_under_attack/);
  assert.match(JSON.stringify(f.batches()),/visible_losses_this_run/);
});

test('waiting needs no input argument, but a real role message always breaks it',async t=>{
  const f=await setup(t);
  f.client.receive({id:600,method:'item/tool/call',params:{threadId:'tactics',turnId:'turn',
    tool:'scapi_wait_for_update',arguments:{}}});
  await f.deliver(3000,[events(hit(1))]);
  assert.equal(f.replies.has(600),false);
  await f.client.route('operator',{to:'tactics',text:'request guidance'});
  assert.equal((await f.result(600)).triggered_by,'role_message');
});

test('timeout flushes held state and duplicate tool calls cannot re-arm',async t=>{
  const f=await setup(t);
  const a=f.wait({timeout_ms:30},'tactics','turn','same');
  const b=f.wait({timeout_ms:30},'tactics','turn','same');
  await f.send(15000,[resources(180)]);
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal((await f.result(a)).status,'timeout');
  assert.deepEqual(await f.result(b),f.replies.get(a));
  assert.equal(f.logs.filter(r=>r.type==='tactics_wait_started').length,1);
  assert.equal(f.role.information.states.get('tactics_macro_digest').resources.minerals,180);
});

test('retirement, compaction and turn cancellation retire only the current wait',async t=>{
  for(const end of ['role_retired','compaction','turn_ended']){
    const f=await setup(t),id=f.wait({timeout_ms:10000});
    const turn=key=>f.client.receive({method:'turn/completed',params:{threadId:'tactics',
      turn:{id:key,status:'interrupted'}}});
    turn('stale');
    assert.equal(f.replies.has(id),false);
    if(end==='role_retired')f.role.retire();
    else if(end==='compaction')f.role.beginCompaction('compaction');
    else turn('turn');
    assert.equal((await f.result(id)).triggered_by,end);
    assert.equal(f.role.tacticsWait.active,null);
    assert.equal(f.logs.filter(r=>r.type==='tactics_wait_finished').length,1);
  }
});

test('actual supervisor boundaries revoke waits for pause, replacement, terminal and fault states',async t=>{
  const f=await setup(t);
  const c=f.client;
  c.session=null;c.computerUse={lifecycle:{}};c.createSessionSupervisor();
  c.session.runRef=c.runRef;
  for(const phase of ['player_control','ending_episode','defeat_wait','victory_wait','fault']){
    Object.assign(c.session,{phase:'playing',actionsAllowed:true});
    await f.role.deliver([{type:'player_notice',text:'Current goal'}]);
    const id=f.wait();
    assert.ok(f.role.tacticsWait.active);
    Object.assign(c.session,{phase,actionsAllowed:false});
    await c.session.stamp('fixture');
    assert.equal((await f.result(id)).status,'interrupted');
    assert.equal((await f.result(f.wait())).reason,'tactics_wait_not_playing');
    Object.assign(c.session,{phase:'playing',actionsAllowed:true});
    assert.equal((await f.result(f.wait())).reason,'tactics_input_changed');
  }
});

test('Stop resolves the pending tool without a game call or an unsolicited new turn',async t=>{
  const f=await setup(t),id=f.wait({timeout_ms:90000});
  await f.deliver(15000,[resources(101)]);
  const count=f.batches().length;
  f.client.session=null;f.client.operator=null;
  await f.client.stop();
  assert.equal((await f.result(id)).triggered_by,'stop');
  assert.equal(f.batches().length,count);
  assert.equal(f.role.tacticsWait.active,null);
});

test('retry coalescing still admits urgent messages and flushes exactly once after sampling ends',async t=>{
  const f=await setup(t),id=f.wait({minerals_at_least:200,event_kinds:['own_under_attack']});
  const retry=phase=>f.client.updateTacticsDigestRetry({role:'tactics',threadId:'tactics',turnId:'turn',requestId:'r1',phase});
  retry('retrying');
  await f.deliver(15000,[resources(200)]);
  assert.equal(f.replies.has(id),false);
  await f.deliver(15200,[events(hit(21))]);
  assert.equal((await f.result(id)).triggered_by,'own_under_attack');
  assert.equal(f.batches().length,2);
  retry('sampling_ended');await f.settle();
  assert.equal(f.batches().length,3);
  assert.equal(f.role.information.states.get('tactics_macro_digest').resources.minerals,200);
});

test('real thread/start and manual expose the wait contract only to its intended role',async()=>{
  let request;
  const client=new ThreeRoleClient({rpc:{async request(method,params){
    assert.equal(method,'thread/start');request=params;
    return {thread:{id:params.model},model:params.model,reasoningEffort:'medium',instructionSources:[]};
  }}});
  for(const role of ['operator','interaction','tactics']){
    await client.startRoleThread(role,{model:role,effort:'medium'});
    const tool=request.dynamicTools.find(tool=>tool.name==='scapi_wait_for_update');
    assert.equal(Boolean(tool),role==='tactics');
    assert.equal(request.dynamicTools.some(tool=>tool.name==='scapi_action'),role==='operator');
    assert.deepEqual(request.dynamicTools,roleTools(role));
    assert.equal(request.baseInstructions,rolePrompt(role));
    if(tool){
      assert.deepEqual(tool.inputSchema.required,[]);
      assert.match(tool.inputSchema.properties.purpose.description,/optional/i);
      assert.match(request.baseInstructions,/including\s+in combat/i);
      assert.doesNotMatch(request.baseInstructions,/during quiet gameplay|do not wait during combat/i);
      assert.match(request.baseInstructions,/scapi_wait_for_update/);
      assert.match(request.baseInstructions,/visible_losses_this_run/);
      assert.doesNotMatch(request.baseInstructions,/keep other output empty or minimal/);
    }
  }
  const manual=readPlayerReference({mode:'topic',query:'tactics-wait'});
  assert.equal(manual.status,'ok');
  const text=manual.excerpts.map(e=>e.text).join(' ');
  assert.match(text,/purpose. is optional/i);
  assert.match(text,/including in combat/i);
  assert.doesNotMatch(text,/do not wait through combat/i);
  for(const field of Object.keys(roleTools('tactics').find(tool=>tool.name==='scapi_wait_for_update').inputSchema.properties))
    assert.ok(manual.excerpts.some(e=>e.text.includes(field)),field);
});

test('a real Operator tool goes through its driver while Tactics waits; no game command from the wait',async t=>{
  const f=await setup(t);
  const c=f.client;
  const {driver,facade}=c.createOperatorBinding({thread:{id:'operator'},instructionSources:[]},{});
  c.operator=driver;c.operatorRpc=facade;c.gameConfigurationReady=true;
  const sent=[];
  driver.activeTurn='op-turn';
  driver.transportReady=Promise.resolve();
  driver.transport={async request(action){
    sent.push(action);return {id:'op-1',result:{status:'applied'}};
  }};
  const pending=f.wait();
  const args={op:'camera',args:{x:128,y:32}};
  c.receive({id:900,method:'item/tool/call',params:{threadId:'operator',turnId:'op-turn',
    tool:'scapi_action',arguments:args}});
  await driver.actionTail;
  assert.deepEqual(sent,[args]);
  assert.equal(f.replies.get(900).result.status,'applied');
  assert.equal(f.replies.has(pending),false);
  await c.route('operator',{to:'tactics',text:'New observation'});
  assert.equal((await f.result(pending)).triggered_by,'role_message');
  assert.equal(c.actionSeq,1);
});

test('delivery waits for a real steering receipt, interruption wins over late acknowledgement',async t=>{
  const f=await setup(t);
  const gate=Promise.withResolvers(),submitted=Promise.withResolvers();
  const saved=f.client.rpc.request;
  f.client.rpc.request=async(method,args)=>{
    submitted.resolve();await gate.promise;return saved(method,args);
  };
  const waiting=f.wait({event_kinds:['own_unit_lost']});
  await f.send(3000,[events(loss(1))]);
  await submitted.promise;
  assert.equal(f.replies.has(waiting),false);
  assert.equal(f.role.information.states.get('tactics_macro_digest').visible_losses_this_run,undefined);
  f.role.retire();
  gate.resolve();
  await f.settle();
  assert.equal(f.replies.get(waiting).triggered_by,'role_retired');
  assert.equal(f.role.information.states.get('tactics_macro_digest').visible_losses_this_run,undefined);
  assert.equal(f.logs.filter(l=>l.type==='tactics_wait_finished').length,1);
});

test('player goal changes and operator failure invalidate old waiting authority',async t=>{
  const f=await setup(t);
  const id=f.wait();
  f.client.session.fault=async()=>{};
  f.client.acceptPlayerDirective({goal_effect:'replace',task_text:'Return to the start',command_request_id:'goal',execution_id:'assigned-by-supervisor'});
  assert.equal((await f.result(id)).status,'interrupted');
  assert.equal(f.batches().at(-1)[0].type,'player_command_update');
  const second=f.wait();
  f.client.roleUnavailable('operator',new Error('fixture'));
  assert.equal((await f.result(second)).triggered_by,'operator_unavailable');
  assert.equal(f.role.tacticsWait.active,null);
});

test('holding a routine summary does not turn subsequent frames into new periodic summaries',async t=>{
  const f=await setup(t);
  const pending=f.wait({minerals_at_least:240});
  await f.deliver(15000,[resources(180)]);
  await f.deliver(15100,[resources(250)]);
  assert.equal(f.batches().length,1);
  await f.deliver(30000,[resources(265)]);
  assert.equal((await f.result(pending)).triggered_by,'minerals_at_least');
  assert.equal(f.batches().length,2);
});

test('a completion matching an otherwise unchanged periodic observation can wake on its own',async t=>{
  const f=await setup(t);
  const pending=f.wait({building_completed:'Supply Depot'});
  await f.deliver(220,[events({kind:'building_completed',sequence:4,building_name:'Supply Depot'})]);
  assert.equal(f.replies.has(pending),false);
  await f.deliver(15100,[resources(100)]);
  assert.equal((await f.result(pending)).triggered_by,'building_completed');
  assert.equal(f.batches().length,1);
});

test('a selective wait receives Stasis and Recall, with no unsolicited wake or raw tactical viewport',async t=>{
  const f=await setup(t);
  const id=f.wait({event_kinds:['own_building_lost','text']});
  const area={kind:'recall',visible_bounds_px:{left:12,top:20,right:30,bottom:40}};
  const shot=(tick,active)=>replace('observe_view',{status:'observed',observed_tick_ms:tick,
    units:{'entity:1':{relation:'own',name:'Zerg Hydralisk',visible_states:active?['stasis_field']:[]}},
    visible_effects:active?[area]:[]});
  await f.deliver(1100,[resources(170)]);
  await f.deliver(4100,[shot(48473984,true)]);
  const sample=f.batches().at(-1).flatMap(m=>m.records??[]).find(r=>r.source==='tactics_macro_digest');
  assert.deepEqual(sample.result.visible_recall,{observed_tick_ms:48473984,count:1});
  assert.deepEqual(sample.result.visible_unit_effects.units[0].visible_states,['stasis_field']);
  assert.doesNotMatch(JSON.stringify(f.batches()),/visible_bounds_px|observe_view/);
  assert.match(JSON.stringify(f.operator),/visible_bounds_px/);
  await f.deliver(8000,[shot(48483000,false)]);
  assert.equal(f.role.information.states.get('tactics_macro_digest').visible_recall,undefined);
  assert.equal(f.replies.has(id),false);
  await f.deliver(8100,[events({kind:'text',text:'Harvesting Complete.',sequence:1})]);
  assert.equal((await f.result(id)).triggered_by,'text');
});

test('a short spell that disappears during the event gap stays historical in the next waiting digest',async t=>{
  const f=await setup(t);
  const id=f.wait({minerals_at_least:500});
  await f.deliver(100,[replace('observe_view',{status:'observed',observed_tick_ms:42,units:{},
    visible_effects:[{kind:'recall',visible_bounds_px:{left:1,top:2,right:70,bottom:90}}]})]);
  await f.deliver(700,[replace('observe_view',{status:'observed',observed_tick_ms:50,units:{},visible_effects:[]})]);
  await f.deliver(4100,[resources(110)]);
  const last=f.role.information.states.get('tactics_macro_digest');
  assert.deepEqual(last.recent_spell_sightings,{recall:{observed_tick_ms:42,count:1}});
  assert.equal(last.visible_recall,undefined);
  assert.equal(f.replies.has(id),false);
  await f.deliver(17500,[resources(500)]);
  assert.equal((await f.result(id)).triggered_by,'minerals_at_least');
});

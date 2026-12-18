import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RoleInput,SerializedTransport,ThreeRoleClient} from '../coordinator.mjs';
import {SessionSupervisor} from '../session_supervisor.mjs';
import {rolePrompt,roleTools} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const roles=['interaction','tactics','operator'];

async function makeClient(t,options={}){
  const directory=await mkdtemp(join(tmpdir(),'scapi-experience-finalize-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const rows=[],events=[],responses=new Map();
  let callId=0;
  const client=new ThreeRoleClient({
    rpc:{respond(id,{contentItems}){responses.get(id)?.(JSON.parse(contentItems[0].text));}},
    store:{async append(type,data){rows.push({type,data});}},
    saveContextDir:join(directory,'contexts'),
    ...options,
  });
  client.on('event',event=>events.push(event));
  client.runtimeRoot=directory;client.rows=rows;client.events=events;
  client.experienceCall=(role,turnId,args)=>new Promise(resolve=>{
    const id=++callId;
    responses.set(id,resolve);
    client.receive({id,method:'item/tool/call',params:{threadId:role,turnId,
      tool:'scapi_experience',arguments:args}});
  });
  return client;
}

function connectedExperience(calls,result={}){
  return {
    async request(request){
      calls.push(request);
      return {result:{status:'ok',written:true,scope:request.args.scope,
        run_ref:request.args.run_ref,...result}};
    },
  };
}

function installTerminalRoles(client,{record=true,result=null}={}){
  const deliveries={interaction:[],tactics:[],operator:[]},writes=[];
  const states={};
  const deliver=role=>async (input,{guard}={})=>{
    if(guard&&!guard())return {status:'superseded'};
    const parsed=typeof input==='string'?JSON.parse(input):input;
    const messages=Array.isArray(parsed)?parsed:[parsed];
    deliveries[role].push(...structuredClone(messages));
    const active=role==='operator'?client.operator.activeTurn:states[role].activeTurn;
    const turnId=active??`${role}-turn-${deliveries[role].length}`;
    if(role==='operator')client.operator.activeTurn=turnId;
    else states[role].activeTurn=turnId;
    const review=messages.find(message=>message.type==='host_experience_finalize');
    if(review&&record)setImmediate(async()=>{
      const receipt=await client.experienceCall(role,turnId,{operation:'record',scope:'global',
        content:`${role} terminal review lesson`,review_id:review.review_id});
      writes.push({role,result:receipt});
    });
    return {status:'accepted',turnId};
  };
  for(const role of ['interaction','tactics','operator'])
    states[role]={threadId:role,phase:'active',activeTurn:null,lastCompleted:null,
      deliver:deliver(role)};
  client.roles=states;
  client.operator={transport:{async request({args}){
      return {result:result??{status:'recorded',entry_id:`entry-${args.role}`,written:true,scope:args.scope,run_ref:args.run_ref}};
    }},activeTurn:null,lastCompletedTurn:null,deliver:deliver('operator')};
  client.operatorRpc=new EventEmitter();
  client.operatorRpc.on('message',({method,params})=>{
    if(method==='turn/started')client.operator.activeTurn=params.turn.id;
    if(method==='turn/completed'){
      client.operator.lastCompletedTurn=params.turn.id;
      if(client.operator.activeTurn===params.turn.id)client.operator.activeTurn=null;
    }
  });
  client.bindings=new Map(Object.keys(states).map(role=>[role,role]));
  return {deliveries,states,writes};
}

function completeRole(client,role,turnId){
  client.receive({method:'turn/completed',params:{threadId:role,
    turn:{id:turnId,status:'completed'}}});
}

test('review guidance reaches every role through the live prompt, tool, manual and terminal message',async t=>{
  const client=await makeClient(t);
  const {deliveries}=installTerminalRoles(client,{record:false});
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  const manual=readPlayerReference({mode:'topic',query:'authored-experience'});
  assert.equal(manual.status,'ok');
  for(const role of roles){
    const msg=deliveries[role][0];
    assert.equal(msg.review_id,review.review_id);
    const tool=roleTools(role).find(tool=>tool.name==='scapi_experience');
    for(const text of [manual.excerpts[0].text,rolePrompt(role),tool.inputSchema.properties.review_id.description,msg.instruction]){
      for(const word of ['experience_review_id_required','operation','entry_id','content','scope','global'])
        assert.ok(text.includes(word),role+' lacks '+word);
    }
    assert.match(msg.instruction,/未写入.*原样.*另写/);
    completeRole(client,role,review.roles[role].expected_turn_id);
  }
  assert.equal((await review.done).all_completed,true);
});

test('late review instructions, another saved lesson and manual interruption retain three independent results',async t=>{
  const client=await makeClient(t);
  const {states}=installTerminalRoles(client,{record:false});
  states.tactics.activeTurn='in-flight';
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  const save=(role,content,includeID=true)=>client.experienceCall(role,review.roles[role].expected_turn_id,
    {operation:'record',scope:'global',content,...(includeID?{review_id:review.review_id}:{})});
  const done=role=>completeRole(client,role,review.roles[role].expected_turn_id);
  assert.equal((await save('interaction','story')).written,true);
  done('interaction');
  const refused=await save('tactics','original lesson',false);
  assert.equal(refused.reason,'experience_review_id_required');
  assert.equal(refused.automatic_retry,false);
  assert.equal(refused.written,false);
  assert.match(refused.instruction,/operation.*entry_id.*content.*review_id/);
  const errors=()=>client.events.filter(e=>e.source==='experience_finalize_error');
  assert.match(errors()[0].text,/战术组.*编号.*未保存.*操作组仍在复盘/);
  assert.doesNotMatch(errors()[0].text,/交流组仍在|进入下一关|安全关闭/);
  assert.equal((await save('tactics','另一条经验')).written,true);
  done('tactics');
  assert.equal(review.roles.tactics.reason,'review_id_missing');
  assert.equal(review.roles.operator.done,false);
  assert.equal(review.status,'running');
  assert.equal((await save('operator','first action')).written,true);
  assert.equal((await save('operator','second action')).written,true);
  client.session={episodeId:'episode',phase:'ending_episode'};
  client.receive({method:'turn/completed',params:{threadId:'operator',
    turn:{id:review.roles.operator.expected_turn_id,status:'interrupted'}}});
  const result=await review.done;
  assert.equal(result.all_completed,false);
  assert.deepEqual(roles.map(role=>[result.roles[role].status,result.roles[role].written]),
    [['completed',1],['failed',1],['interrupted',2]]);
  assert.equal(result.roles.tactics.failed_writes,0);
  assert.equal(client.rows.filter(row=>row.type==='experience_finalize_write_receipt').length,4);
  assert.match(errors().at(-1).text,/操作组复盘中断/);
  assert.doesNotMatch(errors().at(-1).text,/仍在复盘/);
  const end=client.events.find(e=>e.source==='experience_finalize_completed');
  assert.match(end.text,/仅部分完成.*确认保存 4 项/);
  assert.match(end.text,/交流组已完成复盘.*1 项/);
  assert.match(end.text,/战术组复盘失败.*1 项.*编号.*未保存/);
  assert.match(end.text,/操作组复盘中断.*2 项/);
  assert.doesNotMatch(end.text,/另一条经验|original lesson|进入下一关|安全关闭|仍在复盘/);
  assert.ok(end.review_parts.length);
  assert.equal(client.rows.find(row=>row.type==='experience_finalize_player_notified').data.player_message,end.text);
});

test('an exact write correction clears the rejected request for each group without automatic replay',async t=>{
  for(const role of roles){
    const client=await makeClient(t);
    installTerminalRoles(client,{record:false});
    client.runRef='current:1';
    const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
    await tick();
    const args={operation:'revise',scope:'global',entry_id:'entry-a',content:'original\n正文'};
    const submit=data=>client.experienceCall(role,review.roles[role].expected_turn_id,data);
    assert.equal((await submit(args)).written,false);
    assert.equal((await submit(args)).written,false);
    assert.equal(client.events.filter(e=>e.source==='experience_finalize_error').length,1);
    const warning=client.events.find(e=>e.source==='experience_finalize_error');
    const others={interaction:'战术组和操作组',operator:'交流组和战术组',tactics:'交流组和操作组'};
    assert.ok(warning.text.includes(others[role]+'仍在复盘'));
    assert.ok(!JSON.stringify(warning).includes('entry-a'));
    assert.equal(client.rows.some(row=>row.type==='experience_finalize_write_receipt'),false);
    for(const different of [{operation:'refute'},{entry_id:'entry-b'},{content:'reworded'}]){
      assert.equal((await submit({...args,...different,review_id:review.review_id})).written,true);
      assert.equal(review.roles[role].unboundWrites.size,1);
    }
    assert.equal((await submit({...args,review_id:review.review_id})).written,true);
    for(const group of roles)completeRole(client,group,review.roles[group].expected_turn_id);
    assert.equal((await review.done).all_completed,true);
    assert.match(review.second_message,/确认保存 4 项/);
    assert.doesNotMatch(review.second_message,/未保存|复盘失败/);
  }
});

test('an unconfirmed resubmission stays unresolved with no replay, no success and no permission to close',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false,result:{status:'outcome_unknown',outcome_unknown:true}});
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  const submit=args=>client.experienceCall('operator','operator-turn-1',args);
  const read=await submit({operation:'search',scope:'global',query:'control'});
  assert.equal(read.reason,'experience_review_id_required');
  assert.match(read.instruction,/review_id.*global/);
  assert.equal(client.events.some(e=>e.source==='experience_finalize_error'),false);
  const args={operation:'record',scope:'global',content:'original'};
  assert.equal((await submit(args)).written,false);
  const receipt=await submit({...args,review_id:review.review_id});
  assert.equal(receipt.outcome_unknown,true);
  for(const group of roles)completeRole(client,group,review.roles[group].expected_turn_id);
  const result=await review.done;
  assert.equal(result.all_completed,false);
  assert.equal(result.roles.operator.unknown_writes,1);
  assert.equal(result.roles.operator.written,0);
  assert.equal(client.rows.filter(row=>row.type==='experience_finalize_write_receipt').length,1);
  assert.match(review.second_message,/1 项写入结果未确认.*操作组复盘失败.*尚无补交成功回执/);
  assert.doesNotMatch(review.second_message,/进入下一关|安全关闭/);
});

test('exported RoleInput still starts and steers for a legacy owner with only rpc.request',async()=>{
  const calls=[];
  const owner={async record(){},roleUnavailable(_role,error){throw error;},rpc:{
    async request(method,params){
      assert.equal(this,owner.rpc);
      calls.push([method,params.expectedTurnId??null]);
      return method==='turn/start'?{turn:{id:'legacy-turn'}}:{turnId:params.expectedTurnId};
    },
  }};
  const input=new RoleInput(owner,'tactics','legacy-thread',{compactModelInput:true});
  await input.deliver([{type:'fixture'}]);
  await input.deliver([{type:'fixture'}]);
  assert.deepEqual(calls,[['turn/start',null],['turn/steer','legacy-turn']]);
});

test('completed terminal turn marks are reclaimed without admitting late untagged writes',async t=>{
  const client=await makeClient(t);
  const {states}=installTerminalRoles(client,{record:false});
  const writes=[];
  client.operator.transport=connectedExperience(writes);
  client.session={episodeId:null};
  client.runRef='current:1';
  let firstTurn;
  for(let index=0;index<24;index++){
    client.session.episodeId=`episode-${index}`;
    states.tactics.activeTurn=`tactics-review-${index}`;
    const review=client.startExperienceFinalize({outcome:'defeat'});
    await tick();
    firstTurn??=review.roles.tactics.expected_turn_id;
    for(const role of roles)completeRole(client,role,review.roles[role].expected_turn_id);
    await review.done;
  }
  assert.equal(client.experienceReviewTurns.get('tactics').size,0,'retained tactics thread needs no completed turn marks');
  const args={scope:'global',operation:'record',content:'ordinary note'};
  assert.equal((await client.experienceCall('tactics',firstTurn,args)).reason,'stale_experience_turn');
  assert.equal(writes.length,0);
  client.receive({method:'turn/started',params:{threadId:'tactics',turn:{id:'ordinary-turn'}}});
  for(let index=0;index<12;index++)client.markExperienceReviewTurn('tactics',`unconfirmed-${index}`,`ended-${index}`);
  assert.ok(client.experienceReviewTurns.get('tactics').size<=4,'marks stay bounded even with missing completions');
  assert.equal((await client.experienceCall('tactics','unconfirmed-0',args)).reason,'stale_experience_turn');
  assert.equal((await client.experienceCall('tactics','ordinary-turn',args)).status,'ok');
  assert.equal(writes.length,1);
});

test('replacement worker waits for the offline writer while an old online receipt remains unresolved',async t=>{
  const client=await makeClient(t);
  const online=Promise.withResolvers();
  const offline=Promise.withResolvers();
  client.terminalExperienceWrites.add(online.promise);
  client.offlineExperienceTail=offline.promise;
  let connected=false;
  client.operator={async connect(){connected=true;client.runRef='current:1';}};
  const attachment=client.attachPreparedGame();
  try{
    await tick();
    assert.equal(connected,false,'existing offline ownership gate must hold startup');
    offline.resolve();
    await tick();
    assert.equal(connected,true,'the retired worker receipt must not hold replacement startup');
  }finally{
    offline.resolve();online.resolve();
    await attachment;
  }
});

test('connected experience binds an omitted run_ref and rejects an explicit stale run',async t=>{
  const client=await makeClient(t);
  const calls=[];
  client.runRef='run:current';
  client.operator={transport:connectedExperience(calls)};

  const omitted={operation:'record',scope:'global',content:'fixture lesson'};
  const accepted=await client.experience('tactics',omitted);
  assert.equal(accepted.status,'ok',JSON.stringify(accepted));
  assert.equal(calls.length,1);
  assert.equal(calls[0].args.run_ref,'run:current');
  assert.equal(calls[0].args.role,'tactics');
  assert.equal(omitted.run_ref,undefined,'caller arguments must not be mutated');

  assert.equal((await client.experience('tactics',{operation:'revise',scope:'global',
    entry_id:'entry-1',content:'revised',run_ref:null})).status,'ok');
  assert.equal(calls[1].args.run_ref,'run:current');

  assert.equal((await client.experience('tactics',{operation:'delete',scope:'global',
    entry_id:'entry-1',run_ref:'   '})).status,'ok');
  assert.equal(calls[2].args.run_ref,'run:current');

  const before=calls.length;
  const stale=await client.experience('tactics',{operation:'record',scope:'global',
    content:'stale',run_ref:'run:old'});
  assert.equal(stale.status,'rejected');
  assert.equal(stale.reason,'stale_experience_run');
  assert.equal(calls.length,before,'a stale run must never reach the worker');

  assert.equal((await client.experience('tactics',{operation:'record',scope:'global',
    content:'current',run_ref:'run:current'})).status,'ok');
  assert.equal(calls.at(-1).args.run_ref,'run:current');

  assert.equal((await client.experience('interaction',{operation:'list',
    scope:'global'})).status,'ok');
  assert.equal(calls.at(-1).args.run_ref,undefined);
});

test('completed-run grace allows offline global CRUD but never crosses into a new run',async t=>{
  const client=await makeClient(t);
  const seen=[];
  client.offlineExperienceRunner=async payload=>{
    seen.push(payload);
    return {status:'ok',written:true,scope:payload.args.scope};
  };
  client.session={episodeId:'episode-completed'};
  client.operator={transport:null};
  client.runRef='run:completed';
  client.handleWorkerExit();
  assert.equal(client.lastCompletedRunRef,'run:completed');
  assert.equal(client.terminalRunRef,'run:completed');

  const stored=await client.experience('tactics',{operation:'record',scope:'global',
    content:'after battle',run_ref:'run:completed'});
  assert.equal(stored.status,'ok',JSON.stringify(stored));
  assert.equal(seen.length,1);
  assert.equal(seen[0].args.scope,'global');
  assert.equal(seen[0].runRef,'terminal:episode-completed:run:completed');
  assert.equal(seen[0].args.run_ref,seen[0].runRef);

  assert.equal((await client.experience('tactics',{operation:'revise',scope:'global',
    entry_id:'entry-1',content:'revised'})).status,'ok');
  assert.equal(seen.at(-1).runRef,'pregame:episode-completed');
  assert.equal((await client.experience('tactics',{operation:'delete',scope:'global',
    entry_id:'entry-1'})).status,'ok');

  const other=await client.experience('tactics',{operation:'record',scope:'global',
    content:'not this run',run_ref:'run:other'});
  assert.equal(other.status,'rejected');
  assert.equal(other.reason,'stale_experience_run');
  const padded=await client.experience('tactics',{operation:'record',scope:'global',
    content:'not exact',run_ref:'run:completed '});
  assert.equal(padded.status,'rejected');
  assert.equal(padded.reason,'stale_experience_run');

  const episode=await client.experience('tactics',{operation:'record',scope:'episode',
    content:'episode',run_ref:'run:completed'});
  assert.equal(episode.status,'rejected');
  assert.equal(episode.reason,'stale_experience_run');
  const promote=await client.experience('tactics',{operation:'promote',scope:'global',
    entry_id:'entry-1',run_ref:'run:completed'});
  assert.equal(promote.status,'rejected');
  assert.equal(promote.reason,'stale_experience_run');

  // Binding a newer run clears the completed-run allowance immediately.
  client.runRef='run:new';
  const stale=await client.experience('tactics',{operation:'record',scope:'global',
    content:'old run',run_ref:'run:completed'});
  assert.equal(stale.status,'rejected');
  assert.equal(stale.reason,'stale_experience_run');
  assert.equal(client.lastCompletedRunRef,null);
});

test('victory and defeat publish the warning at t=0 and the completion notice only after all reviews',async t=>{
  for(const outcome of ['victory','defeat']){
    const client=await makeClient(t);
    const {deliveries,states,writes}=installTerminalRoles(client);
    client.runRef='run:terminal';
    if(outcome==='victory')states.tactics.activeTurn='tactics-inflight';
    const finalize=client.startExperienceFinalize({outcome,run_ref:'run:terminal',
      episode_id:'episode-terminal'});
    assert.ok(finalize);
    assert.equal(finalize.phase,'experience_finalize');

    const firstNotices=client.events.filter(event=>event.event==='assistant'&&
      event.source==='experience_finalize_started');
    assert.equal(firstNotices.length,1);
    assert.equal(firstNotices[0].role,'interaction');
    assert.equal(firstNotices[0].phase,'final_answer');
    assert.equal(firstNotices[0].text.includes(
      outcome==='victory'?'已确认本局胜利':'已确认本局失败'),true);
    assert.match(firstNotices[0].text,/请暂勿关闭软件或游戏/u);
    assert.equal(finalize.first_message_sent,true);
    assert.equal(client.events.some(event=>event.event==='assistant'&&
      event.source==='experience_finalize_completed'),false);
    await tick();

    assert.equal(deliveries.interaction.length,1);
    const review=deliveries.interaction[0];
    assert.equal(review.type,'host_experience_finalize');
    assert.equal(review.outcome,outcome);
    assert.equal(review.run_ref,'run:terminal');
    assert.equal(review.actions_frozen,true);
    assert.equal(review.host_player_notice_sent,true);
    assert.equal(review.player_message,undefined);
    assert.equal(review.review_id,finalize.review_id);
    for(const role of ['tactics','operator']){
      assert.equal(deliveries[role].length,1);
      assert.equal(deliveries[role][0].type,'host_experience_finalize');
      assert.equal(deliveries[role][0].actions_frozen,true);
      assert.equal(deliveries[role][0].run_ref,'run:terminal');
      assert.match(deliveries[role][0].instruction,/scope:\s*"global"/u);
    }
    assert.equal(writes.length,3);
    assert.deepEqual(writes.map(write=>write.role).sort(),['interaction','operator','tactics']);
    for(const write of writes){
      assert.equal(write.result.status,'recorded',JSON.stringify(write.result));
      assert.equal(write.result.scope,'global');
      assert.equal(write.result.run_ref,'run:terminal');
    }
    assert.equal(finalize.roles.tactics.expected_turn_id,
      outcome==='victory'?'tactics-inflight':'tactics-turn-1');

    completeRole(client,'tactics',finalize.roles.tactics.expected_turn_id);
    completeRole(client,'operator','operator-turn-1');
    await tick();
    assert.equal(deliveries.interaction.length,1);
    assert.equal(client.events.some(event=>event.event==='assistant'&&
      event.source==='experience_finalize_completed'),false,
    'the safe-close notice must wait for all three review turns');
    assert.equal(client.rows.some(row=>row.type==='experience_finalize_player_notified'),false);

    completeRole(client,'interaction','interaction-turn-1');
    const completionNotices=client.events.filter(event=>event.event==='assistant'&&
      event.source==='experience_finalize_completed');
    assert.equal(completionNotices.length,1);
    assert.equal(completionNotices[0].role,'interaction');
    assert.equal(completionNotices[0].phase,'final_answer');
    assert.match(completionNotices[0].text,/确认保存 3 项经验变更.*现在可以安全关闭/u);
    assert.equal(finalize.second_message_sent,true);
    const result=await finalize.done;
    await tick();
    assert.equal(result.all_completed,true,JSON.stringify(result));
    assert.equal(result.timed_out,false);
    assert.equal(result.first_message_sent,true);
    assert.equal(result.second_message_sent,true);
    assert.equal(result.roles.tactics.status,'completed');
    assert.equal(result.roles.operator.status,'completed');
    assert.equal(result.roles.interaction.status,'completed');
    assert.equal(deliveries.interaction.length,1,
      'no extra Interaction model turn is spent restating the fixed notice');
    assert.equal(deliveries.interaction.some(message=>
      message.type==='host_experience_finalize_completed'),false);

    const notified=client.rows.filter(row=>row.type==='experience_finalize_player_notified');
    assert.equal(notified.length,1);
    assert.equal(notified[0].data.second_message_sent,true);
    assert.equal(notified[0].data.all_completed,true);
    assert.equal(notified[0].data.player_message,completionNotices[0].text);

    assert.ok(client.rows.some(row=>row.type==='experience_finalize_started'));
    assert.ok(client.rows.some(row=>row.type==='experience_finalize_completed'));

    const duplicate=client.startExperienceFinalize({outcome,run_ref:'run:terminal',episode_id:'episode-terminal'});
    assert.equal(duplicate?.key,finalize.key);
    assert.equal(deliveries.interaction.length,1);
    assert.equal(client.events.filter(event=>event.event==='assistant'&&
      event.source==='experience_finalize_started').length,1);
    assert.equal(client.events.filter(event=>event.event==='assistant'&&
      event.source==='experience_finalize_completed').length,1);
  }
});

test('a long healthy review keeps accepting writes, updates progress and never advances on its own',async t=>{
  const client=await makeClient(t);
  const {deliveries}=installTerminalRoles(client,{record:false});
  client.runRef='run:slow';
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode-slow'});
  await tick();
  completeRole(client,'interaction','interaction-turn-1');
  const progress=client.events.filter(e=>e.source==='experience_finalize_progress');
  assert.equal(progress.length,1);
  assert.match(progress[0].text,/交流组已完成.*战术组和操作组/);
  t.mock.timers.tick(86_400_000);
  assert.equal(review.status,'running');
  assert.equal(client.events.some(e=>e.source==='experience_finalize_completed'),false);
  for(const role of ['operator','tactics']){
    assert.equal(deliveries[role].length,1);
    assert.equal('timeout_ms' in deliveries[role][0],false);
    const response=await client.experienceCall(role,role+'-turn-1',
      {operation:'record',scope:'global',review_id:review.review_id,content:'slow lesson'});
    assert.equal(response.status,'recorded');
    completeRole(client,role,role+'-turn-1');
  }
  const result=await review.done;
  assert.equal(result.all_completed,true);
  assert.equal(result.timed_out,false);
  assert.equal(client.events.filter(e=>e.source==='experience_finalize_completed').length,1);
  assert.equal(client.rows.some(r=>r.type==='player_command_accepted'),false);
});

test('the real supervisor unlocks exactly once after the last receipt, never after an early continue',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});
  let endCount=0;
  const s=client.session=new SessionSupervisor({
    cu:{status:async()=>({state:'released',admission:false}),
      enable:async()=>({state:'ready',admission:true,generation:2})},
    game:{async endEpisode(){endCount++;return {worker_exit_verified:true,native_cleanup_verified:true,next_episode_prepared:true};}},
    deliver:async()=>({status:'accepted'}),notify(){},roles:()=>({}),
    onExperienceFinalize:signal=>client.startExperienceFinalize(signal),
  });
  s.runRef=client.runRef='current:1';s.phase='victory_wait';
  let commit;
  client.operator.transport={request:()=>new Promise(resolve=>{commit=resolve;})};
  const {review_id}=s.signalTerminalExperience('victory');
  await tick();
  completeRole(client,'interaction','interaction-turn-1');
  await assert.rejects(client.continueNextMission(),/victory_review_not_ready/);
  await s.playerMessage('继续');
  const write=client.experienceCall('tactics','tactics-turn-1',
    {operation:'record',scope:'global',content:'landed',review_id});
  await tick();
  completeRole(client,'tactics','tactics-turn-1');
  completeRole(client,'operator','operator-turn-1');
  assert.equal(s.status().next_mission_ready,false);
  assert.equal(endCount,0);
  commit({result:{status:'recorded',written:true,entry_id:'x'}});
  await write;await client.experienceFinalize.done;
  const notices=client.events.filter(e=>e.source==='experience_finalize_completed');
  assert.equal(notices.length,1);assert.match(notices[0].text,/进入下一关/);
  const ready=client.events.find(e=>e.event==='status'&&e.phase==='experience_finalize_completed');
  assert.equal(ready.session.next_mission_ready,true);
  assert.equal(ready.session.experience_finalize.review_id,review_id);
  assert.equal(endCount,0);
  assert.equal((await client.continueNextMission()).status,'accepted');
  assert.equal(endCount,1);assert.equal(s.phase,'navigating');
  assert.equal(s.status().next_mission_ready,false);
});

test('a failed review read is visible before the turn ends and is not a clean no-change result',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  client.experience=async()=>({status:'unavailable',reason:'read_failed'});
  await client.experienceCall('tactics','tactics-turn-1',
    {operation:'get',scope:'global',entry_id:'any',review_id:review.review_id});
  assert.match(client.events.find(e=>e.source==='experience_finalize_error').text,/读取失败/);
  for(const role of roles)completeRole(client,role,role+'-turn-1');
  assert.equal((await review.done).all_completed,false);
});

test('thread loss is reported before the remaining reviewers finish, even without turn/completed',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  client.receive({method:'thread/closed',params:{threadId:'interaction'}});
  assert.equal(review.roles.interaction.status,'unavailable');
  assert.match(client.events.find(e=>e.source==='experience_finalize_error').text,/交流组.*不可用/);
  assert.equal(review.status,'running');
  for(const role of ['operator','tactics'])completeRole(client,role,role+'-turn-1');
  assert.equal((await review.done).all_completed,false);
  assert.doesNotMatch(review.second_message,/可以进入下一关/);
});

test('a missing review ID on a last revision cannot look like a clean zero-write review',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  const rec=await client.experienceCall('tactics','tactics-turn-1',
    {operation:'revise',scope:'global',entry_id:'last-focus',content:'final outcome'});
  assert.equal(rec.reason,'experience_review_id_required');
  assert.match(client.events.find(e=>e.source==='experience_finalize_error').text,/战术组.*编号/);
  for(const role of roles)completeRole(client,role,role+'-turn-1');
  assert.equal((await review.done).all_completed,false);
});

test('a completed role turn distinguishes zero writes, rejected writes and an unconfirmed result',async t=>{
  for(const record of [null,{status:'rejected',reason:'scope'}, {status:'outcome_unknown'}]){
    const client=await makeClient(t);
    installTerminalRoles(client,{record:record!==null,result:record});
    client.runRef='current:1';
    const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
    await tick();
    for(const role of roles)completeRole(client,role,`${role}-turn-1`);
    const result=await review.done;
    const notice=client.events.find(event=>event.source==='experience_finalize_completed').text;
    assert.equal(result.all_completed,record===null);
    assert.equal(result.roles.tactics.written,0);
    if(record===null)assert.match(notice,/没有新增或修改经验.*现在可以安全关闭/u);
    else if(record.status==='rejected')assert.match(notice,/3 项写入失败.*现在可以安全关闭/u);
    else{
      assert.match(notice,/3 项写入结果未确认/u);
      assert.doesNotMatch(notice,/安全关闭/u);
    }
  }
});

test('a slow in-flight commit is awaited, while late and mismatched tool calls cannot reach storage',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});
  const requests=[];
  let settle;
  client.operator.transport={request({args}){
    requests.push(args);
    return new Promise(resolve=>{settle=resolve;});
  }};
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'defeat',episode_id:'episode'});
  await tick();
  const args={scope:'global',operation:'record',content:'the original lesson',review_id:review.review_id};
  assert.equal((await client.experienceCall('tactics','operator-turn-1',args)).reason,'stale_experience_review');
  assert.equal((await client.experienceCall('interaction','unrelated-turn',args)).reason,'stale_experience_review');
  const pending=client.experienceCall('operator','operator-turn-1',args);
  await tick();
  for(const role of roles)completeRole(client,role,`${role}-turn-1`);
  await delay(55);
  assert.equal(review.status,'running');
  assert.equal(client.events.some(event=>event.source==='experience_finalize_completed'),false);
  assert.equal(client.publicExperienceFinalize().pending_writes,1);
  assert.equal((await client.experienceCall('operator','operator-turn-1',args)).reason,'stale_experience_review');
  const {review_id,...untagged}=args;
  assert.equal((await client.experienceCall('operator','operator-turn-1',untagged)).reason,'stale_experience_turn');
  assert.equal(requests.length,1);
  settle({result:{status:'recorded',written:true,entry_id:'committed-id'}});
  assert.equal((await pending).status,'recorded');
  const result=await review.done;
  assert.equal(result.roles.operator.written,1);
  assert.equal(result.pending_writes,0);
  assert.match(client.events.find(event=>event.source==='experience_finalize_completed').text,
    /确认保存 1 项经验变更.*现在可以安全关闭/u);
  assert.equal(result.all_completed,true);
});

test('role input accepts a review tool before the real turn/start receipt and accepts a delayed turn receipt without expiry',async t=>{
  const client=await makeClient(t);
  const {states}=installTerminalRoles(client,{record:false});
  states.interaction=new RoleInput(client,'interaction','interaction');
  states.tactics=new RoleInput(client,'tactics','tactics');
  client.runRef='current:1';
  const submits=[];
  const settle=new Map();
  client.rpc.request=(method,params)=>{
    submits.push({method,params});
    return new Promise(resolve=>settle.set(params.threadId,resolve));
  };
  const review=client.startExperienceFinalize({outcome:'defeat',episode_id:'episode'});
  await tick();
  assert.deepEqual(submits.map(({method})=>method),['turn/start','turn/start']);
  client.receive({method:'turn/started',params:{threadId:'interaction',turn:{id:'early-turn'}}});
  const args={scope:'global',operation:'record',content:'early lesson',review_id:review.review_id};
  assert.equal((await client.experienceCall('interaction','early-turn',args)).status,'recorded');
  completeRole(client,'interaction','early-turn');
  settle.get('interaction')({turn:{id:'early-turn'}});
  completeRole(client,'operator','operator-turn-1');
  await delay(65);
  assert.equal(review.status,'running');
  settle.get('tactics')({turn:{id:'late-turn'}});
  await tick();
  const {review_id,...untagged}=args;
  assert.equal((await client.experienceCall('tactics','late-turn',untagged)).reason,'experience_review_id_required');
  assert.equal((await client.experienceCall('tactics','late-turn',args)).status,'recorded');
  completeRole(client,'tactics','late-turn');
  assert.equal((await review.done).all_completed,true);
  client.receive({method:'turn/started',params:{threadId:'tactics',turn:{id:'ordinary-turn'}}});
  assert.equal((await client.experienceCall('tactics','ordinary-turn',untagged)).status,'recorded');
});

test('a definitive stale steer retries through turn/start without marking the rejected turn',async t=>{
  const client=await makeClient(t);
  const {states}=installTerminalRoles(client,{record:false});
  const tactics=new RoleInput(client,'tactics','tactics');
  tactics.activeTurn='rejected-steer-turn';
  states.tactics=tactics;
  const requests=[];
  client.rpc.request=async(method,params)=>{
    requests.push([method,params.expectedTurnId??null]);
    if(method==='turn/steer')throw Object.assign(new Error('no active turn'),{code:-32602});
    return {turn:{id:'new-review-turn'}};
  };
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  assert.deepEqual(requests,[['turn/steer','rejected-steer-turn'],['turn/start',null]]);
  const args={scope:'global',operation:'record',content:'lesson'};
  assert.equal(client.experienceReviewTurns.get('tactics').has('rejected-steer-turn'),false);
  assert.equal((await client.experienceCall('tactics','rejected-steer-turn',args)).reason,'stale_experience_turn');
  assert.equal((await client.experienceCall('tactics','new-review-turn',args)).reason,'experience_review_id_required');
  assert.equal((await client.experienceCall('tactics','new-review-turn',{...args,review_id:review.review_id})).status,'recorded');
  for(const role of roles)completeRole(client,role,review.roles[role].expected_turn_id);
  assert.equal((await review.done).all_completed,true);
});

test('Stop prevents queued native terminal requests from publishing and suppresses late completion',async t=>{
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});
  const sent=[];
  let unblock;
  client.operator.transport=new SerializedTransport({request(request){
    sent.push(request.op);return new Promise(resolve=>{unblock=resolve;});
  }});
  const earlier=client.operator.transport.request({op:'reference_read'});
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'episode'});
  await tick();
  const pending=client.experienceCall('operator','operator-turn-1',{
    scope:'global',operation:'record',content:'queued',review_id:review.review_id});
  await tick();
  client.stopped=true;
  client.cancelExperienceFinalize('stop');
  assert.equal((await review.done).status,'stopped');
  unblock({result:{status:'ok'}});
  await earlier;
  assert.equal((await pending).reason,'stale_experience_review');
  assert.deepEqual(sent,['reference_read']);
  assert.equal(client.events.some(event=>event.source==='experience_finalize_completed'),false);
});

test('a queued review can reach its retained role after defeat reload while a retired role is interrupted',async t=>{
  const client=await makeClient(t);
  const {states}=installTerminalRoles(client,{record:false});
  const tactics=new RoleInput(client,'tactics','tactics');
  let release;
  tactics.tail=new Promise(resolve=>{release=resolve;});
  states.tactics=tactics;
  const submitted=[];
  client.rpc.request=async(method,{input})=>{
    assert.equal(method,'turn/start');
    submitted.push(JSON.parse(input[0].text)[0]);
    return {turn:{id:'after-reload-turn'}};
  };
  const stored=[];
  client.offlineExperienceRunner=async payload=>{
    stored.push(payload);
    return {status:'recorded',entry_id:'delayed',written:true};
  };
  client.session={episodeId:'old-episode'};
  client.runRef='current:1';
  const review=client.startExperienceFinalize({outcome:'defeat'});
  await tick();
  client.session.episodeId='next-episode';
  client.runRef='current:2';
  client.bindings.delete('operator');
  client.removeCallsForThread('operator');
  release();
  await tick();
  assert.deepEqual(submitted.map(message=>[message.episode_id,message.run_ref,message.historical]),
    [['old-episode','current:1',true]]);
  assert.equal((await client.experienceCall('tactics','after-reload-turn',{
    scope:'global',operation:'record',content:'delayed review',review_id:review.review_id})).status,'recorded');
  assert.equal(stored[0].runRef,'terminal:old-episode:current:1');
  completeRole(client,'interaction','interaction-turn-1');
  completeRole(client,'tactics','after-reload-turn');
  const result=await review.done;
  assert.equal(result.roles.operator.status,'interrupted');
  assert.equal(result.roles.tactics.written,1);
  const finalNotice=client.events.find(event=>event.source==='experience_finalize_completed').text;
  assert.match(finalNotice,/前一局.*old-episode.*确认保存 1 项经验变更/u);
  assert.doesNotMatch(finalNotice,/安全关闭/u);
});

const apiRoot=process.env.SCAPI_EXPERIENCE_TEST_API_ROOT;
const pythonExecutable=process.env.SCAPI_EXPERIENCE_TEST_PYTHON;
test('offline CLI and SQLite preserve both episode origins when terminal reviews share current:1 and role turns',
  {skip:!apiRoot||!pythonExecutable},async t=>{
  const client=await makeClient(t,{root:apiRoot,pythonExecutable});
  const {states}=installTerminalRoles(client,{record:false});
  client.sharedExperienceDir=join(client.runtimeRoot,'global-notes');
  await mkdir(client.sharedExperienceDir);
  client.session={episodeId:'defeated-episode'};
  client.runRef='current:1';
  const old=client.startExperienceFinalize({outcome:'defeat'});
  await tick();
  assert.equal(client.startExperienceFinalize({outcome:'defeat'}),old);
  const newWorkerCalls=[];
  // A normal defeat reload retains the role threads while replacing the worker.
  client.session.episodeId='recovered-episode';
  client.operator.transport=connectedExperience(newWorkerCalls,{status:'recorded'});
  const args={scope:'global',operation:'record',run_ref:'current:1'};
  const ordinary={...args,content:'regular new-game note'};
  const turn=states.tactics.activeTurn;
  assert.equal((await client.experienceCall('tactics',turn,ordinary)).reason,'experience_review_id_required');
  client.rpc.request=async(method,params)=>{
    assert.equal(method,'turn/steer');
    assert.equal(params.expectedTurnId,turn);
    return {turnId:turn};
  };
  const tacticsInput=new RoleInput(client,'tactics','tactics');
  tacticsInput.activeTurn=turn;
  await tacticsInput.deliver([{type:'defeat_recovery_bound',episode_id:client.session.episodeId}]);
  assert.equal((await client.experienceCall('tactics',states.tactics.activeTurn,
    {...args,review_id:old.review_id,content:'lesson from defeat'})).status,'recorded');
  assert.deepEqual(newWorkerCalls,[],'the later worker must never receive an old review mutation');
  assert.equal((await client.experienceCall('tactics',turn,ordinary)).status,'recorded',
    'an acknowledged new episode restores ordinary writes on a steered turn');
  const next=client.startExperienceFinalize({outcome:'defeat'});
  await tick();
  assert.notEqual(old.review_id,next.review_id);
  assert.equal(old.roles.tactics.expected_turn_id,next.roles.tactics.expected_turn_id);
  client.noteRunCompleted('current:1');
  client.operator.transport=null;
  assert.equal((await client.experienceCall('tactics',states.tactics.activeTurn,
    {...args,review_id:next.review_id,content:'lesson from recovery'})).status,'recorded');
  for(const role of roles)completeRole(client,role,old.roles[role].expected_turn_id);
  await Promise.all([old.done,next.done]);
  const stored=await client.experience('tactics',{operation:'list',scope:'global'});
  assert.deepEqual(stored.entries.map(entry=>[entry.content,entry.run_ref]),[
    ['lesson from defeat','terminal:defeated-episode:current:1'],
    ['lesson from recovery','terminal:recovered-episode:current:1'],
  ]);
  const previousNotice=client.events.find(event=>event.source==='experience_finalize_completed'&&event.text.includes('defeated-episode'));
  assert.match(previousNotice.text,/确认保存 1 项经验变更/u);
  assert.doesNotMatch(previousNotice.text,/安全关闭/u);
  assert.equal((await client.experienceCall('tactics',old.roles.tactics.expected_turn_id,
    {...args,review_id:old.review_id,content:'expired'})).reason,'stale_experience_review');
  const ordinaryOffline=await client.experience('tactics',{operation:'record',scope:'global',content:'ordinary between games'});
  assert.equal(ordinaryOffline.status,'recorded');
  const revised=await client.experience('tactics',{operation:'revise',entry_id:ordinaryOffline.entry_id,content:'corrected'});
  assert.equal(revised.status,'recorded');
  const refuted=await client.experience('tactics',{operation:'refute',entry_id:revised.entry_id,content:'disproved'});
  assert.equal(refuted.status,'recorded');
  assert.equal((await client.experience('tactics',{operation:'delete',entry_id:refuted.entry_id})).status,'deleted');
  assert.deepEqual((await client.experience('operator',{operation:'list',scope:'global'})).entries,[]);
  client.knowledgeMode='isolated_scope';
  assert.equal((await client.experience('tactics',{operation:'record',scope:'global',content:'no global scope'})).reason,
    'global_experience_disabled_in_isolated_scope');
});

test('Stop cancels the terminal experience phase before any safe-close notice',async t=>{
  const client=await makeClient(t);
  const {deliveries}=installTerminalRoles(client);
  client.runRef='run:stop';
  const finalize=client.startExperienceFinalize({outcome:'victory',run_ref:'run:stop',episode_id:'episode-stop'});
  assert.equal(client.events.filter(event=>event.event==='assistant'&&
    event.source==='experience_finalize_started').length,1);
  await tick();
  assert.equal(finalize.status,'running');
  client.stopped=true;
  client.cancelExperienceFinalize('stop');
  const result=await finalize.done;
  assert.equal(result.status,'stopped');
  assert.equal(result.all_completed,false);
  assert.equal(result.second_message_sent,false);
  assert.equal('timer' in finalize,false);
  assert.equal(deliveries.interaction.length,1);
  assert.equal(client.events.some(event=>event.event==='assistant'&&
    event.source==='experience_finalize_completed'),false);
  assert.equal(client.rows.some(row=>row.type==='experience_finalize_player_notified'),false);
  await delay(50);
  assert.equal(client.events.some(event=>event.event==='assistant'&&
    event.source==='experience_finalize_completed'),false);
  assert.equal(client.rows.some(row=>row.type==='experience_finalize_player_notified'),false);
  client.cancelExperienceFinalize('stop');
});

test('session supervisor signals each terminal outcome once without changing its phase',()=>{
  const signals=[];
  const supervisor=new SessionSupervisor({
    cu:{},game:{},deliver:async()=>({status:'accepted'}),notify(){},roles:()=>({}),
    onExperienceFinalize:signal=>signals.push(signal),now:()=>1234,
  });
  supervisor.runRef='run:victory';supervisor.phase='victory_wait';
  const first=supervisor.signalTerminalExperience('victory');
  assert.equal(first.phase,'experience_finalize');
  assert.equal(supervisor.phase,'victory_wait','terminal experience must not replace session phase');
  assert.equal(supervisor.signalTerminalExperience('victory').status,'started');
  assert.equal(signals.length,1);
  assert.deepEqual(signals[0],{outcome:'victory',run_ref:'run:victory',
    episode_id:supervisor.episodeId,review_id:first.review_id});
  supervisor.setExperienceFinalizeCompleted({...signals[0],status:'completed',all_completed:true});
  assert.equal(supervisor.experienceFinalize.phase,'experience_finalize');
  assert.equal(supervisor.experienceFinalize.status,'completed');

  supervisor.runRef='run:defeat';supervisor.phase='playing';
  supervisor.signalTerminalExperience('defeat');
  assert.equal(signals.length,2);
  assert.equal(supervisor.phase,'playing');
  assert.equal(supervisor.signalTerminalExperience('non_victory'),null);
  assert.equal(signals.length,2);
  assert.equal(supervisor.status().experience_finalize.phase,'experience_finalize');
  const previous=signals[1];
  supervisor.episodeId='replacement-episode';
  supervisor.signalTerminalExperience('defeat');
  assert.equal(signals.length,3,'a later episode can reuse the same public run_ref');
  assert.notEqual(signals[2].review_id,previous.review_id);
  supervisor.setExperienceFinalizeCompleted({...previous,status:'completed',all_completed:true});
  assert.equal(supervisor.status().experience_finalize.status,'started');
});

async function activeReview(t,role='tactics',{withInput=true,delayReceipt=false,transport}={}){
  const client=await makeClient(t);
  installTerminalRoles(client,{record:false});
  const turn=role+'-playing';
  if(role==='operator'){
    const value=client.createOperatorBinding({thread:{id:role},instructionSources:[]},{});
    client.operatorRpc=value.facade;
    client.operator=value.driver;
    client.roles.operator=value.role;
  }else client.roles[role]=new RoleInput(client,role,role);
  const writes=[];
  client.operator.transport=transport??connectedExperience(writes,{status:'recorded'});
  client.runRef='current:1';
  client.session={episodeId:'current-episode'};
  const input=(content,id='pending-input',event='item/completed',turnId=turn,threadId=role)=>{
    client.receive({method:event,params:{threadId,turnId,item:{type:'userMessage',id,content}}});
  };
  client.receive({method:'turn/started',params:{threadId:role,turn:{id:turn}}});
  if(withInput)input([{type:'text',text:'[{"type":"information","run_ref":"current:1"}]'}],'playing-input');
  const submitted=Promise.withResolvers(),ack=Promise.withResolvers();
  client.rpc.request=async(method,params)=>{
    assert.equal(method,'turn/steer');
    assert.equal(params.expectedTurnId,turn);
    submitted.resolve(params.input);
    if(delayReceipt)await ack.promise;
    return {turnId:turn};
  };
  const review=client.startExperienceFinalize({outcome:'victory'});
  const payload=await submitted.promise;
  await tick();
  const ordinary={operation:'record',scope:'global',content:'already being written when victory arrived'};
  const tagged={...ordinary,review_id:review.review_id,content:'separate lesson from review'};
  const issue=args=>client.experienceCall(role,turn,args);
  const finish=()=>{
    for(const other of roles)completeRole(client,other,other===role?turn:review.roles[other].expected_turn_id);
    return review.done;
  };
  return {client,role,turn,review,input,payload,writes,ordinary,tagged,issue,finish,ack};
}

for(const role of roles)test('steer receipt precedes review input: keep the existing '+role+' write ordinary',async t=>{
  const h=await activeReview(t,role);
  assert.equal(h.review.roles[role].status,'waiting_turn');
  const old=await h.issue(h.ordinary);
  assert.equal(old.status,'recorded',JSON.stringify(old));
  assert.equal(h.writes.length,1);
  assert.equal(h.writes[0].args.content,h.ordinary.content);
  assert.equal(h.writes[0].args.provenance,undefined);
  assert.equal(h.review.roles[role].written,0);
  h.input(h.payload);
  assert.equal((await h.issue(h.tagged)).status,'recorded');
  assert.equal(h.writes.length,2);
  assert.ok(h.writes[1].args.provenance.includes(h.review.origin));
  assert.equal((await h.finish()).all_completed,true);
  assert.equal(h.review.roles[role].written,1);
  assert.ok(!h.client.events.some(e=>e.source==='experience_finalize_error'));
  assert.equal((await h.issue(h.ordinary)).reason,'stale_experience_turn');
});

test('only this exact review input opens numbered review, including before steer ACK',async t=>{
  const h=await activeReview(t,'tactics',{delayReceipt:true});
  h.input(h.payload,'wrong-turn','item/completed','another-turn');
  h.input(h.payload,'other-role','item/completed',h.turn,'interaction');
  h.input([{type:'text',text:JSON.stringify([{type:'player_message',text:h.payload[0].text}])}]);
  assert.equal((await h.issue(h.ordinary)).status,'recorded');
  h.input(h.payload,'actual','item/started');
  const missing={...h.ordinary,content:'not the ordinary note'};
  assert.equal((await h.issue(missing)).reason,'experience_review_id_required');
  h.ack.resolve();await tick();
  h.input(h.payload,'actual');
  assert.equal((await h.issue(h.tagged)).status,'recorded');
  assert.equal(h.writes.length,2);
  assert.equal((await h.finish()).all_completed,false);
  assert.equal(h.review.roles.tactics.reason,'review_id_missing');
});

test('a correct review ID seals the boundary even if the message event arrives late',async t=>{
  const h=await activeReview(t);
  assert.equal((await h.issue(h.tagged)).status,'recorded');
  assert.equal((await h.issue(h.ordinary)).reason,'experience_review_id_required');
  h.input(h.payload);
  assert.equal((await h.issue({...h.ordinary,review_id:h.review.review_id})).status,'recorded');
  assert.equal((await h.finish()).all_completed,true);
});

test('visibility unknown on legacy input, episode replacement and wrong review IDs never bypass binding',async t=>{
  const legacy=await activeReview(t,'interaction',{withInput:false});
  assert.equal((await legacy.issue(legacy.ordinary)).reason,'experience_review_id_required');
  assert.equal((await legacy.finish()).all_completed,false);
  const h=await activeReview(t);
  assert.equal((await h.issue({...h.tagged,review_id:'wrong'})).reason,'stale_experience_review');
  h.client.session.episodeId='replacement';
  const replacement=[];
  h.client.operator.transport=connectedExperience(replacement,{status:'recorded'});
  assert.equal((await h.issue(h.ordinary)).reason,'experience_review_id_required');
  assert.equal(h.writes.length+replacement.length,0);
  h.client.cancelExperienceFinalize('stop');
});

test('nonempty prior turn cannot finish a review before review input or a valid numbered call',async t=>{
  const h=await activeReview(t);
  assert.equal((await h.issue(h.ordinary)).status,'recorded');
  assert.equal((await h.finish()).all_completed,false);
  assert.equal(h.review.roles.tactics.written,0);
});

test('a pending ordinary save delays completion and stays ordinary after input arrives',async t=>{
  const saved=Promise.withResolvers(),calls=[];
  const h=await activeReview(t,'tactics',{transport:{request(req){
    calls.push(req);return saved.promise;
  }}});
  const pending=h.issue(h.ordinary);
  await tick();
  assert.equal(calls.length,1);
  h.input(h.payload);
  const result=h.finish();
  await tick();
  assert.equal(h.review.status,'running');
  saved.resolve({result:{status:'recorded',written:true,entry_id:'normal'}});
  assert.equal((await pending).status,'recorded');
  assert.equal((await result).all_completed,true);
  assert.equal(h.review.roles.tactics.written,0);
});

test('a queued ordinary save cannot outlive Stop while review input is still pending',async t=>{
  const hold=Promise.withResolvers(),calls=[];
  const transport=new SerializedTransport({request(req){calls.push(req.op);return hold.promise;}});
  const h=await activeReview(t,'tactics',{transport});
  const first=transport.request({op:'reference_read'});
  const pending=h.issue(h.ordinary);
  await tick();
  h.client.stopped=true;h.client.cancelExperienceFinalize('stop');
  hold.resolve({result:{status:'ok'}});await first;
  h.input(h.payload);
  assert.equal((await pending).status,'rejected');
  assert.deepEqual(calls,['reference_read']);
  assert.equal((await h.review.done).status,'stopped');
});

test('the pending input exception expires when the live worker changes, even with a reused run label',async t=>{
  const h=await activeReview(t);
  const replacement=[];
  h.client.operator.transport=connectedExperience(replacement,{status:'recorded'});
  assert.equal((await h.issue(h.ordinary)).reason,'experience_review_id_required');
  assert.equal(replacement.length+h.writes.length,0);
  h.input(h.payload);
  assert.equal((await h.finish()).all_completed,false);
});

test('a lost ordinary receipt cannot be replayed or authorize closing when review completes',async t=>{
  let attempts=0;
  const h=await activeReview(t,'operator',{transport:{async request(){
    attempts++;throw new Error('unconfirmed worker result');
  }}});
  const answer=await h.issue(h.ordinary);
  assert.equal(answer.outcome_unknown,true);
  h.input(h.payload);
  assert.equal((await h.finish()).all_completed,false);
  assert.equal(h.review.roles.operator.unknown,1);
  assert.equal(attempts,1);
  assert.doesNotMatch(h.review.second_message,/安全关闭|进入下一关/);
});

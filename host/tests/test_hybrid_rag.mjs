import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const host=resolve(process.env.SCAPI_TEST_HOST_DIR??join(import.meta.dirname,'..'));
const fromHost=name=>import(pathToFileURL(join(host,name)).href);
const {ThreeRoleClient,SerializedTransport,RoleInput}=await fromHost('coordinator.mjs');
const {NotebookRetrieval,runtimeDirectory}=await fromHost('rag_client.mjs');
const {roleTools,rolePrompt}=await fromHost('protocol.mjs');
const python=process.env.SCAPI_TEST_PYTHON, root=process.env.SCAPI_TEST_API_ROOT;
const roles=['interaction','operator','tactics'];
const queries=['存档','如何修复受损建筑？','用飞机运送乘客越过湖面'];
const search=(query,extra={})=>({operation:'search',scope:'global',query,...extra});
const get=entry_id=>({operation:'get',scope:'global',entry_id});
async function until(check,wait=15000){
  const start=performance.now();
  while(!check()&&performance.now()-start<wait)await sleep(20);
  assert.ok(check(),'expected worker state within '+wait+' ms');
}
async function fixture(t,options={}){
  assert.ok(python&&root,'Set SCAPI_TEST_PYTHON and SCAPI_TEST_API_ROOT to exercise v63');
  const dir=await mkdtemp(join(tmpdir(),'SCAPI 混合 RAG '));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const seeded=spawnSync(python,['-B',join(import.meta.dirname,'rag_fixtures.py'),root,dir],{encoding:'utf8'});
  assert.equal(seeded.status,0,seeded.stderr);
  const ids=JSON.parse(seeded.stdout);
  const responses=new Map(), events=[],notes=[],shared=join(dir,'shared'),run=join(dir,'run');
  const client=new ThreeRoleClient({root,pythonExecutable:python,sharedExperienceDir:shared,
    saveContextDir:join(dir,'contexts'),store:{async append(type,data){notes.push({type,data});}},
    rpc:{respond(id,row){const f=responses.get(id);responses.delete(id);f(JSON.parse(row.contentItems[0].text));}}});
  // An installed Host must resolve its own model without a test override.
  const assets=process.env.SCAPI_TEST_HOST_DIR?runtimeDirectory():process.env.SCAPI_RAG_RUNTIME;
  client.notebooks=new NotebookRetrieval({assets,...options,onDiagnostic:m=>events.push(m)});
  t.after(()=>client.notebooks.close());
  let n=0;
  for(const role of roles){
    client.bindings.set(role,role);
    client.roles[role]=new RoleInput(client,role,role);
  }
  const call=(role,args)=>new Promise(resolve=>{
    const id=++n;
    responses.set(id,resolve);
    client.receive({id,method:'item/tool/call',params:{threadId:role,turnId:'t',tool:'scapi_experience',arguments:args}});
  });
  return {client,dir,shared,run,ids,events,call,notes};
}
test('three full role protocols advertise scoped search/get and independent legacy operations',()=>{
  for(const role of roles){
    const tool=roleTools(role).find(x=>x.name==='scapi_experience');
    assert.deepEqual(tool.inputSchema.properties.operation.enum,
      ['record','revise','refute','promote','delete','list','search','get']);
    assert.equal(tool.inputSchema.properties.role,undefined);
    assert.match(rolePrompt(role),/operation="search"/);
    assert.doesNotMatch(rolePrompt(role),/operation="list",\s*scope[=:]"global"/);
  }
});
test('v63 first 32 vs 220-note bilingual recall through actual role tool dispatcher, timers and termination',async t=>{
  const {client,call,events,ids,notes}=await fixture(t);
  const first=await call('interaction',{operation:'list',scope:'global'});
  assert.equal(first.entries.length,32);
  assert.equal(first.has_more,true);
  assert.ok(!first.entries.some(e=>e.entry_id===ids.interaction));
  const started=performance.now();
  for(const role of roles)await client.warmNotebook(role);
  const cold=await call('interaction',search('存档'));
  assert.equal(cold.entries[0].entry_id,ids.interaction);
  assert.equal(cold.mode,'lexical');assert.equal(cold.degraded,true);
  const coldMs=performance.now()-started;
  await until(()=>events.filter(e=>e.event==='index_ready'&&e.scope==='global').length>=3);
  const ms=performance.now()-started;
  const encoder=events.find(e=>e.event==='encoder_ready').pid;
  const times=[];
  let firstRows;
  for(let i=0;i<20;i++){
    const round=performance.now();
    const rows=await Promise.all(roles.map((role,j)=>call(role,search(queries[j])).then(row=>{
      times.push(performance.now()-round);return row;
    })));
    firstRows??=rows;
    for(const [j,row] of rows.entries()){
      assert.equal(row.mode,'hybrid',JSON.stringify(row).slice(0,400));
      assert.equal(row.entries[0].entry_id,ids[roles[j]],JSON.stringify(row.entries[0]));
      if(j)assert.equal(row.entries[0].lexical_score,0);
      assert.ok(row.entries.every(e=>!roles.some(r=>r!==roles[j]&&ids[r]===e.entry_id)));
    }
  }
  times.sort((a,b)=>a-b);
  console.log(JSON.stringify({host,assets:client.notebooks.assets,warmMs:ms,coldLexicalMs:coldMs,
    simultaneous:3,n:times.length,p50:times[29],p95:times[56],max:times.at(-1),
    selected:firstRows.map(r=>({mode:r.mode,top:r.entries[0].content,
      similarity:r.entries[0].similarity,lexical:r.entries[0].lexical_score})),events}));
  assert.ok(notes.some(row=>row.type==='role_experience_result'&&row.data.retrieval_mode==='hybrid'));
  assert.ok(!JSON.stringify(notes).includes('mechanic'));
  const page=await call('interaction',{operation:'search',tags:['archive'],limit:64});
  assert.equal(page.entries.length,64);
  assert.equal((await call('interaction',{operation:'search',tags:['archive'],cursor:page.next_cursor})).entries.length,5);
  assert.equal((await call('interaction',get(ids.operator))).entries.length,0);
  for(const key of ['query','entry_id']){
    const wrong=key==='query'?{...get(ids.interaction),query:'hidden'}:{...search('存档'),entry_id:'wrong'};
    assert.equal((await call('interaction',wrong)).status,'rejected');
  }
  assert.equal((await call('interaction',search('foo',{role:'operator'}))).status,'rejected');
  assert.equal((await call('interaction',search('foo',{run_ref:'other'}))).status,'rejected');
  const long=(await call('interaction',search('ganymede-tail',{limit:1}))).entries[0];
  assert.ok(long.excerpt&&long.content.includes('ganymede-tail'));
  assert.ok((await call('interaction',get(long.entry_id))).entries[0].content.length>300);
  assert.equal((await call('interaction',search('存档',{text_budget_bytes:1}))).reason,'budget_required');
  const rev=await call('interaction',{operation:'revise',entry_id:ids.interaction,scope:'global',content:'Corrected backup location'});
  assert.ok(rev.entry_id,JSON.stringify(rev));
  assert.equal((await call('interaction',get(ids.interaction))).entries[0].entry_id,rev.entry_id);
  const hist=await call('interaction',{...get(ids.interaction),history:true});
  assert.equal(hist.entries.length,2);
  const deleted=await call('interaction',{operation:'delete',scope:'global',entry_id:rev.entry_id});
  assert.ok(!['rejected','unavailable'].includes(deleted.status),JSON.stringify(deleted));
  assert.equal((await call('interaction',get(ids.interaction))).entries.length,0);
  const after=await call('interaction',search('存档'));
  assert.ok(after.entries.every(e=>e.root_id!==ids.interaction));
  await client.notebooks.close();
  assert.throws(()=>process.kill(encoder,0));
});
test('model unavailable, readers gone, raw menu record and list still independent',async t=>{
  const {client,call,ids}=await fixture(t,{assets:join(tmpdir(),'no-such-e5-fixture')});
  const result=await call('interaction',search('存档'));
  assert.equal(result.mode,'lexical');
  assert.equal(result.entries[0].entry_id,ids.interaction);
  assert.equal((await call('interaction',search('读档'))).entries[0].content,'Load Game opens the recorded session.');
  client.setKnowledgeMode({mode:'isolated_scope'});
  assert.equal((await call('interaction',get(ids.interaction))).entries.length,0);
  client.setKnowledgeMode({mode:'official_standard'});
  await client.notebooks.close();
  assert.equal((await call('interaction',search('存档'))).status,'unavailable');
  const note=await call('interaction',{operation:'record',scope:'global',content:'manual entry after service failure'});
  assert.ok(note.entry_id);
  const list=await call('interaction',{operation:'list',scope:'global',cursor:74});
  assert.ok(list.entries.some(e=>e.entry_id===note.entry_id));
});
test('live and retired profile read, no game queue coupling, invalidation on episode and compaction',async t=>{
  const {client,call,ids,shared,run}=await fixture(t,{assets:join(tmpdir(),'no-e5')});
  const wire=[];
  client.operator={transport:new SerializedTransport({async request(r){wire.push(r.op);return {result:{status:'ok'}};}})};
  const session=client.session={episodeId:'episode-A',generation:1};
  client.runRef='current:1';client.nativeGamePreparation={runRoot:run};
  const a={operation:'search',scope:'episode',query:'local'};
  const calls=roles.map(r=>call(r,a));
  await client.operator.transport.request({op:'camera'});
  assert.deepEqual(wire,['camera']);
  for(const [i,row] of (await Promise.all(calls)).entries()){
    assert.equal(row.entries[0].content,'Current local entry for '+roles[i]);
    assert.equal(row.entries[0].scope,'episode');
  }
  const expired=call('operator',a); session.episodeId='episode-B';
  assert.equal((await expired).reason,'stale_notebook_context');
  const notices=[];
  session.rolePreparing=async()=>{};
  client.operator.deliver=async encoded=>{notices.push(['operator',encoded]);return {status:'accepted'};};
  client.roles.interaction.deliver=async messages=>{notices.push(['interaction',messages]);return {status:'accepted'};};
  const pending=call('tactics',a);
  client.receive({method:'item/started',params:{threadId:'tactics',turnId:'t',item:{id:'compact',type:'contextCompaction'}}});
  assert.equal(client.roles.tactics.phase,'compacting');
  assert.deepEqual(notices.map(([role])=>role),['interaction','operator']);
  assert.equal((await pending).reason,'stale_notebook_context');
  client.roles.tactics.finishCompaction('compact');
  assert.equal((await call('tactics',a)).entries.length,1);
  client.retiredEpisodeNotes={session,sourceEpisode:session.episodeId,knowledgeMode:'official_standard',
    runRoot:run,runRef:client.runRef,sharedExperienceDir:shared,transport:client.operator.transport,retiring:true};
  client.retiredGameEpisode={episodeId:session.episodeId};
  client.pendingNextGame={nextFrom:run};
  client.operator.transport=null;
  assert.ok(client.retiredEpisodeNotesCurrent(client.retiredEpisodeNotes));
  assert.equal((await call('operator',a)).entries.length,1);
  const retained=await call('tactics',a);
  assert.equal(retained.entries[0].entry_id,ids.latest_local);
  assert.equal(retained.entries[0].has_history,true);
  const own={operation:'get',entry_id:ids.latest_local,scope:'episode'};
  assert.equal((await call('tactics',own)).entries[0].relation,'revision');
  assert.deepEqual((await call('operator',own)).entries,[]);
  assert.equal((await call('tactics',{operation:'record',scope:'episode',content:'blocked'})).status,'rejected');
  assert.ok((await call('tactics',get(ids.tactics))).entries.length);
  client.retiredEpisodeNotes=null;
  assert.equal((await call('operator',a)).reason,'game_not_connected');
});
test('encoder crash during work, cooldown and automatic recovery on next demand',async t=>{
  const {client,call,events}=await fixture(t);
  await client.warmNotebook('interaction');
  await until(()=>events.some(x=>x.event==='encoder_ready'));
  const pid=events.find(x=>x.event==='encoder_ready').pid;
  process.kill(pid);
  await until(()=>events.some(x=>x.event==='retrieval_unavailable'));
  const row=await call('interaction',search('存档'));
  assert.equal(row.mode,'lexical');assert.ok(row.entries.length);
  await sleep(600);
  await client.warmNotebook('interaction');
  await until(()=>events.filter(x=>x.event==='encoder_ready').length>=2&&events.some(x=>x.event==='index_ready'));
  assert.equal((await call('interaction',search('存档'))).mode,'hybrid');
});

test('Stop during real indexing cancels pending results, closes both pipes and does not restart',async t=>{
  const {client,events,call}=await fixture(t);
  await client.warmNotebook('interaction');
  await until(()=>events.some(e=>e.event==='encoder_ready'));
  const encoder=events.find(e=>e.event==='encoder_ready').pid;
  const pending=roles.map(r=>call(r,search('current inquiry')));
  const begin=performance.now();
  const stop=client.stop('human_stop');
  assert.equal(client.stopped,true);
  assert.equal(client.notebooks.closed,true);
  assert.ok((await Promise.all(pending)).every(row=>row.status!=='ok'));
  const outcome=await stop;
  assert.match(outcome.status,/^stopped/);
  assert.equal(client.notebooks.workers.size,0);
  for(const {pid} of events.filter(e=>e.event==='reader_ready'))assert.throws(()=>process.kill(pid,0));
  assert.throws(()=>process.kill(encoder,0));
  console.log('Stop during index in isolated coordinator ms',performance.now()-begin);
  await client.warmNotebook('operator');
  assert.equal(client.notebooks.worker,null);
});
test('slow encoder times out to lexical while another role gets a raw page',async t=>{
  const {client,call,events,ids}=await fixture(t,{vectorWaitMs:1});
  await client.warmNotebook('interaction');
  await until(()=>events.some(e=>e.event==='index_ready'));
  const [result,raw]=await Promise.all([
    call('interaction',search('存档 '+'a long question '.repeat(600))),
    call('operator',{operation:'list',scope:'global'})
  ]);
  assert.equal(result.mode,'lexical');
  assert.equal(result.entries[0].entry_id,ids.interaction);
  assert.equal(result.degraded,true);
  assert.equal(raw.entries.length,32);
});
test('burst from one role does not monopolize the notebook reader, latest version wins',async t=>{
  const {client,call,events,ids}=await fixture(t);
  await Promise.all(roles.map(r=>client.warmNotebook(r)));
  await until(()=>events.filter(x=>x.event==='index_ready').length>=3);
  const finishes=[];
  const order=async (r,q)=>{
    const row=await call(r,search(q));finishes.push(r);
    assert.equal(row.entries[0].entry_id,ids[r]);
  };
  const burst=Array.from({length:12},()=>order('interaction','存档'));
  await Promise.all([...burst,order('operator',queries[1]),order('tactics',queries[2])]);
  assert.ok(finishes.indexOf('operator')<finishes.lastIndexOf('interaction'));
  assert.ok(finishes.indexOf('tactics')<finishes.lastIndexOf('interaction'));
  const counter=await call('operator',{operation:'refute',entry_id:ids.operator,scope:'global',content:'Previous technique disproven.'});
  assert.ok(counter.entry_id,JSON.stringify(counter));
  const current=await call('operator',get(ids.operator));
  assert.equal(current.entries[0].relation,'counterexample');
  const ranked=await call('operator',search('disproven'));
  assert.equal(ranked.entries[0].entry_id,counter.entry_id);
  assert.equal(ranked.entries[0].relation,'counterexample');
  assert.ok(!ranked.entries.some(e=>e.entry_id===ids.operator));
});
test('reader failure and invalid working data remain distinct from an empty result',async t=>{
  const {client,call,shared}=await fixture(t,{assets:join(tmpdir(),'missing-model')});
  const path=join(shared,'interaction.sqlite3');
  const original=await readFile(path);
  await writeFile(path,'unreadable test fixture');
  const broken=await call('interaction',search('存档'));
  assert.equal(broken.status,'unavailable');
  assert.equal(broken.fallback,'list');
  await writeFile(path,original);
  const clean=await call('interaction',{operation:'search',tags:['no-such-tag']});
  assert.equal(clean.status,'ok');assert.deepEqual(clean.entries,[]);
  const old=client.notebooks.worker;
  await old.terminate();
  const noReader=await call('interaction',search('存档'));
  assert.equal(noReader.status,'unavailable');
  assert.equal((await call('interaction',{operation:'list',scope:'global'})).entries.length,32);
  await sleep(300);
  assert.equal((await call('interaction',search('存档'))).mode,'lexical');
});

test('read results stay pinned to actual profile, role, mode and generation even with repeated run_ref',async t=>{
  const {client,call,ids,dir,run}=await fixture(t,{assets:join(tmpdir(),'missing')});
  client.session={episodeId:'one',generation:1};
  client.runRef='current:1';
  client.nativeGamePreparation={runRoot:run};
  client.operator={transport:{}};
  for(const change of [
    ()=>client.session.generation++,
    ()=>client.session.episodeId='two',
    ()=>client.roles.tactics=new RoleInput(client,'tactics','tactics'),
    ()=>client.operator.transport={},
    ()=>client.nativeGamePreparation={runRoot:run},
    ()=>client.sharedExperienceDir=join(dir,'other')
  ]){
    const pending=call('tactics',get(ids.tactics));
    change();
    assert.equal((await pending).reason,'stale_notebook_context');
  }
});

test('a terminal review reads only the current role and scope with its actual turn and review ID',async t=>{
  const {client,call,ids}=await fixture(t,{assets:join(tmpdir(),'missing')});
  client.runRef='current:1';
  client.session={episodeId:'one',generation:1};
  const messages=[];
  for(const role of roles){
    client.roles[role].deliver=async input=>{messages.push(input);return {status:'accepted',turnId:'t'};};
  }
  client.operator={deliver:client.roles.operator.deliver};
  const review=client.startExperienceFinalize({outcome:'victory',episode_id:'one'});
  t.after(()=>clearTimeout(review.timer));
  await until(()=>review.roles.tactics.expected_turn_id==='t');
  const request={...get(ids.tactics),review_id:review.review_id};
  assert.match(JSON.stringify(messages),/search/);
  assert.equal((await call('tactics',request)).entries[0].entry_id,ids.tactics);
  assert.equal((await call('tactics',{...request,scope:'episode'})).reason,'invalid_experience_review_arguments');
  assert.equal((await call('operator',request)).entries.length,0);
  assert.equal((await call('tactics',get(ids.tactics))).reason,'experience_review_id_required');
  assert.equal((await call('tactics',{...request,review_id:'other'})).reason,'stale_experience_review');
  for(const state of Object.values(review.roles))assert.equal(state.pending,0);
  for(const role of roles)client.receive({method:'turn/completed',params:{threadId:role,turn:{id:'t',status:'completed'}}});
  assert.equal((await review.done).pending_writes,0);
  assert.equal((await call('tactics',request)).reason,'stale_experience_review');
});

test('the injected role text and on-demand manual agree on retrieval and pause authority',async()=>{
  const {readPlayerReference}=await fromHost('player_reference.mjs');
  for(const role of roles){
    const prompt=rolePrompt(role);
    assert.match(prompt,/counterexamples/);
    assert.match(prompt,/history:true/);
    assert.doesNotMatch(prompt,/human readability|obsolete, duplicate|shorthand|operation="list"/);
    assert.match(prompt,/explicitly instructs to resume/);
    assert.match(prompt,/Tactics catches up/);
    const tool=roleTools(role).find(t=>t.name==='scapi_experience');
    assert.equal(tool.inputSchema.additionalProperties,false);
    assert.equal(tool.inputSchema.properties.history.type,'boolean');
    assert.match(tool.description,/latest original/);
  }
  for(const [query,terms] of [['authored-experience',['search','get','has_history','history:true','budget_required','refute']],
                             ['lifecycle-and-results',['playing_observed','Operator','retry_player_menu_command']]]){
    const data=readPlayerReference({mode:'topic',query});
    assert.equal(data.status,'ok');
    for(const term of terms)assert.ok(data.excerpts[0].text.includes(term),term);
  }
});

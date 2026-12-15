// The model RPC and game responses are fixtures. The Host dispatch, input
// receipts, event files, feedback writer and history accounting are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {ThreeRoleClient} from '../coordinator.mjs';
import {EventStore} from '../event_store.mjs';
import {HistoryStore} from '../history.mjs';
import {ROLES} from '../protocol.mjs';

const rows=async path=>(await readFile(path,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const exitOf=worker=>new Promise(resolve=>{worker.ref();worker.once('exit',resolve);});
async function finish(client){
  const writer=client.apiFeedbackWriter;
  if(!writer||writer.threadId===-1)return;
  const exit=exitOf(writer);
  writer.postMessage(null);
  assert.equal(await exit,0);
}

async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'feedback 日志 ')));
  const dir=join(root,'prototype',randomUUID());
  const store=new EventStore(join(dir,'logs'));
  await store.start();
  const threads=[],turns=[],published=[],pending=new Map();
  const rpc={
    async request(method,params){
      if(method==='thread/start'){
        const role=ROLES[threads.length];
        threads.push(params);
        return {thread:{id:role+'-thread'},model:params.model,reasoningEffort:params.config.model_reasoning_effort,
          instructionSources:[]};
      }
      if(method==='turn/interrupt')return {};
      turns.push(params);
      if(method==='turn/start')return {turn:{id:params.threadId+'-turn'}};
      assert.equal(method,'turn/steer');
      return {turnId:params.expectedTurnId};
    },
    respond(id,{success,contentItems}){
      pending.get(id)({success,...JSON.parse(contentItems[0].text)});
      pending.delete(id);
    },
  };
  const client=new ThreeRoleClient({rpc,store,saveContextDir:join(root,'contexts'),saveDir:null});
  t.after(async()=>{
    if(client.apiFeedbackWriter?.threadId>0)await client.apiFeedbackWriter.terminate();
    await store.close();
    await rm(root,{recursive:true,force:true});
  });
  client.runtimeRoot=dir;client.initialized=true;client.loggedIn=true;client.knowledgeMode='isolated_scope';
  client.catalog=new Map([['fixture',{supportedReasoningEfforts:['fixture']}]]);
  await client.startRoles({selections:Object.fromEntries(ROLES.map(role=>[role,{model:'fixture',effort:'fixture'}]))});
  client.on('event',row=>published.push(row));
  client.session={episodeId:'first',actionsAllowed:true};
  client.runRef='current:1';
  const call=(role,args,extra={})=>new Promise(resolve=>{
    const id=randomUUID();
    pending.set(id,resolve);
    client.receive({method:'item/tool/call',id,params:{threadId:role+'-thread',turnId:role+'-thread-turn',
      tool:'api_feedback',arguments:args,...extra}});
  });
  const deliver=(role,id)=>client.deliverRole(role,[{type:'information',run_ref:'current:1',delivery_id:id,
    records:[{source:'resources',update:'replace',result:{status:'observed',minerals:15,gas:0}}]}]);
  return {client,store,call,deliver,threads,turns,published,dir,root};
}

test('all bound roles get optional feedback, with private, correlated file output and no extra turn',async t=>{
  const {client,store,call,deliver,threads,turns,published,dir,root}=await fixture(t);
  assert.equal(threads.length,3);
  for(const [i,params] of threads.entries()){
    const tools=params.dynamicTools;
    const matches=tools.filter(tool=>tool.name==='api_feedback');
    assert.equal(matches.length,1);
    assert.deepEqual(matches[0].inputSchema.required,['text']);
    assert.equal(matches[0].inputSchema.additionalProperties,false);
    assert.match(params.baseInstructions,/Only if idle.*api_feedback/);
    assert.equal(tools.some(tool=>tool.name==='scapi_action'),ROLES[i]==='operator');
    assert.equal(tools.some(tool=>tool.name==='scapi_player_command'),ROLES[i]==='interaction');
  }
  assert.equal(client.apiFeedbackWriter,undefined);
  for(const role of ROLES)await deliver(role,'shared');
  client.actionSeq=17;
  const message='开发反馈独立标记\n{"role":"untrusted"}';
  for(const role of ROLES){
    const result=await call(role,{text:message},{callId:'same-id'});
    assert.deepEqual(result,{success:true,status:'queued',automatic_retry:false});
    assert.deepEqual(await call(role,{text:message},{callId:'same-id'}),result);
  }
  for(const [type,name] of [['function_call','api_feedback'],['custom_tool_call','functions.api_feedback']])
    client.receive({method:'item/completed',params:{threadId:'operator-thread',item:{type,name,
      input:message,arguments:message}}});
  await finish(client);
  await store.tail;
  const feedback=await rows(client.apiFeedbackPath),main=await rows(store.path);
  assert.notEqual(client.apiFeedbackPath,store.path);
  assert.equal(dirname(client.apiFeedbackPath),dirname(store.path));
  assert.equal(feedback.length,3);
  for(const [i,event] of feedback.entries()){
    const role=ROLES[i];
    assert.equal(event.type,'api_feedback');assert.equal(event.sequence,i+1);
    assert.ok(Number.isFinite(Date.parse(event.at_utc)));
    assert.equal(event.text,message);assert.equal(event.role,role);
    assert.equal(event.session_id,basename(dir));assert.equal(event.main_log,basename(store.path));
    assert.equal(event.episode_id,'first');assert.equal(event.run_ref,'current:1');assert.equal(event.action_seq,17);
    assert.equal(event.thread_id,role+'-thread');assert.equal(event.turn_id,role+'-thread-turn');
    const accepted=main.find(row=>row.type==='input_accepted'&&row.role===role);
    if(role!=='operator')assert.ok(accepted?.input_id);
    assert.equal(event.role_input_id,accepted?.input_id??null);
    assert.deepEqual(event.delivery_ids,role==='operator'?['shared']:[]);
  }
  assert.doesNotMatch(JSON.stringify(main),/开发反馈独立标记|api_feedback|experience/);
  assert.deepEqual((await store.communicationPage()).items,[]);
  assert.equal(turns.length,3);
  assert.deepEqual(published,[]);assert.deepEqual(client.recentPlayerChat,[]);
  assert.deepEqual(client.recentRoleComms,[]);assert.equal(client.experienceFinalizes.size,0);
  await store.close();
  const history=new HistoryStore({root,profile:'test'});
  assert.equal((await history.status()).eligible_count,0);
  await history.markClosed(dir);
  const preview=await history.status();
  assert.equal(preview.eligible_count,1);
  assert.equal(preview.eligible_bytes,(await stat(store.path)).size+(await stat(client.apiFeedbackPath)).size);
});

test('spoofed inputs, unbound or retired roles, stale turns, namespace and action escalation are rejected',async t=>{
  const {client,call,deliver}=await fixture(t);
  await deliver('tactics','first');
  for(const args of [null,{},[],{text:' '},{text:1},...['role','thread_id','run_ref','episode_id','action_seq',
    'role_input_id','to','type','path'].map(key=>({text:'ok',[key]:'spoofed'}))])
    assert.equal((await call('tactics',args)).status,'rejected');
  for(const extra of [{threadId:'unknown'},{turnId:'old'},{namespace:'unexpected'},{tool:'scapi_action'}])
    assert.equal((await call('tactics',{text:'x'},extra)).status,'rejected');
  client.roles.tactics.retire();
  assert.equal((await call('tactics',{text:'x'})).status,'rejected');
  assert.equal(client.apiFeedbackWriter,undefined);
});

test('an accepted steer replaces the input ID, an unacknowledged steer does not, and reload fences identical IDs',async t=>{
  const {client,store,deliver,call}=await fixture(t);
  await deliver('tactics','1');
  const accepted=async()=>(await rows(store.path)).filter(row=>row.type==='input_accepted'&&row.role==='tactics').at(-1).input_id;
  const first=await accepted();
  const gate=Promise.withResolvers(),begun=Promise.withResolvers();
  const request=client.rpc.request;
  client.rpc.request=async(...args)=>{begun.resolve();await gate.promise;return request(...args);};
  const pending=deliver('tactics','2');
  await begun.promise;
  assert.equal((await call('tactics',{text:'before steer'})).status,'queued');
  gate.resolve();await pending;
  const second=await accepted();
  assert.notEqual(first,second);
  await call('tactics',{text:'after steer'});
  await deliver('operator','1');
  await call('operator',{text:'first batch'});
  client.session.episodeId='loaded';client.routeEpoch++;
  for(const role of ['tactics','operator'])
    assert.equal((await call(role,{text:'late'})).reason,'stale_api_feedback_episode');
  await deliver('tactics','1');
  const loaded=await accepted();
  await call('tactics',{text:'new episode'});
  await deliver('operator','2');
  await deliver('operator','1');
  await call('operator',{text:'second batch'});
  await finish(client);
  const log=await rows(client.apiFeedbackPath);
  assert.deepEqual(log.map(x=>x.role_input_id),[first,second,null,loaded,null]);
  assert.deepEqual(log.map(x=>x.episode_id),['first','first','first','loaded','loaded']);
  assert.deepEqual(log.filter(x=>x.role==='operator').map(x=>x.delivery_ids),[['1'],['1']]);
});

test('the Operator opening dialogue receipt has a Host input ID, later ordinary batches do not inherit it',async t=>{
  const {client,store,deliver,call}=await fixture(t);
  client.session.peekPendingOpeningDialogues=()=>[{text:'opening'}];
  client.session.consumePendingOpeningDialogues=()=>{};
  await client.deliverPendingOpeningDialogues();
  await call('operator',{text:'dialogue'});
  await deliver('operator','other');
  await call('operator',{text:'normal'});
  await finish(client);
  const log=await rows(client.apiFeedbackPath);
  const receipt=(await rows(store.path)).find(row=>row.type==='input_accepted'&&row.role==='operator');
  assert.ok(receipt?.input_id);
  assert.deepEqual(log.map(x=>x.role_input_id),[receipt.input_id,null]);
});

// Delay the real feedback module before its first write. The parent can
// release it only after normal work, including Stop, has made progress.
function delayWriter(client,{fail=false}={}){
  const barrier=new Int32Array(new SharedArrayBuffer(4));
  client.createApiFeedbackWorker=path=>new Worker(`
    const {workerData}=require('node:worker_threads');
    Atomics.wait(workerData.barrier,0,0,10000);
    import(workerData.url);
  `,{eval:true,execArgv:[],workerData:{barrier,path:fail?client.store.path:path,
    url:new URL('../api_feedback_worker.mjs',import.meta.url).href}});
  return ()=>{Atomics.store(barrier,0,1);Atomics.notify(barrier,0);};
}

test('blocked feedback never gates main logging, routing, a game action, Stop or close', {timeout:5000},async t=>{
  const {client,call,store,published}=await fixture(t);
  const release=delayWriter(client);
  const text='等待中的反馈'.repeat(20000);
  const originalTail=store.tail;
  assert.equal((await call('operator',{text})).status,'queued');
  assert.equal(store.tail,originalTail);
  await store.append('control_event',{});
  const done=Promise.withResolvers();
  client.on('event',event=>{if(event.event==='route_notice'&&event.status==='accepted')done.resolve();});
  assert.equal((await call('interaction',{to:'tactics',kind:'information',text:'normal'},{tool:'scapi_send'})).status,'queued');
  await done.promise;
  const commands=[];
  client.gameConfigurationReady=true;
  client.operator.transport={async request(action){commands.push(action);return {id:1,result:{status:'observed'}};}};
  const action=await call('operator',{op:'camera',args:{x:1,y:2}},{tool:'scapi_action'});
  assert.equal(action.success,true);assert.equal(commands.length,1);
  await client.operator.actionTail;client.operator.transport=null;
  client.session=null;client.runRef=null;
  const closed=client.close();
  assert.equal((await call('operator',{text:'after stop'})).status,'rejected');
  await closed;
  assert.ok(client.apiFeedbackWriter.threadId>0);
  assert.ok(published.some(event=>event.phase==='stopped'));
  const main=await rows(store.path);
  for(const type of ['control_event','route_accepted','stop'])assert.ok(main.some(row=>row.type===type));
  const exit=exitOf(client.apiFeedbackWriter);
  release();assert.equal(await exit,0);
  const feedback=await rows(client.apiFeedbackPath);
  assert.equal(feedback.length,1);assert.equal(feedback[0].text,text);
  assert.equal(feedback[0].episode_id,'first');assert.equal(feedback[0].action_seq,0);
});

test('an asynchronous writer failure stays isolated, with no retry or callback into roles',async t=>{
  const {client,call,store,published,turns}=await fixture(t);
  const release=delayWriter(client,{fail:true});
  const queued=await call('interaction',{text:'conflict'});
  assert.equal(queued.status,'queued');
  const first=client.apiFeedbackWriter,exit=exitOf(first);
  release();assert.notEqual(await exit,0);
  const next=await call('interaction',{text:'new issue'});
  assert.deepEqual(next,{status:'unavailable',automatic_retry:false,success:false,reason:'api_feedback_log_unavailable'});
  assert.equal(client.apiFeedbackWriter,first);
  assert.ok(!client.stopped);assert.deepEqual(published,[]);assert.deepEqual(turns,[]);
  await store.append('still_writable');
  assert.equal((await rows(store.path)).at(-1).type,'still_writable');
});

test('missing log and synchronous worker construction failures do not claim persistence',async t=>{
  const {client,store,call}=await fixture(t);
  client.store=null;
  assert.equal((await call('interaction',{text:'missing'})).status,'unavailable');
  client.store=store;
  let starts=0;
  client.createApiFeedbackWorker=()=>{starts++;throw new Error('private path');};
  for(let i=0;i<2;i++){
    const result=await call('operator',{text:'issue'});
    assert.equal(result.status,'unavailable');assert.doesNotMatch(JSON.stringify(result),/private path/);
  }
  assert.equal(starts,1);assert.ok(!client.stopped);
});

test('feedback cannot collide with game command receipts, and a failed reply never triggers another call',async t=>{
  const {client,call}=await fixture(t);
  const key='operator-thread:shared';
  const guard={id:'game-action',task:new Promise(()=>{})};
  client.trackCall(key,guard);
  assert.equal((await call('operator',{text:'separate'},{callId:'shared'})).status,'queued');
  assert.equal(client.calls.size,1);
  assert.equal(client.calls.get(key),guard);
  client.rpc.respond=()=>{throw new Error('reply failed');};
  client.receive({method:'item/tool/call',id:'broken',params:{threadId:'operator-thread',turnId:'operator-thread-turn',
    tool:'api_feedback',arguments:{text:'reply once'}}});
  assert.ok(!client.stopped);
  await finish(client);
  assert.deepEqual((await rows(client.apiFeedbackPath)).map(x=>x.text),['separate','reply once']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ThreeRoleClient} from '../coordinator.mjs';
import {SessionClient} from '../session_client.mjs';
import {attachGateway,validateRequest} from '../gateway.mjs';
import {ROLES} from '../protocol.mjs';

async function fixture(t,{initializeOnly=false}={}){
  const root=await realpath(await mkdtemp(join(tmpdir(),'SCAPI activity ')));
  const seen=[],sent=[],published=[],log=[],pending=new Map();
  let next=0;
  const rpc={
    async request(method,params){
      if(method==='thread/start')return {thread:{id:randomUUID()},model:params.model,
        reasoningEffort:'medium',instructionSources:[]};
      sent.push(method);throw Error('Observation must not start a model');
    },
    respond(id,result){
      const resolve=pending.get(id);
      if(resolve){pending.delete(id);resolve(JSON.parse(result.contentItems[0].text));}
    }
  };
  const c=new ThreeRoleClient({rpc,scriptStateRoot:root,sharedExperienceDir:join(root,'notes'),
    saveDir:null,store:{async append(type,data){log.push({type,data});},async close(){}}});
  c.initialize=async()=>{c.initialized=true;return {};};
  c.account=async()=>({logged_in:true});
  c.loggedIn=true;c.catalog=new Map([['fixture',{supportedReasoningEfforts:['medium']}]]);
  const broker=new SessionClient({createClient:()=>c});
  const peer=Object.assign(new EventEmitter(),{send(message){
    if(message.event){published.push(message);if(message.event==='role_activity')seen.push(message);}
    else{const r=pending.get(message.id);pending.delete(message.id);r(message);}
  },close(){}});
  const link=attachGateway(peer,{client:broker});
  t.after(async()=>{
    link.detach();c.activity.stop();await c.scripts.close();
    await rm(root,{recursive:true,force:true});
  });
  function request(op,args={}){
    const id=++next;
    return new Promise(resolve=>{pending.set(id,resolve);peer.emit('message',{op,id,args});});
  }
  const initialized=await request('initialize');
  assert.equal(initialized.result.role_activity.session_id,c.scripts.session);
  if(initializeOnly)return {c,request,sent};
  const started=await request('start_roles',{selections:Object.fromEntries(ROLES.map(r=>[r,{model:'fixture',effort:'medium'}]))});
  assert.equal(started.ok,true);
  const ctx=role=>({threadId:c.roles[role].threadId,turnId:role+'-turn'});
  function emit(role,method,extra={}){
    c.receive({method,params:{...ctx(role),...extra}});
  }
  for(const r of ROLES)emit(r,'turn/started',{turn:{id:ctx(r).turnId}});
  const raw=(item,role='operator')=>emit(role,'rawResponseItem/completed',{item});
  function tool(args){
    const id=randomUUID();
    return new Promise(resolve=>{pending.set(id,resolve);c.receive({method:'item/tool/call',id,
      params:{...ctx('operator'),callId:id,tool:'scapi_script',arguments:args}});});
  }
  const inspect=async(operation,args={})=>(await request('role_scripts',{role:'operator',operation,...args})).result;
  const phase=r=>seen.findLast(x=>x.role===r)?.phase;
  return {c,emit,raw,tool,inspect,seen,sent,published,log,phase,request,root};
}

const exec=(call_id,input='await run()')=>({type:'custom_tool_call',name:'exec',call_id,input});
const output=(call_id,line,type='custom_tool_call_output')=>({type,call_id,
  output:[{type:'input_text',text:'Script '+line+'\nWall time 1s\nPRIVATE'}]});
const wait=(call_id,cell_id)=>({type:'function_call',name:'wait',call_id,arguments:JSON.stringify({cell_id})});
function action(c,id,callId='exec-'+randomUUID()){
  const threadId=c.roles.operator.threadId;
  c.activity.observe('operator',{id,method:'item/tool/call',params:{threadId,turnId:'operator-turn',
    callId,tool:'scapi_action',arguments:{op:'action_chain',args:{purpose:'PRIVATE'}}}});
  return ()=>c.operatorRpc.respond(id,{success:true,contentItems:[{type:'inputText',
    text:JSON.stringify({result:{status:'completed',steps:['PRIVATE']}})}]});
}

test('tactical load receipts survive five retirements without reviving old activity',async t=>{
  const {c,root,inspect,raw,seen,sent}=await fixture(t);
  const role='tactics';
  c.captureLastEndedContext=()=>{}; // No save export or actual game processes in the fixture.
  c.computerUse={lifecycle:{}};
  c.createSessionSupervisor();
  c.operator.retireGameHost=async function({transport}){
    assert.equal(transport,this.transport);this.transport=null;
  };
  for(let i=0;i<5;i++){
    const episodeId='episode-'+i,call='load-'+i;
    Object.assign(c.session,{phase:'playing',episodeId,runRef:'run',actionsAllowed:true});
    c.runRef='run';
    const preparation=c.nativeGamePreparation={runRoot:join(root,episodeId)};
    const transport=c.operator.transport={async sessionControl({phase}){
      assert.equal(phase,'end');return {status:'ended'};
    }};
    c.currentGameEvidence={preparation,transport,runRef:c.runRef,
      evidence:{completion:Promise.resolve({nextCleanup:join(root,'cleanup.json'),proof:{worker_exit:{}}})}};
    raw(exec(call,'await requestLoad()'),role);
    const retiring=c.endGameEpisode({reason:'load_save'});
    if(i%2===0)raw(output(call,'completed'),role);
    await retiring;
    c.activity.episode(c.session.episodeId='episode-'+(i+1));
    if(i%2===1)raw(output(call,'completed'),role);
    assert.equal((await inspect('current',{role})).status,'empty');
  }
  const {entries}=await inspect('list',{role,view:'calls'});
  assert.equal(entries.length,5);
  const details=[];
  for(const {id} of entries){
    const {entry}=await inspect('get',{role,id});
    details.push([entry.episode_id,entry.detail]);
    assert.equal(entry.source,'await requestLoad()');
  }
  assert.deepEqual(details,Array.from({length:5},(_,i)=>['episode-'+(4-i),'completed']));
  assert.doesNotMatch(JSON.stringify(seen),/PRIVATE|requestLoad/);
  assert.deepEqual(sent,[]);
});

test('a single running cell retains two foreground and three background chains across wait',async t=>{
  const {c,raw,inspect,published,log,sent}=await fixture(t);
  raw(exec('outer'));
  action(c,1)();action(c,2)();
  raw(output('outer','running with cell ID g3:266'));
  raw(wait('w','g3:266'));
  action(c,3)();action(c,4)();action(c,5)();
  raw(output('w','completed','function_call_output'));
  const {entries}=await inspect('list',{view:'calls'});
  const {entry}=await inspect('get',{id:entries[0].id});
  assert.equal(entry.detail,'completed');
  assert.equal(entry.op,'action_chain completed ×5');
  assert.doesNotMatch(JSON.stringify({entry,published,log}),/PRIVATE/);
  assert.deepEqual(sent,[]);
});

test('yield, nested waits and concurrent calls require unambiguous identities',async t=>{
  const {c,raw,inspect}=await fixture(t);
  raw(exec('a','first()'));
  raw(output('a','running with cell ID g3:1'));
  action(c,0,'call_direct')(); // No indication this came from Code Mode.
  action(c,1)(); // Still running even before wait starts.
  raw(exec('b','second()'));
  action(c,2)(); // No parent ID and two possible callers.
  raw(output('b','running with cell ID g3:2'));
  raw(wait('unknown','g9:1'));raw(output('unknown','failed','function_call_output'));
  raw(wait('w1','g3:1'));
  action(c,3)(); // A wait is not evidence of which script made the request.
  raw(output('w1','running with cell ID g3:1','function_call_output'));
  raw(wait('w2','g3:2'));
  raw(output('w2','failed','function_call_output'));
  raw(output('w2','completed','function_call_output'));
  raw(output('a','completed','function_call_output')); // Wrong kind: not a wait.
  const nested='exec-'+randomUUID();
  action(c,4,nested)();action(c,5,nested)(); // Same request served from cache.
  raw(wait('w3','g3:1'));raw(output('w3','completed','function_call_output'));
  const {entries}=await inspect('list',{view:'calls'});
  const b=(await inspect('get',{id:entries[0].id})).entry;
  const a=(await inspect('get',{id:entries[1].id})).entry;
  assert.deepEqual([b.detail,b.op],['failed','']);
  assert.deepEqual([a.detail,a.op],['completed','action_chain completed ×2']);
});

test('a late wait updates its original call only, with role, turn and current display isolated',async t=>{
  const {c,raw,emit,inspect}=await fixture(t);
  raw(exec('same','old()'));raw(output('same','running with cell ID g2:2'));
  raw(wait('w','g2:2'));
  c.activity.reset();
  emit('operator','turn/completed',{turn:{id:'operator-turn',status:'completed'}});
  emit('operator','turn/started',{turn:{id:'new-turn'}});
  const fresh=item=>emit('operator','rawResponseItem/completed',{item,turnId:'new-turn'});
  fresh(exec('same','newer()'));
  raw(output('w','failed','function_call_output'),'tactics');
  fresh(output('w','failed','function_call_output'));
  raw(output('w','completed','function_call_output'));
  raw(output('w','failed','function_call_output'));
  assert.equal((await inspect('current')).entry.source,'newer()');
  fresh(output('same','failed'));
  const {entries}=await inspect('list',{view:'calls'});
  assert.equal((await inspect('get',{id:entries[1].id})).entry.detail,'completed');
  assert.equal((await inspect('get',{id:entries[0].id})).entry.detail,'failed');
  assert.equal((await inspect('get',{role:'tactics',id:entries[1].id})).status,'rejected');
});

test('an in-flight tool crossing a reset stays with its old call and never changes a newer cell',async t=>{
  const {c,raw,inspect}=await fixture(t);
  raw(exec('old','old()'));
  const finish=action(c,1);
  c.activity.reset();
  raw(exec('old','old()')); // delayed duplicate must not become current again
  assert.equal((await inspect('current')).status,'empty');
  raw(exec('new','newer()'));
  finish();
  assert.equal((await inspect('current')).entry.op,'');
  raw(output('old','completed'));
  raw(output('old','failed'));
  action(c,2)();
  raw(output('new','completed'));
  const {entries}=await inspect('list',{view:'calls'});
  assert.equal(entries.length,2);
  for(const {id} of entries){
    const {entry}=await inspect('get',{id});
    assert.deepEqual([entry.detail,entry.op],['completed','action_chain completed']);
  }
});

test('a stale wait cannot claim another cell sharing a label or write through a replaced binding',async t=>{
  const {c,raw,inspect}=await fixture(t);
  for(const key of ['first','second']){
    raw(exec(key));raw(output(key,'running with cell ID a:7'));
  }
  raw(wait('ambiguous','a:7'));raw(output('ambiguous','completed','function_call_output'));
  raw(wait('wrong-kind',['a:7']));raw(output('wrong-kind','failed','function_call_output'));
  raw(exec('third'));raw(output('third','running with cell ID b:1'));
  raw(wait('rebound','b:1'));
  c.activity.reset();
  c.activity.bind('operator',c.roles.operator.threadId);
  raw(output('rebound','completed','function_call_output'));
  const {entries}=await inspect('list',{view:'calls'});
  assert.equal(entries.length,3);
  for(const {id} of entries)assert.equal((await inspect('get',{id})).entry.detail,'yielded');
});

test('malformed results and stopped activity cannot claim completion or expose private output',async t=>{
  const {c,raw,inspect,seen}=await fixture(t);
  raw(exec('broken'));
  raw({type:'custom_tool_call_output',call_id:'broken',output:[{text:{match:'PRIVATE'}}]});
  raw(exec('paused'));
  raw(output('paused','running with cell ID 2'));
  raw(wait('pending',2));
  const {entries}=await inspect('list',{view:'calls'});
  c.activity.stop();
  raw(output('pending','completed','function_call_output'));
  assert.equal((await inspect('get',{id:entries[0].id})).entry.detail,'yielded');
  assert.equal((await inspect('get',{id:entries[1].id})).entry.detail,undefined);
  assert.doesNotMatch(JSON.stringify(seen),/PRIVATE/);
});

test('a shared response with an ambiguous RPC id cannot assign one role’s data to another',async t=>{
  const {c,raw,inspect}=await fixture(t);
  for(const role of ['tactics','operator']){
    raw(exec('same'),role);
    c.activity.observe(role,{id:101,method:'item/tool/call',params:{threadId:c.roles[role].threadId,
      turnId:role+'-turn',callId:'exec-'+randomUUID(),tool:'scapi_watch',arguments:{}}});
  }
  c.activity.endTool(null,null,101,{success:true,contentItems:[{text:'{"status":"woken"}'}]});
  for(const role of ['tactics','operator']){
    raw(output('same','completed'),role);
    const {entries}=await inspect('list',{role,view:'calls'});
    assert.equal((await inspect('get',{role,id:entries[0].id})).entry.op,'');
  }
});

test('a paired player can browse history before starting roles without starting any thread',async t=>{
  const {c,request,sent}=await fixture(t,{initializeOnly:true});
  for(const role of ROLES){
    const list=await request('role_scripts',{role,operation:'list',view:'calls'});
    assert.equal(list.result.status,'ok');
    assert.deepEqual(list.result.entries,[]);
    // Return to the event loop as a paired client would, so the gateway
    // can finish retiring the previous request for this role.
    await new Promise(resolve=>setImmediate(resolve));
    const current=await request('role_scripts',{role,operation:'current'});
    assert.equal(current.ok,true);
    assert.equal(current.result.status,'empty');
  }
  assert.equal(c.activity.roles.size,0);
  assert.deepEqual(sent,[]);
});

test('live phase data is separate per role, does not expose content, and uses no role requests',async t=>{
  const {c,emit,raw,seen,sent,phase}=await fixture(t);
  emit('tactics','item/started',{item:{id:'reason',type:'reasoning',content:['private']}});
  emit('interaction','item/started',{item:{id:'input',type:'userMessage',content:[{type:'text',text:'private'}]}});
  raw({type:'custom_tool_call',name:'exec',call_id:'js',input:'text("private")'});
  await delay(80);
  assert.equal(phase('operator'),'script');
  assert.equal(phase('tactics'),'reasoning');
  assert.equal(phase('interaction'),'receiving');
  assert.doesNotMatch(JSON.stringify(seen),/private|text\(/);
  assert.deepEqual(sent,[]);
  emit('tactics','item/completed',{item:{id:'reason',type:'reasoning'}});
  emit('operator','turn/completed',{turn:{id:'not-current',status:'completed'}});
  await delay(80);
  assert.equal(phase('tactics'),'waiting_model');
  assert.equal(phase('operator'),'script');
  c.activity.reset();await delay(75);
  assert.equal(phase('operator'),'idle');
  emit('operator','item/started',{item:{type:'reasoning',id:'fresh'}});
  await delay(70);assert.equal(phase('operator'),'reasoning');
  assert.ok(seen.every((r,i)=>r.sequence>(seen[i-1]?.sequence??0)&&r.elapsed_ms>=0));
  const count=seen.length;c.activity.stop();await delay(75);
  assert.equal(seen.length,count);
});

test('viewer follows exact script identity, saved function reference and runtime receipt over the gateway',async t=>{
  const {raw,tool,inspect,log,sent,published}=await fixture(t);
  const rev=await tool({operation:'save',name:'square',source:'x=>x*x'});
  const source='const r=await tools.scapi_script({operation:"get",id:"'+rev.id+'"});';
  raw({type:'custom_tool_call',name:'exec',input:source,call_id:'a'});
  const current=await inspect('current');
  assert.equal(current.entry.source,source);
  assert.equal(current.entry.role,'operator');
  await tool({operation:'get',id:rev.id});
  assert.deepEqual((await inspect('current')).entry.dependencies,[rev.id]);
  raw({type:'custom_tool_call_output',call_id:'a',output:'Script running with cell ID 7\nWall time 0s'});
  assert.equal((await inspect('current')).entry.detail,'yielded');
  raw({type:'function_call',name:'wait',call_id:'b',arguments:'{"cell_id":"7"}'});
  raw({type:'function_call_output',call_id:'b',output:[{type:'input_text',text:'Script completed\nWall time 1s\nsecret output'}]});
  assert.equal((await inspect('current')).status,'empty');
  const calls=await inspect('list',{view:'calls'});
  assert.equal(calls.entries.length,1);
  assert.ok(!Object.hasOwn(calls.entries[0],'source'));
  const archived=await inspect('get',{id:calls.entries[0].id});
  assert.equal(archived.entry.source,source);
  assert.deepEqual(archived.entry.dependencies,[rev.id]);
  assert.equal(archived.entry.detail,'completed');
  assert.equal((await inspect('get',{id:rev.id})).entry.source,'x=>x*x');
  assert.equal((await inspect('get',{role:'tactics',id:rev.id})).status,'rejected');
  assert.doesNotMatch(JSON.stringify({log,published,archived}),/secret output/);
  assert.doesNotMatch(JSON.stringify({log,published}),/x=>x\*x/);
  assert.deepEqual(sent,[]);
});

test('viewer pages source without splitting unicode and rejects stale current IDs',async t=>{
  const {inspect,raw}=await fixture(t);
  const source='a'.repeat(131071)+'🚀'+'空'.repeat(160000);
  raw({type:'custom_tool_call',name:'exec',input:source,call_id:'source'});
  const first=await inspect('current');
  let page=first,text=first.entry.source;
  while(page.next_offset){
    page=await inspect('current',{id:first.entry.id,offset:page.next_offset});
    assert.ok(page.entry.source.isWellFormed());text+=page.entry.source;
  }
  assert.equal(text,source);
  raw({type:'custom_tool_call',name:'exec',input:'text(2)',call_id:'second'});
  assert.equal((await inspect('current',{id:first.entry.id,offset:first.next_offset})).status,'stale');
  const {entries}=await inspect('list',{view:'calls'});
  assert.equal(entries.length,2);
  assert.equal((await inspect('get',{id:entries[1].id})).next_offset,first.next_offset);
});

test('paired Desktop viewer cannot save, execute, retire, name files or cross roles',()=>{
  const ok={role:'tactics',operation:'get',id:randomUUID()};
  const check=args=>validateRequest({id:1,op:'role_scripts',args});
  check(ok);
  for(const extra of [{operation:'save'},{operation:'retire'},{operation:'exec'},{path:'elsewhere'},
    {id:'../'},{role:'other'},{offset:-1},{source:'anything'},{mode:'official_standard'}])
    assert.throws(()=>check({...ok,...extra}));
});

test('one script reports nine actual waits without storing model output or request arguments',async t=>{
  const {c,raw,inspect,seen}=await fixture(t);
  raw({type:'custom_tool_call',name:'exec',call_id:'outer',input:'await run()'});
  const threadId=c.roles.operator.threadId;
  for(let id=1;id<=9;id++){
    c.activity.observe('operator',{id,method:'item/tool/call',params:{
      threadId,turnId:'operator-turn',tool:'scapi_action',arguments:{op:'wait_until',purpose:'PRIVATE'}}});
    const result=id===9?{status:'timeout',triggered_by:'timeout'}:{status:'woken',triggered_by:'threat_event'};
    c.activity.endTool('operator',threadId,id,{success:true,contentItems:[{type:'inputText',
      text:JSON.stringify({result,feedback:{value:'PRIVATE'}})}]});
  }
  raw({type:'custom_tool_call_output',call_id:'outer',output:'Script completed\nPRIVATE'});
  const page=await inspect('list',{view:'calls'});
  assert.equal(page.entries.length,1);
  const archived=await inspect('get',{id:page.entries[0].id});
  assert.match(archived.entry.op,/woken \(threat_event\) ×8.*timeout/);
  assert.doesNotMatch(JSON.stringify({archived,seen}),/PRIVATE/);
});

test('sensitive literals are not displayed even on continuation pages',async t=>{
  const {raw,inspect}=await fixture(t);
  raw({type:'custom_tool_call',name:'exec',input:'const password="example-only";',call_id:'private'});
  const denied=await inspect('current');
  assert.equal(denied.reason,'private_content');
  const page=await inspect('list',{view:'calls'});
  const old=await inspect('get',{id:page.entries[0].id,offset:10});
  assert.equal(old.reason,'private_content');
  assert.doesNotMatch(JSON.stringify({old,denied,page}),/example-only/);
});

test('the three script viewers can request their own pages concurrently',async t=>{
  const {request}=await fixture(t);
  const pages=await Promise.all(ROLES.map(role=>request('role_scripts',{role,operation:'list',view:'calls'})));
  assert.equal(pages.filter(page=>page.ok&&page.result.status==='ok').length,3);
});

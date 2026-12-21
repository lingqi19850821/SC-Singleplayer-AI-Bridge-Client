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
  return {c,emit,raw,tool,inspect,seen,sent,published,log,phase,request};
}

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

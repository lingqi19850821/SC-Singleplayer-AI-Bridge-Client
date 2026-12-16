import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ThreeRoleClient} from '../coordinator.mjs';
import {attachGateway,validateRequest} from '../gateway.mjs';
import {ROLES} from '../protocol.mjs';

const model=name=>({model:name,supportedReasoningEfforts:['medium','high']});
const metadata=(slug,base=272000,max=872000)=>({slug,context_window:base,max_context_window:max,
  effective_context_window_percent:95,supports_experimental_context:false});
const choices=(...expanded)=>Object.fromEntries(ROLES.map(role=>[role,
  {model:'alpha',effort:'medium',...(expanded.includes(role)?{use_max_context:true}:{})}]));

// Only the app-server is simulated. Run the actual gateway, role constructors,
// model/effort verification, driver adoption, rotation and event projection.
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'SCAPI 窗口 '));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const starts=[],updates=[],events=[],records=[];
  const rpc={async request(method,params){
    if(method==='model/list')return params.cursor?
      {data:[model('beta'),model('flat'),model('missing'),model('gpt-6-sol')]}:
      {data:[model('alpha'),{...model('hidden'),hidden:true},
        {...model('new-model'),contextWindow:100000,maxContextWindow:1000000,effectiveContextWindowPercent:90}],
      nextCursor:'two'};
    if(method==='thread/settings/update'){updates.push(params);return {};}
    if(method==='thread/start'){
      starts.push(params);
      return {thread:{id:'thread-'+starts.length},model:params.model,
        reasoningEffort:params.config.model_reasoning_effort,instructionSources:[]};
    }
    if(method==='turn/interrupt')return {};
    assert.fail(method);
  }};
  const client=new ThreeRoleClient({rpc,saveContextDir:dir,saveDir:null,
    store:{async append(type,data){records.push({type,...data});}}});
  Object.assign(client,{initialized:true,loggedIn:true,knowledgeMode:'isolated_scope',runtimeHome:dir,workspace:dir});
  const peer=new EventEmitter();
  peer.send=value=>events.push(value);
  const gateway=attachGateway(peer,{client});
  t.after(()=>gateway.detach());
  let sequence=0;
  async function send(op,args={}){
    const id=++sequence;
    peer.emit('message',{id,op,args});
    await Promise.all([...gateway.pending]);
    const result=events.find(row=>row.id===id);
    assert.equal(result?.ok,true,JSON.stringify(result?.error));
    return result.result;
  }
  const cache=json=>writeFile(join(dir,'models_cache.json'),json);
  await cache(JSON.stringify({identity:'private',models:[metadata('alpha'),metadata('beta',500000),
    metadata('flat',500000,500000),metadata('hidden'),metadata('not-in-list'),metadata('new-model')]}));
  const usage=(threadId,actual,turnId='turn-1')=>client.receive({method:'thread/tokenUsage/updated',
    params:{threadId,turnId,tokenUsage:{modelContextWindow:actual}}});
  return {client,starts,updates,records,events,send,cache,usage};
}

test('model list supplements exact visible slugs only, including new models and fresh RPC metadata',async t=>{
  const {send,cache}=await fixture(t);
  const {data}=await send('models');
  assert.deepEqual(data.map(r=>r.model),['alpha','new-model','beta','flat','missing']);
  assert.deepEqual(data.map(r=>r.contextWindowRange),[
    {base:272000,max:872000,effective:828400},{base:100000,max:1000000,effective:900000},
    {base:500000,max:872000,effective:828400},null,null]);
  assert.doesNotMatch(JSON.stringify(data),/private|supports_experimental_context/);
  await cache(JSON.stringify({models:[metadata('alpha',272000,999999)]}));
  assert.deepEqual((await send('models')).data[0].contextWindowRange,{base:272000,max:999999,effective:949999});
});

test('bad or missing metadata never grants expansion or blocks legacy thread creation',async t=>{
  const {client,cache,send,starts}=await fixture(t);
  for(const invalid of ['{', '{"models":null}',...[
    [metadata('alpha'),metadata('alpha')],[metadata('alpha',500000,100000)],
    [metadata('alpha',-1)],[metadata('alpha',1,Number.MAX_SAFE_INTEGER+1)],
    [metadata('alpha',1,'872000')],[metadata('alpha',1,8.5)]
  ].map(models=>JSON.stringify({models}))]){
    await cache(invalid);
    assert.equal((await send('models')).data[0].contextWindowRange,null);
    await assert.rejects(client.startRoles({selections:choices('operator')}),/maximum context unavailable/);
    assert.equal(starts.length,0);
  }
  client.runtimeHome=undefined;
  await send('models');
  const selections=choices();
  selections.interaction.use_max_context=false;
  await send('start_roles',{selections});
  assert.equal(starts.length,3);
  for(const {config} of starts)assert.equal('model_context_window' in config,false);
});

test('the wire accepts only an optional boolean on creation and never arbitrary window or config values',()=>{
  for(const payload of [{use_max_context:1},{use_max_context:'false'},{use_max_context:null},
    {model_context_window:872000},{config:{}},{contextWindowRange:{max:1}}]){
    const selections=choices();
    Object.assign(selections.operator,payload);
    assert.throws(()=>validateRequest({id:1,op:'start_roles',args:{selections}}));
  }
  assert.throws(()=>validateRequest({id:2,op:'set_selection',args:{role:'operator',...choices('operator').operator}}));
});

test('each role independently opts in, even with identical model names, with Codex compaction defaults',async t=>{
  for(const role of ROLES){
    const {send,starts,client}=await fixture(t);
    await send('models');
    const {roles}=await send('start_roles',{selections:choices(role)});
    for(const name of ROLES){
      const config=starts[ROLES.indexOf(name)].config;
      assert.equal(config.model_context_window,name===role?872000:undefined);
      assert.equal('model_auto_compact_token_limit' in config,false);
      assert.equal(config.model_reasoning_effort,'medium');
      assert.equal(roles[name].context?.status,name===role?'pending':undefined);
    }
    assert.equal(client.modelLock.locked,false);
  }
});

test('only a current token usage receipt confirms effective size, with deduplication and mismatch reporting',async t=>{
  const {send,client,usage,records,events}=await fixture(t);
  await send('models');
  const {roles}=await send('start_roles',{selections:choices('tactics','operator')});
  const id=roles.tactics.thread_id;
  const receipts=()=>records.filter(row=>row.type==='role_context');
  for(const size of [null,0,-1,Infinity,'828400',undefined])usage(id,size);
  usage('unknown',828400);
  usage(roles.interaction.thread_id,828400);
  assert.equal(receipts().length,0);
  usage(id,258400);
  assert.deepEqual(client.status().tactics.context,{status:'mismatch',requested:872000,actual:258400,expected:828400});
  usage(id,828400);
  usage(id,828400);
  client.receive({method:'turn/started',params:{threadId:id,turn:{id:'turn-2'}}});
  usage(id,258400,'turn-1');
  assert.equal(receipts().length,2);
  assert.equal(events.filter(row=>row.event==='role_context').at(-1).context.status,'confirmed');
  assert.equal(client.status().operator.context.status,'pending');
  client.stopped=true;
  usage(id,258400,'turn-2');
  assert.equal(receipts().length,2);
});

test('locked windows survive rotation, reject stale receipts and do not affect the continuing interaction',async t=>{
  const {send,client,usage,starts}=await fixture(t);
  await send('models');
  const selections=choices(...ROLES);
  selections.operator.model='new-model';
  const {roles}=await send('start_roles',{selections});
  for(const name of ROLES)usage(roles[name].thread_id,roles[name].context.expected);
  client.modelLock={locked:true,phase:'playing'};
  await assert.rejects(client.setSelection({role:'operator',model:'beta',effort:'medium'}),/locked/);
  const fresh=await client.rotateGameplayThreads();
  assert.deepEqual(starts.slice(-2).map(s=>s.config.model_context_window),[872000,1000000]);
  usage(roles.operator.thread_id,900000);
  usage(roles.tactics.thread_id,828400);
  assert.equal(client.status().interaction.context.status,'confirmed');
  assert.equal(client.status().operator.context.status,'pending');
  assert.equal(client.status().tactics.context.status,'pending');
  usage(fresh.operator_thread_id,900000);
  assert.equal(client.status().operator.context.status,'confirmed');
});

test('unknown headroom cannot claim confirmation or consume duplicate driver notifications',async t=>{
  const {send,client,cache,usage,events}=await fixture(t);
  await cache(JSON.stringify({models:[{slug:'alpha',context_window:272000,max_context_window:872000}]}));
  await send('models');
  const {roles}=await send('start_roles',{selections:choices('operator')});
  const notifications=[];
  client.operator.on('notification',message=>notifications.push(message.method));
  for(let i=0;i<3;i++)usage(roles.operator.thread_id,828400);
  assert.deepEqual(client.status().operator.context,{status:'reported',requested:872000,expected:null,actual:828400});
  assert.equal(events.filter(row=>row.event==='role_context'&&row.context.actual).length,1);
  assert.equal(notifications.filter(method=>method==='thread/tokenUsage/updated').length,3);
});

test('settings updates keep a fixed thread window without leaking config or stale confirmation',async t=>{
  const {send,client,updates,usage}=await fixture(t);
  await send('models');
  const {roles}=await send('start_roles',{selections:choices('tactics')});
  const threadId=roles.tactics.thread_id;
  usage(threadId,828400);
  const edit={role:'tactics',model:'alpha',effort:'high'};
  await send('set_selection',edit);
  assert.equal(client.status().tactics.context.status,'confirmed');
  await send('set_selection',{...edit,model:'beta'});
  usage(threadId,828400);
  assert.equal(client.status().tactics.context.status,'pending');
  client.receive({method:'turn/started',params:{threadId,turn:{id:'new-turn'}}});
  usage(threadId,828400,'new-turn');
  assert.equal(client.status().tactics.context.status,'confirmed');
  await assert.rejects(client.setSelection({...edit,model:'new-model'}),/new session/);
  await assert.rejects(client.setSelection({...edit,model:'flat'}),/new session/);
  assert.deepEqual(updates,['alpha','beta'].map(model=>({threadId,model,effort:'high'})));
  await send('set_selection',{...edit,role:'interaction',model:'flat'});
  assert.equal(client.status().interaction.context,undefined);
});

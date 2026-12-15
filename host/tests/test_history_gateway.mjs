import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,rm,writeFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SessionClient} from '../session_client.mjs';
import {attachGateway,validateRequest} from '../gateway.mjs';
import {ThreeRoleClient} from '../coordinator.mjs';
import {ISOLATED_CONFIG} from '../protocol.mjs';
import {HistoryStore} from '../history.mjs';
import {HISTORY_PROFILE} from '../history_profile.mjs';

const receipt={status:'stopped',runtime_cleanup_verified:true,persistence:{status:'skipped',warnings:[]}};
const native={code:0,signal:null,native_cleanup_status:'cleaned',native_cleanup_verified:true,native_cleanup:{fully_withdrawn:true}};

async function fixture(t,{result=receipt,overrides={},runtimeOptions={},useNative=false,store=null}={}){
  const root=await mkdtemp(join(tmpdir(),'scapi-history-gateway-'));
  const history=store??new HistoryStore({root,profile:HISTORY_PROFILE});
  const createClient=()=>Object.assign(new EventEmitter(),{
    async initialize(){
      this.runtimeRoot=join(root,'prototype',randomUUID());
      for(const part of ['logs','workspace','codex-home','cu_captures'])
        await mkdir(join(this.runtimeRoot,part),{recursive:true});
      this.png=join(this.runtimeRoot,'cu_captures','capture-20261214T053444_515001Z.png');
      await writeFile(this.png,Buffer.alloc(1024*1024,1));
      this.initialized=true;
      return {runtime_dir:this.runtimeRoot};
    },
    stop(){this.stopped=true;return this.stopTask??=Promise.resolve(result);},
    async close(){await this.stop();return {status:'closed'};},
    ...(useNative?{runRef:'run',nativeCleanupExit:native}:{}),...overrides
  });
  const broker=new SessionClient({createClient,history});
  const peer=new EventEmitter(),waiting=new Map();
  peer.send=value=>waiting.get(value.id)?.(value);
  const gateway=attachGateway(peer,{client:broker});
  let id=0;
  function request(op,args={}){
    return new Promise(resolve=>{
      const next=++id;
      waiting.set(next,value=>{waiting.delete(next);resolve(value);});
      peer.emit('message',{id:next,op,args});
    });
  }
  t.after(async()=>{
    gateway.detach();
    await broker.historyMaintenance;
    await rm(root,{recursive:true,force:true});
  });
  assert.equal((await request('history_status')).ok,false);
  await broker.initialize(runtimeOptions);
  await broker.historyMaintenance;
  return {broker,history,gateway,request,c:broker.current};
}

test('only the paired controller can set numeric retention and confirm an exact preview without paths',()=>{
  const token=randomUUID();
  for(const [op,args] of [
    ['history_status',{path:'x'}],['history_status',{profile:'test'}],
    ['history_configure',{enabled:true,limit_mib:0}],['history_configure',{enabled:1,limit_mib:4}],
    ['history_configure',{enabled:true,limit_mib:0.25}],['history_configure',{enabled:true,limit_mib:1048577}],
    ['history_configure',{enabled:true,limit_mib:4,root:'x'}],['history_clear',{preview_token:'../'}],
    ['history_clear',{preview_token:token,path:'x'}],['history_clear',{}]
  ])assert.throws(()=>validateRequest({id:1,op,args}));
  assert.doesNotThrow(()=>validateRequest({id:1,op:'history_clear',args:{preview_token:token}}));
});

test('paired settings stay usable after Stop, old UI proofs cannot authorize a new session',async t=>{
  const {broker,c,request}=await fixture(t,{useNative:true});
  const first=(await request('history_status')).result;
  assert.equal(first.enabled,true);
  assert.equal(first.limit_mib,1024);
  assert.equal(first.eligible_count,0);
  const off=await request('history_configure',{enabled:false,limit_mib:1});
  assert.equal(off.result.enabled,false);
  assert.equal((await request('stop')).result.status,'stopped');
  const stopped=(await request('history_status')).result;
  assert.equal(stopped.eligible_count,0);
  assert.equal((await request('restart_session')).result.status,'session_reset');
  await broker.historyMaintenance;
  await stat(c.png);
  await broker.initialize();
  await broker.historyMaintenance;
  const old=await request('history_clear',{preview_token:stopped.preview_token});
  assert.equal(old.error.code,'history_preview_expired');
  const status=(await request('history_status')).result;
  assert.equal(status.eligible_count,1);
  assert.equal(status.enabled,false);
  assert.ok(status.eligible_bytes>=1024*1024);
  const clear=await request('history_clear',{preview_token:status.preview_token});
  assert.equal(clear.result.deleted_count,1);
  assert.equal((await request('history_clear',{preview_token:status.preview_token})).ok,false);
  await assert.rejects(stat(c.png),{code:'ENOENT'});
  await stat(broker.current.png);
});

test('automatic pass runs only after full verified close, never while the active log could still be read',async t=>{
  const {broker,request,c}=await fixture(t,{useNative:true});
  assert.equal((await request('history_configure',{enabled:true,limit_mib:1})).ok,true);
  await request('stop');
  await stat(c.png);
  assert.equal((await broker.retireSession()).status,'retired');
  await broker.historyMaintenance;
  await assert.rejects(stat(c.png),{code:'ENOENT'});
});

test('unknown runtime, failed CU, missing native proof, unsaved context, warnings or custom roots preserve history',async t=>{
  for(const params of [
    {result:{...receipt,runtime_cleanup_verified:false}},
    {result:{...receipt,status:'stopped_with_warnings'}},
    {result:{...receipt,persistence:{status:'unavailable'}}},
    {overrides:{computerUse:{lifecycle:{async close(){return {state:'unknown'};}}}}},
    {overrides:{runRef:'no-proof'}},
    {overrides:{async close(){throw new Error('no exit');}}},
    {runtimeOptions:{runtime_dir:tmpdir()}}
  ]){
    const {broker,c,history}=await fixture(t,params);
    await broker.retireSession();
    await broker.historyMaintenance;
    assert.equal((await history.status()).eligible_count,0);
    await stat(c.png);
  }
});

test('a pending preview and failed maintenance cannot hold up Stop, withdrawal or reconnect',async t=>{
  const delayed=Promise.withResolvers();
  const store={status:()=>delayed.promise,async autoClean(){throw new Error('disk');},
    async markClosed(){throw new Error('disk');}};
  const {broker,gateway,request}=await fixture(t,{store});
  const slow=request('history_status');
  assert.equal(gateway.pending.size,0);
  const stop=await request('stop');
  assert.equal(stop.result.status,'stopped');
  assert.equal((await broker.retireSession({pending:[...gateway.pending]})).status,'retired');
  await broker.historyMaintenance;
  assert.equal(broker.historyWarning,'history_cleanup_incomplete');
  delayed.resolve({preview_token:randomUUID()});
  await slow;
});

test('real isolated coordinator and EventStore cannot be reclaimed until session retirement',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'scapi-history-client-'));
  const saved=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=temp;
  t.after(async()=>{
    if(saved===undefined)delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA=saved;
    await rm(temp,{recursive:true,force:true});
  });
  const config={};
  for(const [key,value] of Object.entries(ISOLATED_CONFIG)){
    const parts=key.split('.'),last=parts.pop();
    parts.reduce((p,k)=>p[k]??={},config)[last]=value;
  }
  const rpc=Object.assign(new EventEmitter(),{
    async initialize(){},
    async request(method){
      if(method==='config/read')return {config,layers:[]};
      if(method==='account/read')return {account:null};
      assert.fail(method);
    }
  });
  const history=new HistoryStore({root:join(temp,'SCAPI'),profile:'test'});
  const broker=new SessionClient({history,createClient:()=>new ThreeRoleClient({rpc})});
  const {log}=await broker.initialize();
  await broker.historyMaintenance;
  await broker.current.record('test_event',{});
  assert.equal((await broker.historyStatus()).eligible_count,0);
  assert.equal((await broker.stop()).status,'stopped');
  assert.equal((await broker.historyStatus()).eligible_count,0);
  assert.equal((await broker.retireSession()).status,'retired');
  await broker.historyMaintenance;
  const info=await history.status();
  assert.equal(info.enabled,false);
  assert.equal(info.eligible_count,1);
  assert.ok(info.eligible_bytes>0);
  await stat(log);
  await history.clear({preview_token:info.preview_token});
  await assert.rejects(stat(log),{code:'ENOENT'});
});

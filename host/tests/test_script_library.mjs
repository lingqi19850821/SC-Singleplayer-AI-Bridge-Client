// Real coordinator, role prompts, RPC dispatch and disk storage. No game or model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm,writeFile,symlink,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {ThreeRoleClient} from '../coordinator.mjs';
import {ROLES,roleTools,GAME_ACTIONS} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

async function sandbox(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'SCAPI 脚本 ')));
  const clients=[];
  t.after(async()=>{
    for(const c of clients)await c.scripts.close();
    await rm(root,{recursive:true,force:true});
  });
  async function start(model='first',mode='official_standard'){
    const starts=[],events=[],pending=new Map();
    const rpc={
      async request(method,params){
        if(method==='thread/start'){
          starts.push(params);
          return {thread:{id:randomUUID()},model:params.model,
            reasoningEffort:params.config.model_reasoning_effort,instructionSources:[]};
        }
        if(method==='thread/settings/update'||method==='turn/interrupt')return {};
        assert.fail('Unexpected role RPC: '+method);
      },
      respond(id,result){
        const resolve=pending.get(id);
        assert.ok(resolve);
        pending.delete(id);
        resolve(JSON.parse(result.contentItems[0].text));
      },
    };
    const store={append:async(type,data)=>events.push({type,data}),async close(){}};
    const c=new ThreeRoleClient({rpc,store,scriptStateRoot:root,saveDir:null,
      sharedExperienceDir:join(root,'notes'),saveContextDir:join(root,'contexts')});
    clients.push(c);
    c.on('event',e=>events.push(e));
    c.initialized=c.loggedIn=true;
    c.knowledgeMode=mode;
    c.catalog=new Map(['first','second'].map(m=>[m,{supportedReasoningEfforts:['high','medium']}]));
    await c.startRoles({selections:Object.fromEntries(ROLES.map(role=>[role,{model,effort:'high'}]))});
    assert.equal(c.scripts.worker,undefined);
    const binding=role=>({threadId:c.roles[role].threadId,turnId:role+'-turn'});
    function begin(role,turnId=role+'-turn'){
      const p={...binding(role),turnId};
      c.receive({method:'turn/started',params:{threadId:p.threadId,turn:{id:p.turnId}}});
    }
    for(const role of ROLES)begin(role);
    const tool=(role,args,more={})=>new Promise(resolve=>{
      const id=randomUUID();pending.set(id,resolve);
      c.receive({method:'item/tool/call',id,params:{...binding(role),callId:id,
        tool:'scapi_script',arguments:args,...more}});
    });
    const raw=(role,item,more={})=>c.receive({method:'rawResponseItem/completed',
      params:{...binding(role),item,...more}});
    return {c,tool,raw,starts,events,begin,binding};
  }
  return {root,start};
}
const save=(source,extra={})=>({operation:'save',name:'distance',source,...extra});
const get=id=>({operation:'get',id});
const list=(extra={})=>({operation:'list',...extra});
const retire=id=>({operation:'retire',id});
const code='(x,y)=>Math.hypot(x,y)';

test('all three startup requests advertise the same optional library, with no readiness step',async t=>{
  const {root,start}=await sandbox(t);
  const {c,starts}=await start();
  assert.equal(starts.length,3);
  for(const [i,role] of ROLES.entries()){
    const req=starts[i];
    assert.deepEqual(req.dynamicTools,roleTools(role));
    const tool=req.dynamicTools.filter(t=>t.name==='scapi_script');
    assert.equal(tool.length,1);
    assert.ok(req.experimentalRawEvents);
    assert.equal(req.sandbox,'read-only');
    assert.match(req.baseInstructions,/may write your own JavaScript/i);
    assert.equal(req.baseInstructions.match(/scapi_script/g)?.length,1);
    assert.deepEqual(tool[0].inputSchema.required,['operation']);
    assert.equal(tool[0].inputSchema.additionalProperties,false);
    assert.ok(!['role','model','path','run','execute'].some(k=>k in tool[0].inputSchema.properties));
    assert.equal(req.dynamicTools.some(t=>t.name==='scapi_action'),role==='operator');
  }
  assert.ok(!GAME_ACTIONS.includes('scapi_script'));
  assert.ok(readPlayerReference({mode:'index'}).topics.some(row=>row.id==='script-library'));
  const topic=readPlayerReference({mode:'topic',query:'script-library'});
  assert.equal(topic.status,'ok');
  assert.match(topic.excerpts[0].text,/No library call is needed/);
  assert.equal(c.scripts.worker,undefined);
  assert.ok(!(await readdir(root)).includes('script-library'));
});

test('per-role scripts survive gameplay thread rotation and a fresh controller with another model',async t=>{
  const {start}=await sandbox(t);
  const a=await start();
  const ids={};
  for(const role of ROLES){
    const v=await a.tool(role,save(code+' // '+role));
    assert.equal(v.status,'saved');
    ids[role]=v.id;
  }
  const old=a.binding('operator');
  await a.c.rotateGameplayThreads();
  a.begin('tactics');a.begin('operator');
  assert.notEqual(old.threadId,a.binding('operator').threadId);
  assert.equal((await a.tool('operator',get(ids.operator),old)).reason,'unbound_request');
  for(const role of ROLES)assert.equal((await a.tool(role,get(ids[role]))).entry.source,code+' // '+role);
  await a.c.scripts.close();
  const b=await start('second');
  for(const role of ROLES){
    const index=await b.tool(role,list());
    assert.equal(index.entries.length,1);
    const original=index.entries[0];
    assert.equal(original.model,'first');
    assert.equal(original.effort,'high');
    assert.equal(original.session_id,a.c.scripts.session);
    assert.ok(!Object.hasOwn(original,'source'));
    for(const other of ROLES.filter(r=>r!==role)){
      assert.equal((await b.tool(role,get(ids[other]))).reason,'script_not_found');
      assert.equal((await b.tool(role,retire(ids[other]))).status,'rejected');
      assert.deepEqual((await b.tool(role,list({query:other}))).entries,[]);
      assert.equal((await b.tool(role,save(code,{name:'dep',dependencies:[ids[other]]}))).reason,
        'script_dependency_not_found');
    }
    const update=await b.tool(role,save(code,{base_id:original.id,description:'second revision'}));
    assert.equal(update.version,2);
    assert.equal((await b.tool(role,get(update.id))).entry.model,'second');
    assert.equal((await b.tool(role,get(original.id))).entry.source,code+' // '+role);
    assert.equal((await b.tool(role,save(code,{base_id:original.id}))).reason,'script_version_conflict');
  }
});

test('pinned dependencies, retirement, Unicode source and stable keyset pagination',async t=>{
  const {start}=await sandbox(t);
  const {tool}=await start(),op=args=>tool('operator',args);
  const source='()=>"引用 文本"\n'+'// x'.repeat(20000);
  const base=await op(save(source));
  const other=await op(save(code,{name:'helper',dependencies:[base.id]}));
  assert.deepEqual((await op(get(other.id))).entry.dependencies,[base.id]);
  const page=await op(list({limit:1}));
  assert.equal(page.entries[0].id,other.id);
  assert.equal(page.next_cursor,other.id);
  await op(save(code,{name:'later'}));
  assert.deepEqual((await op(list({limit:1,cursor:page.next_cursor}))).entries.map(e=>e.id),[base.id]);
  assert.equal((await op(retire(base.id))).status,'retired');
  assert.equal((await op(list({query:'引用'}))).entries.length,0);
  assert.equal((await op(list({query:'引用',view:'versions'}))).entries[0].retired,true);
  assert.equal((await op(get(base.id))).entry.source,source);
  assert.equal((await op(save(code,{base_id:base.id}))).version,2);
});

test('archives only submitted exec source by bound role, never executes or broadcasts it',async t=>{
  const {start}=await sandbox(t);
  const {c,raw,tool,events}=await start();
  const source='throw new Error("not a Host command")';
  const item={type:'custom_tool_call',call_id:'one',name:'exec',input:source};
  for(const role of ROLES){
    for(const part of [{...item,type:'message'},{...item,type:'function_call',arguments:'private'},
      {...item,type:'custom_tool_call_output'},{...item,name:'wait'},{...item,namespace:'other'}])
      raw(role,part);
    raw(role,item,{turnId:'stale'});
    assert.deepEqual((await tool(role,list({view:'calls'}))).entries,[]);
    raw(role,item);raw(role,item);
    raw(role,{...item,input:'changed'});
    raw(role,{...item,namespace:'functions',call_id:'two'});
    const results=await tool(role,list({view:'calls',session_id:c.scripts.session}));
    assert.equal(results.entries.length,2);
    for(const v of results.entries){
      assert.equal(v.kind,'call');
      assert.equal((await tool(role,get(v.id))).entry.source,source);
      assert.equal((await tool(role,retire(v.id))).status,'rejected');
      for(const r of ROLES.filter(r=>r!==role))assert.equal((await tool(r,get(v.id))).reason,'script_not_found');
    }
    assert.deepEqual((await tool(role,list())).entries,[]);
  }
  assert.equal(c.actionSeq,0);
  assert.ok(!JSON.stringify(events).includes(source));
});

test('invalid role, identity, paths and storage operations fail without expanding tool permissions',async t=>{
  const {start}=await sandbox(t);
  const a=await start();
  const op=(args,extra)=>a.tool('operator',args,extra);
  for(const bad of [{operation:'run'},save(code,{role:'tactics'}),save(' '),save(code,{model:'bad'}),
      save(code,{path:'..'}),get('../../other'),list({view:'all'}),list({limit:0}),
      list({limit:65}),list({cursor:'unknown'}),save(code,{dependencies:['no']})]){
    assert.equal((await op(bad)).status,'rejected');
  }
  assert.equal((await op(save(code),{turnId:'stale'})).reason,'stale_script_binding');
  const one=await op(save(code),{callId:'repeated'});
  assert.equal((await op(save(code),{callId:'repeated'})).id,one.id);
  assert.equal((await op(save('other'),{callId:'repeated'})).reason,'script_call_conflict');
  assert.equal((await a.tool('tactics',{}, {tool:'scapi_action'})).reason,'role_tool_not_allowed');
  a.c.stopped=true;
  assert.equal((await op(get(one.id))).status,'rejected');
});

test('isolation and an in-flight mode change never return official scripts',async t=>{
  const {start}=await sandbox(t);
  const a=await start();
  const v=await a.tool('interaction',save(code));
  const race=a.tool('interaction',get(v.id));
  a.c.setKnowledgeMode({mode:'isolated_scope'});
  assert.equal((await race).reason,'stale_script_binding');
  assert.equal((await a.tool('interaction',save('late'))).reason,'stale_script_binding');
  a.raw('interaction',{type:'custom_tool_call',name:'exec',call_id:'old',input:'old mode'});
  a.begin('interaction','new');
  const fresh=args=>a.tool('interaction',args,{turnId:'new'});
  assert.deepEqual((await fresh(list())).entries,[]);
  assert.deepEqual((await fresh(list({view:'calls'}))).entries,[]);
  assert.equal((await fresh(get(v.id))).reason,'script_not_found');
  const local=await fresh(save('local'));
  assert.equal(local.status,'saved');
  const b=await start('second','isolated_scope');
  assert.equal((await b.tool('interaction',get(local.id))).reason,'script_not_found');
  assert.deepEqual((await b.tool('interaction',list())).entries,[]);
  const c=await start();
  assert.equal((await c.tool('interaction',get(v.id))).entry.source,code);
});

test('a broken optional store leaves normal thread creation and manual access available',async t=>{
  const {root,start}=await sandbox(t);
  await writeFile(join(root,'script-library'),'not a directory');
  const {tool,c,events}=await start();
  assert.equal((await tool('tactics',list())).status,'unavailable');
  assert.equal((await tool('operator',save(code))).status,'unavailable');
  const manual=await tool('tactics',{mode:'index'},{tool:'scapi_reference'});
  assert.equal(manual.status,'ok');
  assert.ok(manual.topics.some(topic=>topic.id==='script-library'));
  assert.ok(!c.stopped);
  assert.equal(events.filter(row=>row.type==='script_store_unavailable').length,1);
  assert.equal((await readFile(join(root,'script-library'),'utf8')),'not a directory');
});

test('a live change of model records the new author without rewriting earlier entries',async t=>{
  const {start}=await sandbox(t);
  const {c,tool,begin}=await start();
  const a=await tool('operator',save(code));
  await c.setSelection({role:'operator',model:'second',effort:'medium'});
  begin('operator','fresh');
  const b=await tool('operator',save(code,{base_id:a.id}),{turnId:'fresh'});
  const {entries}=await tool('operator',list({view:'versions'}),{turnId:'fresh'});
  assert.deepEqual(entries.map(r=>[r.model,r.effort,r.id]),[['second','medium',b.id],['first','high',a.id]]);
});

test('committed saves keep their original scope and receipt during a mode change',async t=>{
  const {start}=await sandbox(t);
  const {c,tool}=await start();
  const pending=tool('tactics',save(code));
  c.setKnowledgeMode({mode:'isolated_scope'});
  const receipt=await pending;
  assert.deepEqual(receipt,{status:'saved',previous_scope:true,automatic_retry:false});
  c.setKnowledgeMode({mode:'official_standard'});
  assert.equal((await tool('tactics',list())).reason,'stale_script_binding');
  const other=await start();
  assert.equal((await other.tool('tactics',list())).entries.length,1);
});

test('a delayed exec result stays in the original mode and terminal receipts cannot regress',async t=>{
  const {start}=await sandbox(t);
  const {c,raw,begin,tool}=await start();
  const role='tactics',mode=c.knowledgeMode;
  const item={type:'custom_tool_call',name:'exec',call_id:'same',input:'first()'};
  const done={type:'custom_tool_call_output',call_id:'same',output:'Script completed\nPRIVATE'};
  raw(role,item);
  c.setKnowledgeMode({mode:'isolated_scope'});
  begin(role,'isolated');
  raw(role,{...item,input:'second()'},{turnId:'isolated'});
  raw(role,done);
  const view=args=>c.roleScripts({role,...args});
  const isolated=(await view(list({view:'calls'}))).entries;
  assert.equal(isolated.length,1);
  assert.equal((await view(get(isolated[0].id))).entry.detail,undefined);
  assert.equal((await view({operation:'current'})).entry.source,'second()');
  raw(role,done,{turnId:'isolated'});
  c.setKnowledgeMode({mode});
  begin(role,'back');
  const {entries}=await view(list({view:'calls'}));
  assert.equal(entries.length,1);
  const id=entries[0].id;
  assert.equal((await view(get(id))).entry.detail,'completed');
  assert.equal((await tool(role,get(id),{turnId:'back'})).entry.detail,undefined);
  for(const detail of ['failed','yielded']){
    await c.scripts.receipt(role,mode,id,detail,[],'');
    assert.equal((await view(get(id))).entry.detail,'completed');
  }
  const other=await start();
  assert.equal((await other.c.scripts.receipt(role,mode,id,'failed',[],'')).status,'rejected');
  assert.equal((await c.scripts.receipt('operator',mode,id,'failed',[],'')).status,'rejected');
  assert.equal((await view(get(id))).entry.detail,'completed');
  assert.equal((await view(get(isolated[0].id))).status,'rejected');
});

test('links cannot redirect the storage of one role into a different directory',async t=>{
  const {root,start}=await sandbox(t);
  const {tool}=await start();
  const saved=await tool('tactics',save(code));
  assert.equal(saved.status,'saved');
  const home=join(root,'script-library');
  await symlink(join(home,'tactics'),join(home,'operator'),process.platform==='win32'?'junction':'dir');
  assert.equal((await tool('operator',get(saved.id))).status,'unavailable');
  assert.equal((await tool('tactics',get(saved.id))).entry.source,code);
});

test('simultaneous revisions from independent clients retain one head and the previous ID',async t=>{
  const {start}=await sandbox(t);
  const a=await start(),b=await start('second');
  const original=await a.tool('operator',save(code));
  const results=await Promise.all([a,b].map(({tool},i)=>
    tool('operator',save(code+' // '+i,{base_id:original.id}))));
  assert.equal(results.filter(r=>r.status==='saved').length,1);
  assert.equal(results.filter(r=>r.reason==='script_version_conflict').length,1);
  assert.equal((await b.tool('operator',get(original.id))).entry.source,code);
});

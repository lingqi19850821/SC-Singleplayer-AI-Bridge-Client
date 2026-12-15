// Exercise the two real helpers against disposable v63 notebooks only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const host=process.env.SCAPI_TEST_HOST_DIR??join(import.meta.dirname,'..');
const {NotebookRetrieval}=await import(pathToFileURL(join(host,'rag_client.mjs')).href);
const python=process.env.SCAPI_TEST_PYTHON;
const api=process.env.SCAPI_TEST_API_ROOT;
const assets=process.env.SCAPI_RAG_RUNTIME;
const search=(query,options={})=>({operation:'search',scope:'global',query,...options});
async function until(condition,ms=15000){
  const start=performance.now();
  while(!condition()&&performance.now()-start<ms)await sleep(15);
  assert.ok(condition(),'expected helper state in '+ms+'ms');
}
function exited(pid){
  try{process.kill(pid,0);return false;}catch(error){return error.code==='ESRCH';}
}

async function fixture(t,options={}){
  assert.ok(api&&python,'Set SCAPI_TEST_API_ROOT and SCAPI_TEST_PYTHON');
  const dir=await mkdtemp(join(tmpdir(),'SCAPI 检索 '));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const shared=join(dir,'shared'),run=join(dir,'run');
  const seed=spawnSync(python,['-B','-X','utf8','-c',String.raw`
import sys,json
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from scapi.experience import ExperienceStore,execute_role_experience
d=Path(sys.argv[2]).resolve(strict=True)
run=d/'run'
(run/'profile').mkdir(parents=True)
(d/'shared').mkdir()
(run/'profile-manifest.json').write_text(json.dumps(dict(profile_id='real',knowledge_mode='official_standard')))
store=ExperienceStore(run/'profile'/'experience-operator.sqlite3',profile_id='real',
                      shared_store=d/'shared'/'operator.sqlite3')
def add(text,**extra):
    args=dict(operation='record',scope='global',content=text)
    args.update(extra)
    row=execute_role_experience(store,role='operator',runtime_run_ref='same',args=args)
    assert row['status']=='recorded',row
    return row['entry_id']
filler='📜 Previous reports were filed. '*30
ids={}
ids['load']=add('Load Game opens a recorded session.')
ids['save']=add(filler+'Select Save Game from the menu.')
ids['multi']=add(filler+'The landing zone has several violet beacons.')
ids['plane']=add(filler+'An airplane carries passengers over a lake.')
ids['repair']=add('Send a mechanic to repair damaged buildings and restore their health.')
ids['other']=add('补给站在右边。')
ids['tags']=add('Choose the second option.',tags=['秘密协议'],applicability='运输船降落时')
ids['revision']=add('initial conclusion')
ids['latest']=add('later evidence',operation='revise',entry_id=ids['revision'])
ids['episode']=add('Local only.',scope='episode')
store.close()
print(json.dumps(ids))
`,api,dir],{encoding:'utf8'});
  assert.equal(seed.status,0,seed.stderr);
  const ids=JSON.parse(seed.stdout);
  const events=[];
  const service=new NotebookRetrieval({assets,...options,onDiagnostic:event=>events.push(event)});
  t.after(()=>service.close());
  const binding={role:'operator',knowledge_mode:'official_standard',python,
    shared_experience_dir:shared,run_root:run,episode_id:'one',generation:1};
  const ready=async()=>{
    service.warm(binding);
    await until(()=>events.filter(e=>e.event==='index_ready').length>=2);
  };
  return {service,binding,events,ready,ids};
}

test('mixed-language distractors, excerpt offsets, empty matches and revision signal',async t=>{
  const {service,binding,ready,ids}=await fixture(t);
  await ready();
  for(const [q,target,fragment] of [
    ['存档','save','Save Game'], ['载入存档','load','Load Game'],
    ['violet landing','multi','violet beacons'], ['用飞机运送乘客越过湖面','plane','airplane'],
    ['如何修复受损建筑？','repair','mechanic'], ['秘密协议','tags','second option'],
    ['What happens when the transport ship lands?','tags','second option'],
    ['密约','tags','second option'],
    ['运输船降落','tags','second option'], ['later evidence','latest','later evidence']
  ]){
    const row=await service.read(binding,search(q));
    assert.equal(row.mode,'hybrid',JSON.stringify(row));
    const hit=row.entries[0];
    assert.equal(hit?.entry_id,ids[target],JSON.stringify({q,entries:row.entries}));
    assert.ok(hit.content.includes(fragment),q+' '+hit.content);
    assert.equal(hit.has_history,target==='latest');
    if(target==='plane'||target==='repair'||q==='密约'||q.startsWith('What happens'))
      assert.equal(hit.lexical_score,0);
    if(['save','load'].includes(target))assert.ok(!row.entries.some(e=>e.entry_id===ids[target==='load'?'save':'load']));
    if(['save','multi','plane'].includes(target)){
      assert.equal(hit.excerpt,true);
      const full=await service.read(binding,{operation:'get',entry_id:hit.entry_id});
      assert.ok(full.entries[0].content.includes(hit.content));
    }
  }
  for(const query of ['如何训练科学球','trigger solar eclipse','qzx78oox','我是一个小狐狸','Where can I build a bunker?']){
    const result=await service.read(binding,search(query));
    assert.equal(result.mode,'hybrid');
    assert.deepEqual(result.entries,[],query+' '+JSON.stringify(result.entries));
    assert.equal(result.has_more,false);
  }
  assert.ok(!JSON.stringify(await service.read(binding,search('local',{scope:'episode'}))).includes('_profile'));
});

test('unchanged entry id and content cannot hide changes to metadata or the real profile',async t=>{
  const {service,binding,ready,events,ids}=await fixture(t);
  await ready();
  const replace=(field,id)=>{
    const command=spawnSync(python,['-B','-X','utf8','-c',String.raw`
from pathlib import Path
import sqlite3,sys,json
run=Path(sys.argv[1])
shared=Path(sys.argv[2])
field,key=sys.argv[3:5]
if field=='profile':
    db=sqlite3.connect(run/'profile'/'experience-operator.sqlite3')
    db.execute("UPDATE experience_entry_v1 SET profile='another' WHERE entry_id=?",(key,))
    (run/'profile-manifest.json').write_text(json.dumps(dict(profile_id='another',knowledge_mode='official_standard')))
else:
    db=sqlite3.connect(shared/'operator.sqlite3')
    item=json.loads(db.execute('SELECT payload FROM experience_entry_v1 WHERE entry_id=?',(key,)).fetchone()[0])
    item[field]=['power failure'] if field=='tags' else '飞机受损时'
    body=json.dumps(item,separators=(',',':'),ensure_ascii=False)
    db.execute('UPDATE experience_entry_v1 SET payload=?,payload_bytes=? WHERE entry_id=?',(body,len(body.encode()),key))
db.commit()
db.close()
`,binding.run_root,binding.shared_experience_dir,field,id],{encoding:'utf8'});
    assert.equal(command.status,0,command.stderr);
  };
  for(const [field,id,probe,semantic] of [
    ['tags',ids.tags,'second option','电力中断'],['applicability',ids.tags,'second option','飞机损坏'],
    ['profile',ids.episode,'local','local']
  ]){
    replace(field,id);
    const scope=field==='profile'?'episode':'global';
    const before=events.length;
    const row=await service.read(binding,search(probe,{scope}));
    assert.equal(row.reason,'index_warming');
    assert.equal(row.entries[0].entry_id,id);
    await until(()=>events.slice(before).some(e=>e.event==='index_ready'&&e.scope===scope));
    const refreshed=await service.read(binding,search(semantic,{scope}));
    assert.equal(refreshed.mode,'hybrid');
    assert.equal(refreshed.entries[0]?.entry_id,id,JSON.stringify(refreshed));
    if(field!=='profile')assert.equal(refreshed.entries[0].lexical_score,0);
  }
});

test('lexical-only excerpts use alias and multiple words without an encoder',async t=>{
  const {service,binding}=await fixture(t,{assets:join(tmpdir(),'absent-E5')});
  for(const [query,anchor] of [['存档','Save Game'],['violet landing','violet beacons']]){
    const row=await service.read(binding,search(query));
    assert.equal(row.mode,'lexical');
    assert.ok(row.entries[0].content.includes(anchor));
    assert.equal(row.entries.length,1);
  }
  const none=await service.read(binding,search('Where is the nearest volcano?'));
  assert.deepEqual(none.entries,[]);
  assert.equal(none.degraded,true);
});

test('one timed out call does not retire another role or its reader',async t=>{
  const {service,binding,ids}=await fixture(t,{deadlineMs:1});
  const slow=service.read({...binding,role:'interaction'},search('test'));
  const worker=service.worker;
  service.deadlineMs=3000;
  const other=service.read(binding,{operation:'get',entry_id:ids.repair});
  assert.equal((await slow).reason,'retrieval_timeout');
  assert.equal((await other).entries?.[0].entry_id,ids.repair);
  assert.equal(service.worker,worker);
  await sleep(100);
  assert.equal((await service.read(binding,search('repair'))).entries[0].entry_id,ids.repair);
});

test('cancel in flight while SQLite is locked, keep the reader for other roles and late replies',async t=>{
  const {service,binding,events,ids}=await fixture(t,{assets:join(tmpdir(),'absent-E5')});
  const read={operation:'get',scope:'global',entry_id:ids.repair};
  assert.equal((await service.read(binding,read)).entries[0].entry_id,ids.repair);
  const lock=spawn(python,['-B','-u','-c',String.raw`
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.execute("BEGIN EXCLUSIVE")
print("locked")
sys.stdin.readline()
db.rollback()
db.close()
`,join(binding.shared_experience_dir,'operator.sqlite3')],{windowsHide:true});
  const closed=once(lock,'close');
  try{
    const [ack]=await once(lock.stdout,'data');
    assert.equal(ack.toString().trim(),'locked');
    service.deadlineMs=12;
    const slow=service.read(binding,read);
    service.deadlineMs=1200;
    const fast=service.read({...binding,role:'tactics'},read);
    assert.equal((await slow).reason,'retrieval_timeout');
    assert.deepEqual((await fast).entries,[]);
    await sleep(100);
  }finally{
    lock.stdin.end();
    await closed;
  }
  assert.equal((await service.read(binding,read)).entries[0].entry_id,ids.repair);
  assert.equal(events.filter(e=>e.event==='reader_ready').length,1);
  assert.ok(!events.some(e=>e.event==='retrieval_unavailable'));
});

test('same run_ref with another episode or generation cannot reuse the episode index',async t=>{
  const {service,binding,ready,events}=await fixture(t);
  await ready();
  const request=search('local',{scope:'episode'});
  assert.equal((await service.read(binding,request)).mode,'hybrid');
  for(const change of [{episode_id:'two'},{generation:2}]){
    const next={...binding,...change};
    const before=events.length;
    const row=await service.read(next,request);
    assert.equal(row.reason,'index_warming');
    assert.equal(row.entries[0].content,'Local only.');
    await until(()=>events.slice(before).some(e=>e.event==='index_ready'&&e.scope==='episode'));
    assert.equal((await service.read(next,request)).mode,'hybrid');
  }
  const pending=service.read(binding,request);
  service.invalidate('operator',{forget:true});
  assert.equal((await pending).reason,'retrieval_context_changed');
});

for(const forced of [false,true])test('both helpers exit on '+(forced?'worker termination':'Stop'),async t=>{
  const {service,binding,ready,events}=await fixture(t);
  await ready();
  const pids=['encoder_ready','reader_ready'].map(name=>events.find(e=>e.event===name)?.pid);
  assert.ok(pids.every(pid=>Number.isInteger(pid)&&!exited(pid)),JSON.stringify(events));
  const pending=service.read(binding,search('very long query '.repeat(6000)));
  await sleep(10);
  if(forced)await service.worker.terminate();
  await Promise.all([service.close(),service.close()]);
  assert.equal((await pending).status,'unavailable');
  await until(()=>pids.every(exited),3000);
  console.log({forced,pids,exited:pids.map(exited)});
  assert.equal(service.workers.size,0);
  service.warm(binding);
  assert.equal(service.worker,null);
});

test('loss of the entire isolated Node owner releases both real helpers during inference',async t=>{
  const {binding}=await fixture(t);
  const child=spawn(process.execPath,['--input-type=module','-e',String.raw`
    const {NotebookRetrieval}=await import(process.argv[1]);
    const binding=JSON.parse(process.argv[2]);
    const ids={};
    const service=new NotebookRetrieval({assets:process.env.SCAPI_RAG_RUNTIME,onDiagnostic:event=>{
      if(event.pid)ids[event.event]=event.pid;
      if(event.event==='index_ready'&&event.scope==='global'){
        void service.read(binding,{operation:'search',query:'very long question '.repeat(6000)});
        setTimeout(()=>process.stdout.write(JSON.stringify(ids)),15);
      }
    }});
    service.warm(binding);
    setInterval(()=>{},1000);
`,pathToFileURL(join(host,'rag_client.mjs')).href,JSON.stringify(binding)],{windowsHide:true});
  const closed=once(child,'close');
  let pids;
  try{
    const [msg]=await once(child.stdout,'data',{signal:AbortSignal.timeout(15000)});
    const {reader_ready,encoder_ready}=JSON.parse(msg);
    pids=[reader_ready,encoder_ready];
    assert.ok(pids.every(pid=>Number.isInteger(pid)&&!exited(pid)));
  }finally{
    child.kill('SIGKILL');
    await closed;
  }
  await until(()=>pids.every(exited),3000);
  console.log({forcedNodeExit:true,pids,exited:pids.map(exited)});
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import fs from 'node:fs/promises';
import {copyFile,link,lstat,mkdir,mkdtemp,readFile,realpath,rename,rm,symlink,unlink,writeFile} from 'node:fs/promises';
import {EventStore} from '../event_store.mjs';
import {HistoryStore} from '../history.mjs';

const MiB=1048576;
const marker=dir=>join(dir,'.scapi-history-closed-v1.json');
const log=dir=>join(dir,'logs','events-'+randomUUID()+'.jsonl');
const shot=dir=>join(dir,'cu_captures','capture-20261214T053444_515001Z.png');
const present=async path=>Boolean(await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error;}));
const clear=(store,{preview_token})=>store.clear({preview_token});
async function put(path,data='protected'){
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,typeof data==='number'?Buffer.alloc(data):data);
  return path;
}
async function fixture(t){
  const temp=await realpath(await mkdtemp(join(tmpdir(),'scapi-history-')));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const root=join(temp,'Local 数据','SCAPI');
  const store=new HistoryStore({root,profile:'public'}),internal=new HistoryStore({root,profile:'test'});
  const session=async (bytes=17)=>{
    const dir=join(root,'prototype',randomUUID());
    const file=await put(log(dir),bytes);
    return {dir,file};
  };
  return {temp,root,store,internal,session};
}

test('public and test policies persist separately, validation is strict, status does not initialize files',async t=>{
  const {root,store,internal}=await fixture(t);
  assert.throws(()=>new HistoryStore({root,profile:'unknown'}));
  assert.throws(()=>new HistoryStore({root:'relative',profile:'test'}));
  const first=await store.status();
  assert.equal(first.enabled,true);assert.equal(first.limit_mib,1024);assert.equal(first.total_bytes,0);
  assert.equal((await internal.status()).enabled,false);
  assert.equal(await present(root),false);
  for(const invalid of [null,[],{},true,{enabled:1,limit_mib:1},{enabled:true,limit_mib:1,path:root},
    ...[NaN,0,1.5,-1,1048577,'1',true].map(limit_mib=>({enabled:true,limit_mib}))]){
    await assert.rejects(store.configure(invalid),/history_settings_invalid/);
  }
  assert.equal(await present(root),false);
  await store.configure({enabled:false,limit_mib:1048576});
  await internal.configure({enabled:true,limit_mib:1});
  const saved=await new HistoryStore({root,profile:'public'}).status();
  assert.equal(saved.enabled,false);assert.equal(saved.limit_mib,1048576);
  assert.equal((await internal.status()).limit_mib,1);
});

test('only confirmed writer outputs are counted and removed, preserving credentials, state and unknown files',async t=>{
  const {root,store,session}=await fixture(t);
  const {dir,file}=await session();
  const events=new EventStore(join(dir,'logs'));await events.start();
  await events.append('route_accepted',{text:'fixture'});await events.close();
  const home=join(dir,'codex-home'),briefing=join(dir,'cu_captures','briefing-20261214T053444_515001Z');
  const owned=[file,events.path,events.communicationPath,await put(shot(dir),200),
    await put(join(home,'sessions','2026','12','14','rollout-2026-12-14T05-34-44-'+randomUUID()+'.jsonl'),42)];
  for(const name of ['logs_2.sqlite','logs_2.sqlite-shm','logs_2.sqlite-wal','state_5.sqlite',
    'thread_history_1.sqlite','turn_metadata_1.sqlite'])owned.push(await put(join(home,name),128));
  for(const name of ['briefing-manifest.json','keyframe-0001-55f09d5d.png','digest-01-slide.png',
    'digest-02-briefing_objectives.png','digest-03-sheet-01.png'])owned.push(await put(join(briefing,name),9));
  const keep=[join(home,'auth.json'),join(home,'scapi-cu','process-tracking-failure.jsonl'),
    join(home,'unknown.sqlite'),join(briefing,'personal.png'),join(dir,'workspace','save.sng'),
    join(dir,'logs','unexpected.jsonl'),join(dir,'logs','next','keyframe-0001-55f09d5d.png'),
    ...['knowledge/experience/a.sqlite3','save-contexts/_auto_last/meta.json','evidence/player-sessions/native-manifest.json']
      .map(name=>join(root,'host-data',name))];
  for(const path of keep)await put(path);
  let bytes=0;
  for(const path of owned)bytes+=(await lstat(path)).size;
  assert.equal((await store.status()).eligible_count,0);
  await store.markClosed(dir);
  const preview=await store.status();
  assert.equal(preview.warning,undefined);assert.equal(preview.eligible_bytes,bytes);
  assert.equal(preview.total_bytes,bytes);assert.equal(preview.eligible_count,1);
  const result=await clear(store,preview);
  assert.equal(result.deleted_count,1);assert.equal(result.deleted_bytes,bytes);assert.equal(result.total_bytes,0);
  for(const path of [...owned,marker(dir)])assert.equal(await present(path),false,path);
  for(const path of keep)assert.equal(await readFile(path,'utf8'),'protected');
});

test('aggregate includes active, legacy, other-channel and older captures without making them eligible',async t=>{
  const {root,store,internal,session}=await fixture(t);
  const live=await session(4),old=await session(10),testOnly=await session(21),ready=await session(8);
  const oldShot=await put(shot(join(root,'host-data')),16);
  await internal.markClosed(testOnly.dir);await store.markClosed(ready.dir);
  const preview=await store.status();
  assert.equal(preview.total_bytes,59);assert.equal(preview.eligible_bytes,8);assert.equal(preview.skipped_count,3);
  assert.equal((await internal.status()).eligible_bytes,21);
  await assert.rejects(clear(internal,preview),/history_preview_expired/);
  assert.equal((await clear(store,preview)).total_bytes,51);
  for(const path of [live.file,old.file,testOnly.file,oldShot])assert.equal(await present(path),true);
  assert.equal((await clear(internal,await internal.status())).deleted_bytes,21);
});

test('automatic reclamation waits for maintenance, honors inclusive threshold and oldest closed first',async t=>{
  const {store,internal,session}=await fixture(t);
  const newer=await session(MiB-8),oldest=await session(8),hidden=await session(MiB);
  await store.markClosed(oldest.dir);
  await new Promise(resolve=>setTimeout(resolve,10));
  await store.markClosed(newer.dir);await internal.markClosed(hidden.dir);
  assert.equal((await internal.autoClean()).deleted_count,0);
  assert.equal((await store.autoClean()).deleted_count,0);
  assert.equal((await store.configure({enabled:true,limit_mib:1})).eligible_bytes,MiB);
  assert.equal(await present(oldest.file),true);
  assert.deepEqual(await store.autoClean(),{deleted_count:1,deleted_bytes:8});
  assert.equal(await present(newer.file),true);assert.equal(await present(hidden.file),true);
  assert.equal((await store.autoClean()).deleted_count,0);
  const extra=await session(8);await store.markClosed(extra.dir);
  await store.configure({enabled:false,limit_mib:1});
  assert.equal((await store.autoClean()).deleted_count,0);
  assert.equal((await clear(store,await store.status())).deleted_bytes,MiB);
});

test('previews reject arbitrary or stale fields, newly closed sessions, replay and same-size replacements',async t=>{
  const {store,session}=await fixture(t);
  const a=await session(),b=await session();
  await store.markClosed(a.dir);
  const stale=await store.status();await store.markClosed(b.dir);
  await assert.rejects(clear(store,stale),/history_preview_expired/);
  const current=await store.status();
  await assert.rejects(store.clear({...current,path:a.file}),/history_preview_expired/);
  await assert.rejects(store.clear({preview_token:'bogus'}),/history_preview_expired/);
  await unlink(b.file);await put(b.file,17);
  await assert.rejects(clear(store,current),/history_preview_expired/);
  assert.equal(await present(a.file),true);
  const next=await store.status(),fresh=await store.status();
  await assert.rejects(clear(store,next),/history_preview_expired/);
  const both=await Promise.allSettled([clear(store,fresh),clear(store,fresh)]);
  assert.equal(both[0].status,'fulfilled');assert.equal(both[1].status,'rejected');
  await assert.rejects(clear(store,fresh),/history_preview_expired/);
});

test('missing, foreign, copied and malformed closure evidence never authorizes cleanup',async t=>{
  const {temp,root,store,internal,session}=await fixture(t);
  const a=await session(),b=await session(),c=await session();
  for(const invalid of [undefined,root,temp,'relative',join(temp,randomUUID()),join(root,'prototype','not-owned')]){
    await assert.rejects(store.markClosed(invalid),/history_unavailable/);
  }
  await store.markClosed(a.dir);
  await assert.rejects(internal.markClosed(a.dir),/history_unavailable/);
  await copyFile(marker(a.dir),marker(b.dir));
  await put(marker(c.dir),'{bad');
  await rename(a.dir,a.dir+'-old');await put(a.file,'replacement');
  await copyFile(marker(a.dir+'-old'),marker(a.dir));
  const preview=await store.status();
  assert.equal(preview.eligible_count,0);assert.equal(preview.warning,'history_scan_incomplete');
  assert.equal((await clear(store,preview)).deleted_count,0);
  assert.equal(await readFile(a.file,'utf8'),'replacement');
  assert.equal(await present(b.file),true);assert.equal(await present(c.file),true);
});

test('malformed persisted settings disable automatic cleanup until corrected',async t=>{
  const {root,store,session}=await fixture(t);
  const a=await session(MiB);await store.markClosed(a.dir);
  for(const value of ['bad',JSON.stringify({enabled:true,limit_mib:1,profile:'test',version:1}),4096]){
    await put(join(root,'history-public.json'),value);
    const preview=await store.status();
    assert.equal(preview.enabled,false);assert.equal(preview.warning,'history_settings_invalid');
    assert.equal((await store.autoClean()).warning,'history_settings_invalid');
    assert.equal(await present(a.file),true);
  }
  const configured=store.configure({enabled:true,limit_mib:1});
  const automatic=store.autoClean(),after=store.status();
  assert.equal((await configured).eligible_bytes,MiB);
  assert.equal((await automatic).deleted_count,1);
  assert.equal((await after).eligible_count,0);
});

test('directory links and hard links cannot redirect cleanup, including after preview',async t=>{
  const {temp,store,session}=await fixture(t);
  const outside=join(temp,'outside'),foreign=await put(log(outside),'keep');
  const a=await session(),b=await session();
  await store.markClosed(a.dir);await store.markClosed(b.dir);
  const preview=await store.status();
  await rename(join(a.dir,'logs'),join(a.dir,'old-logs'));
  await symlink(join(outside,'logs'),join(a.dir,'logs'),'junction');
  await link(foreign,log(b.dir));
  await assert.rejects(clear(store,preview),/history_preview_expired/);
  const protectedState=await store.status();
  assert.equal(protectedState.eligible_bytes,0);
  assert.equal((await clear(store,protectedState)).deleted_bytes,0);
  assert.equal(await readFile(foreign,'utf8'),'keep');
  assert.equal(await present(b.file),true);
  const alias=join(temp,'alias');
  await symlink(outside,alias,'junction');
  const unsafe=new HistoryStore({root:alias,profile:'public'});
  await assert.rejects(unsafe.configure({enabled:true,limit_mib:1}),/history_unavailable/);
  assert.equal(await present(join(outside,'history-public.json')),false);
});

test('an unrelated junction in private CODEX_HOME is never visited or allowed to block managed captures',async t=>{
  const {temp,store,session}=await fixture(t);
  const a=await session(),png=await put(shot(a.dir),12),outside=join(temp,'outside');
  const keep=await put(join(outside,'logs_2.sqlite'));
  const home=join(a.dir,'codex-home');await mkdir(home);
  await symlink(outside,join(home,'plugins'),'junction');
  await store.markClosed(a.dir);
  const result=await clear(store,await store.status());
  assert.equal(result.deleted_count,1);assert.equal(result.deleted_bytes,29);
  assert.equal(await present(png),false);assert.equal(await readFile(keep,'utf8'),'protected');
});

test('partial unlink failure reports only actual bytes, keeps the marker and allows a fresh confirmed retry',async t=>{
  const {store,session}=await fixture(t);
  const a=await session(18),png=await put(shot(a.dir),13);
  await store.markClosed(a.dir);
  const preview=await store.status();
  const original=fs.unlink;
  const blocked=t.mock.method(fs,'unlink',async path=>{
    if(path===a.file)throw Object.assign(new Error('busy'),{code:'EBUSY'});
    return original(path);
  });
  let partial;
  try{
    syncBuiltinESMExports();
    partial=await clear(store,preview);
  }finally{blocked.mock.restore();syncBuiltinESMExports();}
  assert.equal(partial.warning,'history_cleanup_incomplete');
  assert.equal(partial.deleted_count,0);assert.equal(partial.deleted_bytes,13);
  assert.equal(partial.eligible_bytes,18);assert.equal(await present(png),false);
  assert.equal(await present(marker(a.dir)),true);
  await assert.rejects(clear(store,preview),/history_preview_expired/);
  const retry=await clear(store,await store.status());
  assert.equal(retry.deleted_count,1);assert.equal(retry.deleted_bytes,18);
  assert.equal(await present(marker(a.dir)),false);
});

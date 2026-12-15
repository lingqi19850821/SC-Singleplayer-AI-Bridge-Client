import assert from 'node:assert/strict';
import {copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {ThreeRoleClient} from '../coordinator.mjs';
import {configureGameApi} from '../game_api.mjs';
import {SaveContextStore} from '../save_context_store.mjs';

test('Host saves and restores context from the configured state across installations', async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'scapi-save-context-root-')));
  const settings=['LOCALAPPDATA','SCAPI_API_ROOT','SCAPI_GAME_EXE','SCAPI_STATE_ROOT','SCAPI_TCC'];
  const original=new Map(settings.map(key=>[key,process.env[key]]));
  t.after(async ()=>{
    for(const [key,value] of original){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    await rm(directory,{recursive:true,force:true});
  });

  const localAppData=join(directory,'Local');
  process.env.LOCALAPPDATA=localAppData;
  delete process.env.SCAPI_STATE_ROOT;
  const fallback=join(localAppData,'SCAPI','host-data','save-contexts');
  assert.equal(new SaveContextStore().baseDir,fallback);
  assert.equal(new ThreeRoleClient().saveContextStore.baseDir,fallback);

  const firstApi=join(directory,'first API'),laterApi=join(directory,'later API');
  const exe=join(directory,'game','StarCraft.exe'),state=join(directory,'configured state');
  for(const file of [exe,...[firstApi,laterApi].flatMap(api=>[
    join(api,'scapi','stage5.py'),join(api,'tools','session_native_cleanup.py'),
  ])]){
    await mkdir(dirname(file),{recursive:true});
    await writeFile(file,'fixture');
  }
  await configureGameApi({api:firstApi,exe,state});
  const explicit=join(directory,'explicit store');
  assert.equal(new ThreeRoleClient({saveContextDir:explicit}).saveContextStore.baseDir,explicit);
  assert.equal(new SaveContextStore({baseDir:explicit}).baseDir,explicit);
  const supplied=new SaveContextStore({baseDir:explicit});
  assert.equal(new ThreeRoleClient({saveContextStore:supplied}).saveContextStore,supplied);

  const first=new ThreeRoleClient().saveContextStore;
  assert.equal(first.baseDir,join(state,'save-contexts'));
  first.saveBundle({save_name:'pause',profile_name:'nova',briefing:'First briefing',
    objectives:'Defend the base'});
  first.saveBundle({save_name:'pause',profile_name:'another',briefing:'Other briefing',
    objectives:'Save the allies'});
  first.saveAutoLast({episode_id:'last-episode',reason:'human_stop',briefing:'Last briefing'});

  await configureGameApi({api:laterApi,exe,state});
  const reopened=new ThreeRoleClient().saveContextStore;
  assert.equal(reopened.baseDir,first.baseDir);
  assert.equal(reopened.listBundles().total,2);
  assert.equal(reopened.loadBundle({save_name:'pause'}).status,'ambiguous');
  const nova=reopened.loadBundle({save_key:'nova/pause'});
  const other=reopened.loadBundle({save_key:'another/pause'});
  assert.equal(nova.briefing_text,'First briefing');
  assert.equal(other.briefing_text,'Other briefing');
  for(const role of ['interaction','tactics','operator']){
    const restored=reopened.formatRoleContext(nova,role);
    assert.equal(restored.objectives_text,'Defend the base');
    assert.equal(restored.historical_runtime_tokens_valid,false);
  }
  assert.equal(reopened.getAutoLastSummary().episode_id,'last-episode');
  assert.equal(supplied.listBundles().total,0);
});

test('a packaged legacy store seeds once and never replaces initialized contexts', async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'scapi-save-context-upgrade-')));
  const state=process.env.SCAPI_STATE_ROOT;
  t.after(async ()=>{
    if(state===undefined)delete process.env.SCAPI_STATE_ROOT;
    else process.env.SCAPI_STATE_ROOT=state;
    await rm(directory,{recursive:true,force:true});
  });

  const packageRoot=join(directory,'package');
  const packageHost=join(packageRoot,'host');
  const installedFile=join(packageHost,'save_context_store.mjs');
  await mkdir(packageHost,{recursive:true});
  await copyFile(new URL('../save_context_store.mjs',import.meta.url),installedFile);
  await copyFile(new URL('../game_api.mjs',import.meta.url),join(packageHost,'game_api.mjs'));
  const importState=join(directory,'state at import');
  process.env.SCAPI_STATE_ROOT=importState;
  const {DEFAULT_SAVE_CONTEXT_BASE_DIR,SaveContextStore:InstalledStore}=
    await import(pathToFileURL(installedFile).href);
  assert.equal(DEFAULT_SAVE_CONTEXT_BASE_DIR,join(importState,'save-contexts'));
  const legacy=new InstalledStore({baseDir:join(packageRoot,'build','save-contexts')});
  legacy.saveBundle({save_name:'pause',profile_name:'nova',briefing:'Legacy nova'});
  legacy.saveBundle({save_name:'pause',profile_name:'other',briefing:'Legacy other'});
  legacy.saveAutoLast({episode_id:'old-episode',briefing:'Legacy auto'});

  const outside=join(directory,'outside legacy');
  const outsideFile=join(outside,'unchanged.txt');
  const link=join(legacy.baseDir,'linked directory');
  await mkdir(outside);
  await writeFile(outsideFile,'outside contents');
  await symlink(outside,link,'junction');
  const configured=join(directory,'user state');
  process.env.SCAPI_STATE_ROOT=configured;
  assert.throws(()=>new InstalledStore(),/legacy save context tree contains a link or special file/);
  assert.deepEqual(await readdir(configured),[]);
  assert.equal(legacy.listBundles().total,2);
  assert.equal(await readFile(outsideFile,'utf8'),'outside contents');
  await unlink(link);

  const loaded=new InstalledStore();
  assert.equal(loaded.listBundles().total,2);
  assert.equal(loaded.loadBundle({save_key:'nova/pause'}).briefing_text,'Legacy nova');
  assert.equal(loaded.loadBundle({save_key:'other/pause'}).briefing_text,'Legacy other');
  assert.equal(loaded.getAutoLastSummary().episode_id,'old-episode');

  loaded.saveBundle({save_name:'pause',profile_name:'nova',briefing:'Stable nova'});
  loaded.deleteBundle('other/pause');
  loaded.saveAutoLast({episode_id:'new-episode',briefing:'Stable auto'});
  const reopened=new InstalledStore();
  assert.equal(reopened.listBundles().total,1);
  assert.equal(reopened.loadBundle({save_key:'nova/pause'}).briefing_text,'Stable nova');
  assert.equal(reopened.loadBundle({save_key:'other/pause'}),null);
  assert.equal(reopened.getAutoLastSummary().episode_id,'new-episode');
  assert.equal(legacy.listBundles().total,2);
  assert.equal(legacy.loadBundle({save_key:'nova/pause'}).briefing_text,'Legacy nova');
  assert.equal(legacy.getAutoLastSummary().episode_id,'old-episode');
});

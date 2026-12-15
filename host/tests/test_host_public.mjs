import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {promisify} from 'node:util';
import {configureGameApi,gameAttachmentFailure,gameExecutable} from '../game_api.mjs';
import {nativeGameTarget} from '../native_game_host.mjs';
import {prepareComputerUse} from '../computer_use.mjs';
import {NATIVE_CU_TOOLS,originalNodeReplSpawner} from '../computer_use_lifecycle.mjs';
import {ThreeRoleClient} from '../coordinator.mjs';
import {attachGateway,validateRequest} from '../gateway.mjs';
import {minimapToolResult} from '../player_reference.mjs';
import {serve} from '../backend.mjs';

const run=promisify(execFile);
async function findPython(){
  const candidates=[];
  for(const value of [process.env.SCAPI_PYTHON,process.env.PYTHON])
    if(typeof value==='string'&&isAbsolute(value))candidates.push(value);
  try{
    const {stdout}=await run('where.exe',['python.exe'],{windowsHide:true});
    candidates.push(...stdout.split(/\r?\n/).map(value=>value.trim()).filter(Boolean));
  }catch{}
  for(const candidate of new Set(candidates)){
    try{
      const {stdout}=await run(candidate,['-I','-c','print(1)'],{windowsHide:true,timeout:5000});
      if(stdout.trim()==='1')return candidate;
    }catch{}
  }
  return null;
}

test('public paths feed save location, exact native identity and fixed CU configuration',async t=>{
  const rawLocal=await mkdtemp(join(tmpdir(),'scapi-public-host-test-'));
  const local=await realpath(rawLocal);
  t.after(()=>rm(local,{recursive:true,force:true}));
  const api=join(local,'public API'),exe=join(local,'custom game','StarCraft.exe'),state=join(local,'state');
  for(const entry of [join(api,'scapi','stage5.py'),join(api,'tools','session_native_cleanup.py'),exe]){
    await mkdir(dirname(entry),{recursive:true});await writeFile(entry,'synthetic');
  }
  await assert.rejects(configureGameApi({api:local,exe,state}),/api_root_invalid/);
  await assert.rejects(configureGameApi({api,exe:join(dirname(exe),'not_the_game.exe'),state}),/game_executable_invalid/);
  await assert.rejects(configureGameApi({api,exe,state:join(api,'state')}),/game_state_must_be_outside_api/);
  await assert.rejects(configureGameApi({api,exe,state:join(rawLocal,'public API','state')}),/game_state_must_be_outside_api/);
  await configureGameApi({api,exe,state});
  const host=new ThreeRoleClient();
  assert.equal(host.root,api);
  assert.equal(host.saveDir,join(dirname(exe),'save'));
  const runRoot=join(state,'run');await mkdir(runRoot,{recursive:true});
  const manifest=join(runRoot,'native-manifest.json');
  const record=path=>`{"process":{"pid":123,"path":${JSON.stringify(path)},"creation_time_filetime":134006177000000003}}`;
  await writeFile(manifest,record(gameExecutable()));
  assert.equal((await nativeGameTarget({runRoot})).creation_time_filetime,'134006177000000003');
  await writeFile(manifest,record(join(local,'different','StarCraft.exe')));
  await assert.rejects(nativeGameTarget({runRoot}),/native_game_target_invalid/);

  const session=join(local,'SCAPI','prototype','48b4e7bb-a798-4922-9241-94f6fed92d68');
  const cu=await prepareComputerUse({runtimeHome:join(session,'codex-home'),pythonExecutable:exe,
    createLifecycleControl:async()=>({token:'synthetic',endpoint:'127.0.0.1:1'})});
  assert.equal(cu.backend,'native');assert.deepEqual(cu.requiredTools,NATIVE_CU_TOOLS);
  const mcp=cu.config['mcp_servers.node_repl'];
  assert.ok(JSON.parse(mcp.env.SCAPI_CU_CHILD_ARGV).includes('--interaction-safe'));
  assert.equal(mcp.env.SCAPI_GAME_EXE,exe);
  assert.equal(mcp.env.SCAPI_API_ROOT,api);
  assert.equal(mcp.env.SCAPI_STATE_ROOT,state);
  assert.equal(mcp.env.SCAPI_CU_PRIVATE_TOKEN,undefined);
  // Run the real child environment filter up to, but never through, process creation.
  const spawn=originalNodeReplSpawner({command:exe,env:{...mcp.env,...cu.processEnv},
    processDriver:{snapshot:async()=>[]},spawnProcess:(_command,_argv,{env})=>{
      assert.equal(env.SCAPI_SESSION_CAPTURE_ROOT,join(session,'cu_captures'));
      assert.equal(env.SCAPI_STATE_ROOT,state);
      assert.equal(env.SCAPI_API_ROOT,api);
      assert.equal(env.SCAPI_CU_PRIVATE_TOKEN,undefined);
      throw new Error('offline spawn boundary');
    }});
  await assert.rejects(spawn({generation:1}),/offline spawn boundary/);
  assert.doesNotMatch(cu.instructions,/@oai\/sky|image\(c\)/);
});

test('remote request cannot substitute local API, runtime or game paths',()=>{
  for(const op of ['initialize','connect_game']){
    assert.doesNotThrow(()=>validateRequest({id:1,op,args:{}}));
    for(const field of ['api_root','game_exe','runtime_dir','codex_executable','capture_root','SCAPI_SESSION_CAPTURE_ROOT']){
      assert.throws(()=>validateRequest({id:1,op,args:{[field]:'C:\\outside'}}));
    }
  }
});

test('selected installation can keep an idle controller connected when game attachment is unavailable',async()=>{
  const peer=new EventEmitter();
  const waiting=[];
  peer.send=value=>waiting.shift()?.(value);
  const client=Object.assign(new EventEmitter(),{
    initialized:true,status:()=>({}),
    connectGame:()=>{assert.fail('unsupported installation must not start native preparation');},
  });
  const gateway=attachGateway(peer,{client,hostSettings:{gameSupportReason:'relocated_game_attachment_unavailable'}});
  function request(id,op){
    const response=new Promise(resolve=>waiting.push(resolve));
    peer.emit('message',{id,op,args:{}});
    return response;
  }
  try{
    assert.equal((await request(1,'status')).ok,true);
    const denied=await request(2,'connect_game');
    assert.equal(denied.error.code,'relocated_game_attachment_unavailable');
    assert.match(denied.error.message,/selected StarCraft installation path/);
    assert.equal((await request(3,'status')).ok,true);
  }finally{gateway.detach();}
});

test('source diagnostics accepts UI handshake and declines actual play',async()=>{
  const input=new PassThrough(),output=new PassThrough();
  const broker=serve({input,output});
  let id=0;
  const request=op=>new Promise(resolve=>{
    output.once('data',bytes=>resolve(JSON.parse(bytes)));
    input.write(JSON.stringify({id:++id,op,args:{}})+'\n');
  });
  assert.equal((await request('initialize')).result.logged_in,false);
  assert.equal((await request('connect_game')).error.code,'local_diagnostics_only');
  assert.equal((await request('close')).result.status,'closed');
  assert.equal(broker.client.stopped,true);
});

test('model delivery preserves the two PNGs supplied by the API',()=>{
  const picture=data=>({encoding:'png_base64',data});
  const value=minimapToolResult({status:'observed',raster:picture('AAAA'),viewport_appearance:{raster:picture('BBBB')}});
  assert.deepEqual(value.contentItems.map(item=>item.type),['inputText','inputImage','inputImage']);
  assert.deepEqual(value.contentItems.slice(1).map(item=>item.imageUrl),['data:image/png;base64,AAAA','data:image/png;base64,BBBB']);
});

test('relocated selected path is the exact native target',async t=>{
  const rawLocal=await mkdtemp(join(tmpdir(),'scapi-relocated-target-'));
  const local=await realpath(rawLocal);
  t.after(()=>rm(local,{recursive:true,force:true}));
  const api=join(local,'public API'),exe=join(local,'Games','星际 争霸','StarCraft.exe'),state=join(local,'state');
  for(const entry of [join(api,'scapi','stage5.py'),join(api,'tools','session_native_cleanup.py'),exe]){
    await mkdir(dirname(entry),{recursive:true});await writeFile(entry,'synthetic');
  }
  await configureGameApi({api,exe,state});
  const runRoot=join(state,'run');await mkdir(runRoot,{recursive:true});
  const manifest=join(runRoot,'native-manifest.json');
  await writeFile(manifest,`{"process":{"pid":321,"path":${JSON.stringify(gameExecutable())},"creation_time_filetime":134006177000000003}}`);
  const target=await nativeGameTarget({runRoot});
  assert.equal(target.path,gameExecutable());
  assert.equal(target.creation_time_filetime,'134006177000000003');
});

test('upgraded API preflight accepts a relocated selected path',async t=>{
  const rawLocal=await mkdtemp(join(tmpdir(),'scapi-relocated-preflight-'));
  const local=await realpath(rawLocal);
  t.after(()=>rm(local,{recursive:true,force:true}));
  const api=join(local,'public API'),exe=join(local,'Games','星际 争霸','StarCraft.exe'),state=join(local,'state');
  await mkdir(join(api,'scapi'),{recursive:true});await mkdir(join(api,'tools'),{recursive:true});
  await mkdir(dirname(exe),{recursive:true});
  await writeFile(join(api,'scapi','__init__.py'),'');
  await writeFile(join(api,'scapi','stage5.py'),'');
  await writeFile(join(api,'tools','session_native_cleanup.py'),'');
  await writeFile(join(api,'scapi','game_install.py'),[
    'from pathlib import PureWindowsPath',
    'NATIVE_LOADER_SUPPORTS_SELECTED_PATH = True',
    'class GameInstall:',
    '    version_matches = False',
    '    native_loader_path_matches = False',
    'def inspect_game_install(executable):',
    '    path = PureWindowsPath(executable)',
    '    if not path.is_absolute() or path.name.casefold() != "starcraft.exe":',
    '        raise ValueError("expected an absolute path to starcraft.exe")',
    '    return GameInstall()',
  ].join('\n'));
  await writeFile(exe,'not a PE');
  await configureGameApi({api,exe,state});
  const python=await findPython();
  if(!python){t.skip('no usable Python executable for the API preflight');return;}
  const gameSupportReason=await gameAttachmentFailure(python);
  assert.equal(gameSupportReason,null);
});


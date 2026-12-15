import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {configureGameApi} from '../game_api.mjs';

const exec=promisify(execFile);

async function writeFixture(path){
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,'fixture');
  return path;
}

async function inheritedCompiler(){
  const {stdout}=await exec(process.execPath,['-e','process.stdout.write(process.env.SCAPI_TCC ?? "")']);
  return stdout;
}

test('public game setup passes TinyCC to children from the selected API or explicit configuration',async t=>{
  const local=await realpath(await mkdtemp(join(tmpdir(),'scapi-compiler-config-')));
  const original=new Map(['SCAPI_TCC','SCAPI_API_ROOT','SCAPI_GAME_EXE','SCAPI_STATE_ROOT']
    .map(name=>[name,process.env[name]]));
  t.after(async()=>{
    for(const [name,value] of original){
      if(value===undefined)delete process.env[name];
      else process.env[name]=value;
    }
    await rm(local,{recursive:true,force:true});
  });

  const exe=await writeFixture(join(local,'game','StarCraft.exe'));
  const state=join(local,'state');
  const apiA=join(local,'API 甲');
  const apiB=join(local,'API 乙');
  const apiWithoutCompiler=join(local,'API without compiler');
  for(const api of [apiA,apiB,apiWithoutCompiler]){
    await writeFixture(join(api,'scapi','stage5.py'));
    await writeFixture(join(api,'tools','session_native_cleanup.py'));
  }
  const compilerA=await writeFixture(join(apiA,'.tools','tcc','tcc.exe'));
  const compilerB=await writeFixture(join(apiB,'.tools','tcc','tcc.exe'));
  const explicit=await writeFixture(join(local,'local TinyCC','tcc.exe'));

  delete process.env.SCAPI_TCC;
  await configureGameApi({api:apiWithoutCompiler,exe,state});
  assert.equal(await inheritedCompiler(),'');

  await configureGameApi({api:apiA,exe,state});
  assert.equal(await inheritedCompiler(),compilerA);
  await configureGameApi({api:apiB,exe,state});
  assert.equal(await inheritedCompiler(),compilerB);
  await configureGameApi({api:apiWithoutCompiler,exe,state});
  assert.equal(await inheritedCompiler(),'');

  process.env.SCAPI_TCC=explicit;
  await configureGameApi({api:apiA,exe,state});
  assert.equal(await inheritedCompiler(),explicit);
  await configureGameApi({api:apiWithoutCompiler,exe,state});
  assert.equal(await inheritedCompiler(),explicit);

  process.env.SCAPI_TCC=join(local,'missing','tcc.exe');
  await configureGameApi({api:apiB,exe,state});
  assert.equal(await inheritedCompiler(),compilerB);
});

import {realpath,stat} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,normalize,relative,resolve,sep} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

export const apiRoot=()=>process.env.SCAPI_API_ROOT;
export const gameExecutable=()=>process.env.SCAPI_GAME_EXE;
export const gameStateRoot=fallback=>process.env.SCAPI_STATE_ROOT??fallback;
const execute=promisify(execFile);
let bundledCompiler;

const pathKey=path=>typeof path==='string'&&isAbsolute(path)
  ?normalize(path).replaceAll('\\','/').toLowerCase():null;
export function sameGamePath(left,right){
  const target=pathKey(right);
  return target!==null&&pathKey(left)===target;
}

async function resolvePlannedDirectory(path){
  try{return await realpath(path);}
  catch(error){
    const parent=dirname(path);
    if(error.code!=='ENOENT'||parent===path)throw error;
    return join(await resolvePlannedDirectory(parent),basename(path));
  }
}

export async function configureGameApi({api,exe,state}){
  if(![api,exe,state].every(path=>typeof path==='string'&&isAbsolute(path)))
    throw new Error('absolute_game_settings_required');
  const apiPath=await realpath(api).catch(()=>null);
  const gamePath=await realpath(exe).catch(()=>null);
  if(!apiPath||!(await stat(apiPath)).isDirectory())throw new Error('api_root_invalid');
  if(!gamePath||basename(gamePath).toLowerCase()!=='starcraft.exe'||!(await stat(gamePath)).isFile())
    throw new Error('game_executable_invalid');
  for(const file of ['scapi/stage5.py','tools/session_native_cleanup.py']){
    if(!(await stat(join(apiPath,file)).catch(()=>null))?.isFile())throw new Error('api_root_invalid');
  }
  const statePath=await resolvePlannedDirectory(resolve(state));
  const rel=relative(apiPath,statePath);
  if(!rel||(rel!=='..'&&!rel.startsWith(`..${sep}`)&&!isAbsolute(rel)))
    throw new Error('game_state_must_be_outside_api');
  // A fallback from a previous API selection is not an explicit setting.
  const configuredCompiler=process.env.SCAPI_TCC;
  const explicitCompiler=configuredCompiler===bundledCompiler?undefined:configuredCompiler;
  const explicitFile=explicitCompiler&&(await stat(explicitCompiler).catch(()=>null))?.isFile();
  const packageCompiler=join(apiPath,'.tools','tcc','tcc.exe');
  bundledCompiler=!explicitFile&&(await stat(packageCompiler).catch(()=>null))?.isFile()
    ?packageCompiler:undefined;
  process.env.SCAPI_API_ROOT=apiPath;
  process.env.SCAPI_GAME_EXE=gamePath;
  process.env.SCAPI_STATE_ROOT=statePath;
  if(bundledCompiler)process.env.SCAPI_TCC=bundledCompiler;
  else if(!explicitCompiler)delete process.env.SCAPI_TCC;
}

export async function gameAttachmentFailure(python){
  if(!python)return 'native_game_python_unavailable';
  try{
    const inspector='import sys; sys.path.insert(0,sys.argv[1]); '+
      'from api_context import native_game_supported; print(int(native_game_supported()))';
    const {stdout}=await execute(python,['-I','-B','-c',inspector,import.meta.dirname],
      {windowsHide:true,timeout:5000,maxBuffer:8192});
    if(stdout.trim()==='1')return null;
    if(stdout.trim()==='0')return 'relocated_game_attachment_unavailable';
  }catch{}
  return 'api_game_install_check_unavailable';
}

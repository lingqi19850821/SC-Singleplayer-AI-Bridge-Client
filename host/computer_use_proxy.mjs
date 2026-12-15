import {ComputerUseLifecycle,connectLifecycleControl,originalNodeReplSpawner,NATIVE_CU_TOOLS,encodeTrackingFailure} from './computer_use_lifecycle.mjs';
import {StringDecoder} from 'node:string_decoder';
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';

export {NATIVE_CU_TOOLS};

const required=['SCAPI_CU_CONTROL_ENDPOINT','SCAPI_CU_PRIVATE_TOKEN','SCAPI_CU_ORIGINAL_COMMAND'];
if(required.some(name=>!process.env[name]))throw new Error('CU_PRIVATE_CONFIGURATION_REQUIRED');
const env={...process.env},command=env.SCAPI_CU_ORIGINAL_COMMAND;
const trustedExecutablePaths=JSON.parse(env.SCAPI_CU_TRUSTED_EXECUTABLES??'[]');
let childArgv;
try{childArgv=JSON.parse(env.SCAPI_CU_CHILD_ARGV??'[]');}catch{throw new Error('CU_INVALID_CHILD_ARGV');}
if(!Array.isArray(childArgv)||childArgv.some(value=>typeof value!=='string'))throw new Error('CU_INVALID_CHILD_ARGV');
const endpoint=env.SCAPI_CU_CONTROL_ENDPOINT,token=env.SCAPI_CU_PRIVATE_TOKEN;
for(const key of Object.keys(process.env))if(key.toUpperCase().startsWith('SCAPI_CU_'))delete process.env[key];
for(const key of Object.keys(env))if(key.toUpperCase().startsWith('SCAPI_CU_'))delete env[key];
let control;
// Private, bounded first-failure evidence. Never sent to the role, approval UI,
// original runtime or stdout. A diagnostic write failure cannot hide the fault.
let trackingRecords=0;
const onTrackingFailure=value=>{if(trackingRecords++>=32)return;
  try{appendFileSync(join(env.CODEX_HOME,'scapi-cu','process-tracking-failure.jsonl'),encodeTrackingFailure(value),'utf8');}catch{}};
// The managed interpreter can also serve other applications. Only verified
// descendants belong to this proxy. Release flushes the native recorder first.
const lifecycle=new ComputerUseLifecycle({
  spawnOriginal:originalNodeReplSpawner({command,argv:childArgv,env,trustedExecutablePaths,
    onTrackingFailure,sharedRuntimeInterpreter:true}),
  emit:message=>process.stdout.write(JSON.stringify(message)+'\n')});
control=connectLifecycleControl({endpoint,token,lifecycle});
await control.ready;
let buffer='';const decoder=new StringDecoder('utf8');
process.stdin.on('data',chunk=>{buffer+=decoder.write(chunk);if(buffer.length>64*1024*1024){void shutdown();return;}
  let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line.trim())continue;
    try{void lifecycle.handle(JSON.parse(line)).catch(()=>void shutdown());}catch{void shutdown();}}});
let closing=false;
async function shutdown(){if(closing)return;closing=true;process.stdin.pause();
  const result=await lifecycle.release({phase:'stopped',reason:'proxy_transport_closed'});control.close();process.stdin.destroy();
  process.exitCode=result.state==='released'?0:1;}
process.stdin.on('end',()=>void shutdown());
process.stdin.on('error',()=>void shutdown());process.stdout.on('error',()=>void shutdown());
process.once('SIGINT',()=>void shutdown());process.once('SIGTERM',()=>void shutdown());

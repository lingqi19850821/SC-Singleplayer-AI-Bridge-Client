// Host evidence from the original worker handle. Never reconstruct native
// bindings from JSON.parse's rounded integers or infer cleanup from exit alone.
import {writeFile,readFile,realpath,open} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {finished} from 'node:stream/promises';
import {join,isAbsolute,dirname,relative} from 'node:path';
import {nativeCleanupConfirmed} from './lean_player_transport.mjs';

// NM-01: JSON.parse rounds an 18-digit FILETIME through Number. Keep every
// FILETIME identity string verbatim and never write an integer binding back out
// as a JSON number, so downstream exact-int validation sees the same identity.
const filetimeKeys=new Set(['process_creation','creation_time_filetime',
  'expected_creation','actual_creation']);
function exactProcessCreations(value){
  if(Array.isArray(value))return value.map(exactProcessCreations);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>
    [key,filetimeKeys.has(key)&&typeof item==='number'&&Number.isInteger(item)?
      String(item):exactProcessCreations(item)]));
  return value;
}

// PlayerSession._emit emits type first (tools/player_session.py). Inspect only
// that trusted prefix, without retaining or parsing an arbitrarily long line.
// Matching lines are copied by exact byte range from the completed raw file.
async function extractCleanupLines(rawPath,cleanupPath){
  const parts=['{','"type"',':','"native_cleanup_result"',','].map(value=>Buffer.from(value));
  const input=await open(rawPath,'r');let output;
  try{
    output=await open(cleanupPath,'wx');
    const scan=Buffer.alloc(64*1024),copy=Buffer.alloc(64*1024);
    let position=0,lineStart=0,part=0,character=0,selected=false,rejected=false,lines=0;
    const copyLine=async end=>{
      for(let offset=lineStart;offset<end;){
        const {bytesRead}=await input.read(copy,0,Math.min(copy.length,end-offset),offset);
        if(!bytesRead)throw new Error('native_worker_stdout_persistence_short_read');
        for(let written=0;written<bytesRead;){
          const result=await output.write(copy,written,bytesRead-written);
          if(!result.bytesWritten)throw new Error('native_worker_cleanup_persistence_short_write');
          written+=result.bytesWritten;
        }
        offset+=bytesRead;
      }
      lines++;
    };
    for(;;){
      const {bytesRead}=await input.read(scan,0,scan.length,position);
      if(!bytesRead)break;
      for(let at=0;at<bytesRead;){
        const newline=scan.indexOf(10,at),end=newline>=0&&newline<bytesRead?newline:bytesRead;
        for(let index=at;index<end&&!selected&&!rejected;index++){
          const byte=scan[index];
          if(character===0&&(byte===32||byte===9||byte===13))continue;
          if(byte!==parts[part][character]){rejected=true;break;}
          if(++character===parts[part].length){character=0;if(++part===parts.length)selected=true;}
        }
        if(end<bytesRead){
          if(selected)await copyLine(position+end+1);
          lineStart=position+end+1;part=0;character=0;selected=false;rejected=false;
        }
        at=end+1;
      }
      position+=bytesRead;
    }
    if(selected&&lineStart<position)await copyLine(position);
    return lines;
  }finally{
    const closed=await Promise.allSettled([input.close(),...(output?[output.close()]:[])]);
    const failure=closed.find(result=>result.status==='rejected');if(failure)throw failure.reason;
  }
}

export function createNativeWorkerEvidence({transport,runRoot,record=async()=>{},onFailure=()=>{},
  rawStreamFactory=path=>createWriteStream(path,{flags:'wx'})}={}){
  const child=transport?.child;
  if(!isAbsolute(runRoot??'')||!child||typeof child.once!=='function'||
    typeof child.stdout?.on!=='function'||!Number.isSafeInteger(child.pid)||child.pid<1||
    !Array.isArray(child.spawnargs)||typeof child.spawnfile!=='string'||
    typeof transport.exitPromise?.then!=='function')throw new Error('native_worker_original_transport_required');
  if(child.exitCode!==null&&child.exitCode!==undefined||child.signalCode)
    throw new Error('native_worker_evidence_registered_after_exit');
  const spawn={source:'actual_onTransport',worker_pid:child.pid,worker_spawnfile:child.spawnfile,
    worker_spawnargs:[...child.spawnargs],run_root:runRoot,at_utc:new Date().toISOString()};
  const rawPath=join(runRoot,'operator-worker-stdout.raw.jsonl');
  const cleanupLinesPath=join(runRoot,'operator-native-cleanup-stdout.raw.jsonl');
  const workerExitProofPath=join(runRoot,'operator-worker-exit.json');
  let streamFailure=null;
  const failed=error=>{streamFailure??=error;try{onFailure(error);}catch{}};
  const rawOutput=rawStreamFactory(rawPath),rawFinished=finished(rawOutput);
  rawFinished.catch(failed);
  // pipe uses the Writable's ordinary backpressure. There is no per-chunk
  // Promise queue and no second in-memory copy of complete stdout lines.
  child.stdout.pipe(rawOutput);
  child.stdout.on('error',error=>{failed(error);rawOutput.destroy(error);});child.on('error',failed);
  const spawnPersist=writeFile(join(runRoot,'operator-worker-spawn.json'),JSON.stringify(spawn,null,2)+'\n',{flag:'wx'});
  spawnPersist.catch(failed);
  const workerExitProof=new Promise((done,reject)=>child.once('close',(code,signal)=>{
    (async()=>{
      await spawnPersist;await rawFinished;
      const cleanupLines=await extractCleanupLines(rawPath,cleanupLinesPath);
      const exit=await transport.exitPromise;
      if(streamFailure)throw streamFailure;
      if(exit?.worker_exit_observed!==true||exit.code!==code||exit.signal!==signal)
        throw new Error('actual_worker_close_receipt_mismatch');
      const workerExit=exactProcessCreations(exit);
      let owner;
      try{owner=JSON.parse(await readFile(join(runRoot,'worker-owned.json'),'utf8'));}
      catch(error){if(error.code!=='ENOENT')throw error;}
      // Owner absence can be a startup failure. Persist the real close, but do
      // not authorize another episode from this incomplete ownership record.
      const proof={...spawn,source:'actual_child_close',exited:true,exitcode:code,signal,worker_exit:workerExit,
        ...(owner?{invocation:owner.invocation}:{}),parsed_large_integers_are_not_exact_binding:true,
        raw_stdout:{available:true,path:rawPath,native_cleanup_lines_path:cleanupLinesPath,
          native_cleanup_lines:cleanupLines,python_native_cleanup_path:owner&&isAbsolute(owner.invocation??'')?
            join(owner.invocation,'native-cleanup.json'):null},at_utc:new Date().toISOString()};
      await writeFile(workerExitProofPath,JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
      await record('actual_worker_close',{proof});return proof;
    })().then(done,reject);
  }));
  workerExitProof.catch(failed);
  const completion=workerExitProof.then(async proof=>{
    if(!nativeCleanupConfirmed(proof.worker_exit))throw new Error('native_worker_cleanup_unconfirmed');
    const invocation=proof.invocation,sessions=join(runRoot,'sessions');
    if(!isAbsolute(invocation??'')||relative(dirname(invocation),sessions)!==''||
      !relative(sessions,invocation)||relative(dirname(await realpath(sessions)),await realpath(runRoot))!==''||
      relative(dirname(await realpath(invocation)),await realpath(sessions))!=='')
      throw new Error('native_worker_owner_invocation_invalid');
    const nextCleanup=join(invocation,'native-cleanup.json');
    if(relative(await realpath(nextCleanup),join(await realpath(invocation),'native-cleanup.json'))!=='')
      throw new Error('native_worker_cleanup_original_required');
    // Read only to verify the outcome. Return the Python-owned original path;
    // Python next_predecessor validates its full exact-integer native binding.
    const original=JSON.parse(await readFile(nextCleanup,'utf8'));
    if(!nativeCleanupConfirmed({code:proof.exitcode,signal:proof.signal,
      native_cleanup_status:original.status,native_cleanup_verified:original.native_cleanup_verified,
      native_cleanup:original.native_cleanup}))throw new Error('native_worker_cleanup_original_unconfirmed');
    return {proof,workerExitProofPath,nextCleanup};
  });
  completion.catch(failed);
  return Object.freeze({workerExitProof,completion,workerExitProofPath});
}

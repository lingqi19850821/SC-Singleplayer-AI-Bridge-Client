// Trusted host preparation; players and role tools never supply executable paths.
import {spawn} from 'node:child_process';
import {mkdir,writeFile,stat,readFile,open} from 'node:fs/promises';
import {join,isAbsolute,resolve,relative,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {gameExecutable,gameStateRoot,sameGamePath} from './game_api.mjs';
import {nativeCleanupConfirmed} from './lean_player_transport.mjs';

export async function gamePython(root,explicit){
  const local=typeof root==='string'?root:null;
  const candidates=[explicit,process.env.SCAPI_PYTHON,
    local?join(local,'.venv','python.exe'):null,
    local?join(local,'.venv','Scripts','python.exe'):null,
    local?join(local,'.tools','python','python.exe'):null]
    .filter(path=>typeof path==='string'&&path.trim()&&isAbsolute(path));
  for(const path of candidates){
    if(basename(path).toLowerCase()==='pythonw.exe')
      throw new Error('native_game_console_python_required');
    if(await stat(path).then(s=>s.isFile(),()=>false))return resolve(path);
  }
  throw new Error('native_game_python_unavailable');
}

const helperScript=join(import.meta.dirname,'player_session_native.py');
const evidenceRoot=root=>join(gameStateRoot(root),'evidence');

const noInstallRecoveries=new WeakMap();
const helperCompletions=new WeakMap();
const preDetachReason='QueryFullProcessImageNameW failed';
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value??{},key);
function knownPreDetachFailure(value){
  return value?.status==='cleanup_unconfirmed'&&value.native_cleanup_verified===false&&
    value.reason===preDetachReason&&value.error_type==='ProbeError'&&!own(value,'native_cleanup');
}
async function optionalJson(path){
  try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function within(parent,path){
  if(!isAbsolute(path??''))return false;
  const rel=relative(parent,path);return !!rel&&!rel.startsWith('..')&&!isAbsolute(rel);
}
async function resumeEvidence(previous,root,path){
  if(!within(evidenceRoot(root),path))throw new Error('native_cleanup_resume_proof_scope_invalid');
  const proof=await optionalJson(path);
  if(!proof||!['actual_host_helper_completion','actual_child_close'].includes(proof.source)||
    resolve(proof.run_root??'')!==resolve(previous.runRoot)||
    !within(join(previous.runRoot,'sessions'),proof.partial_invocation))throw new Error('native_cleanup_resume_proof_binding_invalid');
  const partial=await optionalJson(join(proof.partial_invocation,'native-cleanup.json'));
  if(!knownPreDetachFailure(partial))throw new Error('native_cleanup_resume_partial_stage_unconfirmed');
  // The Python helper validates source provenance, original bindings, current
  // OS absence, suspension, queues and rings. A host path never grants detach.
  return {helperExitProof:path,partialInvocation:proof.partial_invocation};
}

async function retainHelperClose(previous,args,result){
  const close=result.helper_close;
  if(close?.source!=='actual_child_close'||close.exited!==true||close.helper_exit?.helper_exit_observed!==true)return null;
  if(!Number.isSafeInteger(close.helper_pid)||close.helper_pid<1||!Array.isArray(close.helper_spawnargs)||
    typeof result.raw_value!=='string')throw new Error('native_helper_actual_close_record_incomplete');
  let valid=true;try{JSON.parse(result.raw_value);}catch{valid=false;}
  const partialStateProof=knownPreDetachFailure(result.value)&&within(previous.runRoot,result.value.partial_state_proof)
    ?result.value.partial_state_proof:null;
  // Preserve actual close metadata even when its business output is malformed.
  // Valid raw JSON is embedded with its original numeric tokens losslessly.
  const proof={...close,run_root:previous.runRoot,partial_invocation:result.value?.partial_invocation??null,
    helper_output_json_valid:valid,...(partialStateProof?{partial_state_proof:partialStateProof}:{}),
    ...(!valid?{business_result_raw:result.raw_value}:{})};
  const path=join(previous.runRoot,'cleanup-helper-exit-'+randomUUID()+'.json');
  const text=JSON.stringify(proof,null,2).slice(0,-1)+',\n  "business_result":'+(valid?result.raw_value:'null')+'\n}\n';
  await writeFile(path,text,{flag:'wx'});
  if(args[0]==='cleanup-takeover'&&knownPreDetachFailure(result.value)&&
    partialStateProof&&within(join(previous.runRoot,'sessions'),proof.partial_invocation)){
    helperCompletions.set(previous,{helperExitProof:path,partialInvocation:proof.partial_invocation});
  }
  return path;
}
export async function nativeGameTarget(previous){
  if(!isAbsolute(previous?.runRoot??''))throw new Error('native_game_run_root_required');
  const raw=await readFile(join(previous.runRoot,'native-manifest.json'),'utf8');
  // FILETIME must cross JSON as a decimal string, never a rounded JS Number.
  const value=JSON.parse(raw.replace(/("creation_time_filetime"\s*:\s*)(\d+)(\s*[,}])/g,'$1"$2"$3'));
  const process=value.process;
  if(!process||!Number.isSafeInteger(process.pid)||process.pid<1||
    !/^\d+$/.test(process.creation_time_filetime??'')||
    !sameGamePath(process.path,gameExecutable()))throw new Error('native_game_target_invalid');
  return {pid:process.pid,path:process.path,creation_time_filetime:String(process.creation_time_filetime)};
}

export async function retryNativeGameCleanup(previous,{root,runtimeRoot,python,workerExitProof,runProcess=runHelper,legacyResumeProof}={}){
  if(!isAbsolute(root??'')||!isAbsolute(previous?.runRoot??''))throw new Error('native_cleanup_recheck_scope_required');
  const rel=relative(join(evidenceRoot(root),'player-sessions'),previous.runRoot);
  if(!rel||rel.startsWith('..')||isAbsolute(rel)||/[\\/]/.test(rel))throw new Error('native_cleanup_recheck_run_invalid');
  if(workerExitProof?.source!=='actual_child_close'||workerExitProof.exited!==true||
      workerExitProof.worker_exit?.worker_exit_observed!==true||!Number.isInteger(workerExitProof.exitcode))
    throw new Error('native_cleanup_recheck_worker_exit_required');
  // A live game is allowed to remain open after a verified detach. The actual
  // worker close receipt is final when it already carries the complete native
  // withdrawal, so never launch a second cleanup helper just because the game
  // did not exit.
  const workerReceipt=workerExitProof.worker_exit??{};
  const provenNative=workerExitProof.native_cleanup??workerReceipt.native_cleanup;
  const provenVerified=workerExitProof.native_cleanup_verified===true||workerReceipt.native_cleanup_verified===true;
  const provenVerification=provenNative?.verification;
  if(provenVerified&&provenNative?.fully_withdrawn===true&&
      (provenVerification?.fully_withdrawn===undefined||provenVerification.fully_withdrawn===true)&&
      (!Array.isArray(provenVerification?.issues)||provenVerification.issues.length===0))
    return {code:0,signal:null,native_cleanup_status:'cleaned',native_cleanup_verified:true,
      native_cleanup:provenNative,native_cleanup_reason:null,cleanup_mode:'worker-exit-proof'};
  const marker=await optionalJson(join(previous.runRoot,'cleanup-takeover-attempt.json'));
  let path,args;
  if(marker){
    const partial=await optionalJson(join(previous.runRoot,'cleanup-takeover-result.json'));
    if(!knownPreDetachFailure(partial))throw new Error('native_cleanup_takeover_already_attempted_read_only_required');
    const completion=legacyResumeProof??helperCompletions.get(previous)?.helperExitProof;
    if(!completion)throw new Error('native_cleanup_resume_completion_proof_required');
    const evidence=await resumeEvidence(previous,root,completion);
    args=['cleanup-resume','--run-root',previous.runRoot,'--helper-exit-proof',evidence.helperExitProof,
      '--partial-invocation',evidence.partialInvocation];
  }else{
    const owned=JSON.parse(await readFile(join(previous.runRoot,'worker-owned.json'),'utf8'));
    const proof={...workerExitProof,invocation:owned.invocation};
    path=join(previous.runRoot,'cleanup-worker-exit-'+randomUUID()+'.json');
    await writeFile(path,JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
    args=['cleanup-takeover','--run-root',previous.runRoot,'--worker-exit-proof',path];
  }
  const executable=await gamePython(root,python);
  const result=await runProcess(executable,helperScript,args);
  const helperExitProof=await retainHelperClose(previous,args,result);
  const value=result.value??{};
  return {code:result.code,signal:result.signal,native_cleanup_status:value.status,
    native_cleanup_verified:value.native_cleanup_verified===true,native_cleanup:value.native_cleanup,
    native_cleanup_reason:value.reason??null,...(path?{worker_exit_proof:path}:{}),
    ...(helperExitProof?{helper_exit_proof:helperExitProof}:{}),cleanup_mode:args[0]};
}
export function recoverNativeGamePreparation(previous,{root,runtimeRoot,python,attached=()=>previous?.attached===true,runProcess=runHelper,spawnCollector=null,spawnProcess=null}={}){
  if(!previous||typeof previous!=='object')return Promise.reject(new Error('native_game_previous_preparation_required'));
  if(noInstallRecoveries.has(previous))return noInstallRecoveries.get(previous);
  const task=(async()=>{
    if(!isAbsolute(root??'')||!isAbsolute(runtimeRoot??'')||!isAbsolute(previous.runRoot??''))
      throw new Error('native_game_recovery_paths_required');
    const child=relative(join(evidenceRoot(root),'player-sessions'),previous.runRoot);
    if(!child||child.startsWith('..')||isAbsolute(child)||/[\\/]/.test(child))throw new Error('native_game_recovery_run_root_invalid');
    const current=()=>previous.canceled!==true&&!attached();
    if(!current())throw new Error('native_game_no_install_recovery_not_available');
    const pythonPath=await gamePython(root,python);
    if(!current())throw new Error('native_game_no_install_recovery_superseded');
    const result=await runProcess(pythonPath,helperScript,['verify-no-install','--run-root',previous.runRoot]);
    const proof=result.value;
    if(!current()||result.code!==0||result.signal!==null||proof?.status!=='no_install_verified'||
      proof.retry_permitted!==true||!isAbsolute(proof.old_run_root??'')||resolve(proof.old_run_root)!==resolve(previous.runRoot)||
      !isAbsolute(proof.proof_path??'')||!proof.process){
      const failure=new Error('native_game_no_install_recovery_unconfirmed');
      failure.additionalDetails={reason:typeof proof?.reason==='string'?proof.reason.slice(0,2048):null,
        diagnostic_path:join(previous.runRoot,'preparation-helper-result.json')};
      throw failure;
    }
    let source={resumeFrom:previous.runRoot};
    if(proof.recovery_mode==='next_episode_preflight'){
      const parent=join(evidenceRoot(root),'player-sessions'),predecessor=proof.next_from,cleanup=proof.next_cleanup;
      const rel=isAbsolute(predecessor??'')?relative(parent,predecessor):null;
      if(!rel||rel.startsWith('..')||isAbsolute(rel)||/[\\/]/.test(rel)||
          !within(join(predecessor,'sessions'),cleanup))throw new Error('native_game_recovery_predecessor_scope_invalid');
      source={nextFrom:predecessor,nextCleanup:cleanup};
    }else if(proof.recovery_mode!=null)throw new Error('native_game_recovery_mode_unknown');
    // The immutable old attempt is not replayed. Python re-verifies the exact
    // predecessor or rejected attempt before preparing a new run.
    return {proof,preparation:createNativeGamePreparation({root,runtimeRoot,python:pythonPath,attached,runProcess,
      spawnCollector,spawnProcess,
      ...(previous.knowledgeMode?{knowledgeMode:previous.knowledgeMode}:{}),
      ...(previous.sharedKnowledgePath?{sharedKnowledgePath:previous.sharedKnowledgePath}:{}),
      ...(previous.sharedExperienceDir?{sharedExperienceDir:previous.sharedExperienceDir}:{}),...source})};
  })();
  noInstallRecoveries.set(previous,task);
  // Single flight while running; a failed inspection is not a permanent verdict.
  // Only another explicit call may inspect again, and it must obtain fresh proof.
  task.catch(()=>{if(noInstallRecoveries.get(previous)===task)noInstallRecoveries.delete(previous);});
  return task;
}

async function recordPreparationDiagnostic(runRoot,value){
  await mkdir(runRoot,{recursive:true});
  await writeFile(join(runRoot,'preparation-helper-result.json'),JSON.stringify(value,null,2));
}
function preparationFailure(reason,stage){
  const failure=new Error('native_game_preparation_unconfirmed');
  failure.additionalDetails={reason:typeof reason==='string'?reason.slice(0,2048):null,stage,
    diagnostic_path:null};
  return failure;
}
async function persistPreparationFailure(failure,runRoot,value){
  failure.additionalDetails.diagnostic_path=join(runRoot,'preparation-helper-result.json');
  try{await recordPreparationDiagnostic(runRoot,value);}
  catch{failure.diagnostic_write_failed=true;}
  return failure;
}
export function createNativeGamePreparation({root,runtimeRoot,python,attached=()=>false,runProcess=runHelper,spawnCollector=null,spawnProcess=null,resumeFrom=null,nextFrom=null,nextCleanup=null,knowledgeMode=null,sharedKnowledgePath=null,sharedExperienceDir=null,inheritKnowledgeFrom=[]}={}){
  if(!isAbsolute(root??'')||!isAbsolute(runtimeRoot??''))throw new Error('native_game_runtime_paths_required');
  if(!!nextFrom!==!!nextCleanup||resumeFrom&&nextFrom||
    nextFrom&&(!isAbsolute(nextFrom)||!isAbsolute(nextCleanup)))throw new Error('native_game_next_predecessor_paths_required');
  if(knowledgeMode!=null&&!['official_standard','isolated_scope'].includes(knowledgeMode))
    throw new Error('native_game_knowledge_mode_invalid');
  if(sharedKnowledgePath!=null&&(typeof sharedKnowledgePath!=='string'||!isAbsolute(sharedKnowledgePath)))
    throw new Error('native_game_shared_knowledge_path_invalid');
  if(sharedExperienceDir!=null&&(typeof sharedExperienceDir!=='string'||!isAbsolute(sharedExperienceDir)))
    throw new Error('native_game_shared_experience_dir_invalid');
  if(!Array.isArray(inheritKnowledgeFrom)||
    inheritKnowledgeFrom.some(path=>typeof path!=='string'||!isAbsolute(path)))
    throw new Error('native_game_inherit_knowledge_paths_invalid');
  const spawnCollectorProcess=spawnProcess??spawnCollector??spawn;
  if(typeof spawnCollectorProcess!=='function')throw new Error('native_game_collector_spawn_required');
  const runParent=join(evidenceRoot(root),'player-sessions');
  const runRoot=join(runParent,randomUUID()),script=helperScript;
  let startTask,stopTask,recoveryTask,stopping=false,pythonPath,startFailed=false,retired=false,collectorPid,collectorChild=null;
  const instance={runRoot,knowledgeMode,sharedKnowledgePath,sharedExperienceDir,get canceled(){return stopping;},get attached(){return attached();},
    gameTarget(){return nativeGameTarget(instance);},
    retryCleanup(options){return retryNativeGameCleanup(instance,{root,runtimeRoot,python:pythonPath??python,runProcess,...options});},
    start(){
      if(retired)return Promise.reject(new Error('native_game_preparation_retired'));
      if(startTask)return startTask;
      startTask=(async()=>{
        pythonPath=await gamePython(root,python);
        await mkdir(runParent,{recursive:true});
        if(stopping)return {status:'canceled',not_installed:true};
        const installArgs=['start','--install-only','--run-root',runRoot,
          ...(resumeFrom?['--resume-from',resumeFrom]:[]),...(nextFrom?['--next-from',nextFrom,'--next-cleanup',nextCleanup]:[]),
          ...inheritKnowledgeFrom.flatMap(dir=>['--inherit-knowledge-from',dir]),
          ...(knowledgeMode?['--knowledge-mode',knowledgeMode]:[]),
          ...(sharedKnowledgePath?['--shared-knowledge-path',sharedKnowledgePath]:[]),
          ...(sharedExperienceDir?['--shared-experience-dir',sharedExperienceDir]:[])];
        const installed=await runProcess(pythonPath,script,installArgs);
        const installedValue=installed.value??{},installedStatus=installedValue.status;
        if(stopping&&installedStatus!=='installed')return {status:'canceled',not_installed:true};
        if(installedStatus==='no_install_performed'||installedStatus==='stopping')
          return {...installedValue,python:pythonPath,
            ...(installed.code===0&&installed.signal===null?{not_installed:true}:{})};
        if(installed.code!==0||installed.signal!==null||installedStatus!=='installed'){
          const failure=preparationFailure(installedValue.reason,'start-install-only');
          throw await persistPreparationFailure(failure,runRoot,{
            stage:'start-install-only',code:installed.code,signal:installed.signal,business_result:installed.value??null,
            business_result_raw:installed.raw_value??null,helper_close:installed.helper_close??null,
            stderr:installed.stderr??'',stderr_truncated:installed.stderr_truncated===true});
        }
        if(stopping)return {...installedValue,python:pythonPath};
        await mkdir(runRoot,{recursive:true});
        if(stopping)return {...installedValue,python:pythonPath};
        let out=null,err=null,spawnFailure=null;
        try{
          out=await open(join(runRoot,'collector.stdout'),'wx');
          err=await open(join(runRoot,'collector.stderr'),'wx');
          if(stopping)return {...installedValue,python:pythonPath};
          const child=spawnCollectorProcess(pythonPath,[script,'collect','--run-root',runRoot],{
            cwd:import.meta.dirname,shell:false,windowsHide:true,stdio:['ignore',out.fd,err.fd]});
          if(!Number.isSafeInteger(child?.pid)||child.pid<1)throw new Error('collector_pid_unavailable');
          collectorPid=child.pid;collectorChild=child;
          // A spawn error after PID acquisition is reported by bind readiness;
          // retain a listener so Node never treats it as an unhandled event.
          child.on?.('error',()=>{});
        }catch(error){spawnFailure=error;}finally{
          for(const handle of [out,err])if(handle)await handle.close().catch(()=>{});
        }
        if(spawnFailure){
          const failure=preparationFailure(spawnFailure?.message??'collector_spawn_failed','collector-spawn');
          throw await persistPreparationFailure(failure,runRoot,{stage:'collector-spawn',
            error:{name:spawnFailure?.name??'Error',message:typeof spawnFailure?.message==='string'?spawnFailure.message:null},
            collector_pid:collectorPid??null});
        }
        let bound;
        try{bound=await runProcess(pythonPath,script,['bind','--run-root',runRoot,'--collector-pid',String(collectorPid)]);}
        catch(error){
          const failure=preparationFailure(error?.message??'collector_bind_failed','bind');
          throw await persistPreparationFailure(failure,runRoot,{stage:'bind',
            error:{name:error?.name??'Error',message:typeof error?.message==='string'?error.message:null},
            collector_pid:collectorPid});
        }
        const boundValue=bound.value??{};
        if(bound.code!==0||bound.signal!==null||boundValue.status!=='prepared'){
          const failure=preparationFailure(boundValue.reason,'bind');
          throw await persistPreparationFailure(failure,runRoot,{stage:'bind',code:bound.code,signal:bound.signal,
            business_result:bound.value??null,business_result_raw:bound.raw_value??null,helper_close:bound.helper_close??null,
            stderr:bound.stderr??'',stderr_truncated:bound.stderr_truncated===true,collector_pid:collectorPid});
        }
        if(![boundValue.config,boundValue.episode].every(v=>typeof v==='string'&&isAbsolute(v))){
          const failure=preparationFailure('native_game_preparation_paths_unconfirmed','bind');
          throw await persistPreparationFailure(failure,runRoot,{stage:'bind',code:bound.code,signal:bound.signal,
            business_result:bound.value??null,business_result_raw:bound.raw_value??null,helper_close:bound.helper_close??null,
            stderr:bound.stderr??'',stderr_truncated:bound.stderr_truncated===true,collector_pid:collectorPid});
        }
        return {...installedValue,...boundValue,python:pythonPath};
      })().catch(error=>{startFailed=true;throw error;});
      return startTask;
    },
    recoverNoInstall(){
      if(recoveryTask)return recoveryTask;
      recoveryTask=(async()=>{
        if(stopping||retired||attached()||!startTask)throw new Error('native_game_no_install_recovery_not_available');
        try{await startTask;}catch{}
        if(stopping||retired||attached()||!startFailed)throw new Error('native_game_no_install_recovery_not_available');
        const recovered=await recoverNativeGamePreparation(instance,{root,runtimeRoot,python:pythonPath??python,attached,runProcess,
          spawnCollector,spawnProcess});
        // The old attempt is immutable. New start re-verifies OLD read-only and
        // binds its exact process via --resume-from; it never discovers a replacement.
        retired=true;
        return recovered;
      })();
      const pending=recoveryTask;
      pending.catch(()=>{if(recoveryTask===pending)recoveryTask=null;});
      return pending;
    },
    stop({nativeExit}={}){
      stopping=true;
      if(stopTask)return stopTask;
      stopTask=(async()=>{
        await mkdir(runRoot,{recursive:true});
        await writeFile(join(runRoot,'preparation.stop'),'host_stop\n',{flag:'a'});
        let started;try{started=await startTask;}catch{}
        if(!startTask||started?.not_installed)return {not_installed:true};
        // Transport admission precedes worker-owned.json. An admitted worker
        // may fail before taking cleanup ownership, but must still exit before
        // this independent helper is allowed to inspect or withdraw anything.
        if(nativeExit!==undefined){
          const exit=await nativeExit;
          if(nativeCleanupConfirmed(exit))return exit;
          if(exit?.not_started!==true&&exit?.worker_exit_observed!==true)
            throw new Error('native_worker_exit_unconfirmed');
        }else if(attached())throw new Error('native_worker_exit_required');
        pythonPath??=await gamePython(root,python);
        const result=await runProcess(pythonPath,script,['cleanup','--run-root',runRoot,
          ...(collectorPid?['--collector-pid',String(collectorPid)]:[])]);
        const value=result.value??{};
        return {code:result.code,signal:result.signal,native_cleanup_status:value.status,
          native_cleanup_verified:value.native_cleanup_verified===true,native_cleanup:value.native_cleanup,
          ...(result.code===0&&result.signal===null&&(value.not_installed===true||value.no_install_performed===true||
            value.status==='no_install_performed'&&value.native_cleanup?.no_install_performed===true&&
            value.native_cleanup?.fully_withdrawn===true)?{not_installed:true}:{})};
      })();
      return stopTask;
    },
  };
  return instance;
}

export function runHelper(python,script,args,{spawnProcess=spawn,timeoutMs=30000}={}){
  return new Promise((done,reject)=>{
    const child=spawnProcess(python,[script,...args],{stdio:['ignore','pipe','pipe'],windowsHide:true,shell:false});
    let output='',diagnostic='',diagnosticBytes=0,diagnosticTruncated=false,settled=false,timer=null;
    const cap=2*1024*1024;
    const diagnosticDecoder=new StringDecoder('utf8');
    const finishFailure=message=>{
      if(settled)return;
      settled=true;if(timer){clearTimeout(timer);timer=null;}
      reject(new Error(message));
    };
    const fail=()=>finishFailure('native_game_helper_transport_failed');
    const killAndFail=message=>{
      try{child.kill();}catch{}
      finishFailure(message);
    };
    child.on('error',fail);child.stdout.on('error',fail);child.stderr.on('error',fail);
    child.stdout.on('data',chunk=>{
      if(settled)return;
      const text=Buffer.isBuffer(chunk)?chunk.toString('utf8'):String(chunk);
      const remaining=cap-output.length;
      if(text.length>=remaining){
        if(remaining>0)output+=text.slice(0,remaining);
        killAndFail('native_game_helper_output_limit');
      }else output+=text;
    });
    child.stderr.on('data',chunk=>{
      const value=Buffer.isBuffer(chunk)?chunk:Buffer.from(String(chunk),'utf8'),remaining=65536-diagnosticBytes;
      const captured=value.subarray(0,remaining);diagnosticBytes+=captured.length;
      diagnostic+=diagnosticDecoder.write(captured);
      if(value.length>remaining)diagnosticTruncated=true;
    });
    timer=setTimeout(()=>killAndFail('native_game_helper_timeout'),timeoutMs);
    timer.unref?.();
    child.on('close',(code,signal)=>{
      if(settled)return;settled=true;
      if(timer){clearTimeout(timer);timer=null;}
      // A capped stream may end inside a UTF-8 character; omit that incomplete tail.
      if(!diagnosticTruncated)diagnostic+=diagnosticDecoder.end();
      const lines=output.trim().split(/\r?\n/);let value;const raw_value=lines.at(-1);
      try{value=JSON.parse(raw_value);}catch{}
      // Native and collector proof comes from the helper receipt, never its exit alone.
      done({code,signal,value,raw_value,stderr:diagnostic,stderr_truncated:diagnosticTruncated,helper_close:{source:'actual_child_close',exited:true,
        helper_pid:child.pid,helper_spawnfile:child.spawnfile,helper_spawnargs:[...child.spawnargs],
        exitcode:code,signal,helper_exit:{code,signal,helper_exit_observed:true}}});
    });
  });
}

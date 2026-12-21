// A stable broker identity with terminal, disposable ThreeRoleClient generations.
// Starting another session is explicit. A prior game connection requires the
// original worker's complete native withdrawal receipt as well as runtime exit.
import {EventEmitter} from 'node:events';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ThreeRoleClient} from './coordinator.mjs';
import {nativeCleanupConfirmed} from './lean_player_transport.mjs';

const blocked=reason=>({status:'restart_blocked',restart_allowed:false,restart_blocked_reason:reason,
  native_cleanup_verified:false});

export class SessionClient extends EventEmitter {
  constructor({createClient=options=>new ThreeRoleClient(options),restartTimeoutMs=10000,gamePredecessor=null,history=null}={}){
    super();this.createClient=createClient;this.generation=1;this.operationEpoch=0;
    if(!Number.isSafeInteger(restartTimeoutMs)||restartTimeoutMs<1)throw new Error('invalid session restart timeout');
    this.restartTimeoutMs=restartTimeoutMs;
    this.history=history;
    this.historyOwners=new WeakMap();
    this.pending=new Set();this.gameAttempted=false;this.closing=false;this.restarting=false;
    this.install(createClient({gamePredecessor}));
  }
  install(client){
    this.current=client;this.historyPreview=null;
    const event=value=>{if(this.current===client&&!this.restarting)this.emit('event',value);};
    this.forwardEvent=event;client.on('event',event);
  }
  get initialized(){return this.current.initialized;}
  get stopped(){return this.current.stopped;}
  get modelLock(){return this.current.modelLock;}
  get gameBindingRetryAvailable(){return this.current.gameBindingRetryAvailable===true;}
  get store(){return this.current.store;}
  status(){return this.current.status();}
  get activitySession(){return this.current.scripts?.session;}
  roleScripts(args){return this.call('roleScripts',args);}
  record(...args){return this.current.record(...args);}
  call(method,...args){
    if(this.closing||this.restarting)throw new Error('session is closing or rebuilding');
    // Human cleanup surfaces stay reachable after Stop. Save-context listing,
    // status, binding and deletion only touch host-owned bundles, never a live
    // game or native process.
    const stoppedReadOnly=method==='communicationLog'||
      (method==='experience'&&args[1]?.operation==='list')||
      method==='listSaveContexts'||method==='deleteSaveContext'||
      method==='autoSaveContextStatus'||method==='bindAutoSaveContext';
    if(this.current.stopped&&!stoppedReadOnly)throw new Error('session ended; start a new session');
    const client=this.current;
    const task=Promise.resolve(client[method](...args));this.pending.add(task);
    task.then(()=>this.pending.delete(task),()=>this.pending.delete(task));return task;
  }
  initialize(args={}){
    // A configured base directory is reusable; a previous isolated home is not.
    const fresh={...args,...(args.runtime_dir?{runtime_dir:join(args.runtime_dir,'session-'+randomUUID())}:{})};
    const client=this.current;
    return this.call('initialize',fresh).then(result=>{
      // Custom and diagnostic runtimes are never candidates for retention.
      if(this.history&&!fresh.runtime_dir&&client.runtimeRoot&&result?.runtime_dir===client.runtimeRoot){
        this.historyOwners.set(client,client.runtimeRoot);
        this.maintainHistory();
      }
      return result;
    }).catch(async error=>{
      if(this.current===client)try{await this.stop('initialization_failed');}catch{}
      throw error;
    });
  }
  // History I/O is independent of the game and does not join the Stop,
  // worker withdrawal, or restart barriers. Report errors in settings.
  maintainHistory(root){
    this.historyMaintenance=(async()=>{
      if(root)await this.history.markClosed(root);
      const result=await this.history.autoClean();
      this.historyWarning=result?.warning;
    })().catch(()=>{this.historyWarning='history_cleanup_incomplete';});
  }
  finishHistory(client,receipt){
    const root=this.historyOwners.get(client);
    if(!root||root!==client.runtimeRoot||!client.stopped||this.gameCleanupUnconfirmed(client)||
        receipt?.status!=='stopped'||receipt.runtime_cleanup_verified!==true||
        !['saved','skipped'].includes(receipt.persistence?.status)||receipt.persistence?.warnings?.length)return;
    this.historyOwners.delete(client);
    this.maintainHistory(root);
  }
  async historyRequest(method,args){
    if(!this.history||!this.initialized||this.closing||this.restarting)throw new Error('history_unavailable');
    const owner=this.current;
    if(method==='clear'){
      if(this.historyPreview?.client!==owner||this.historyPreview?.token!==args?.preview_token)
        throw new Error('history_preview_expired');
      this.historyPreview=null;
    }
    const result=await this.history[method](args);
    if(method==='configure'&&this.historyWarning==='history_settings_invalid'&&!result.warning)
      this.historyWarning=undefined;
    if(this.current===owner&&!this.closing&&!this.restarting)
      this.historyPreview={client:owner,token:result.preview_token};
    return this.historyWarning&&!result.warning?{...result,warning:this.historyWarning}:result;
  }
  historyStatus(){return this.historyRequest('status');}
  configureHistory(args){return this.historyRequest('configure',args);}
  clearHistory(args){return this.historyRequest('clear',args);}
  login(...args){return this.call('login',...args);}
  cancelLogin(...args){return this.call('cancelLogin',...args);}
  account(...args){return this.call('account',...args);}
  models(...args){return this.call('models',...args);}
  startRoles(...args){return this.call('startRoles',...args);}
  setSelection(...args){return this.call('setSelection',...args);}
  setKnowledgeMode(...args){return this.call('setKnowledgeMode',...args);}
  confirmStart(...args){return this.call('confirmStart',...args);}
  continueNextMission(...args){return this.call('continueNextMission',...args);}
  enterHumanTakeover(...args){return this.call('enterHumanTakeover',...args);}
  exitHumanTakeover(...args){return this.call('exitHumanTakeover',...args);}
  send(...args){return this.call('send',...args);}
  connectGame(...args){
    if(this.closing||this.restarting||this.current.stopped)throw new Error('session is not available');
    const client=this.current;
    // Set before yielding so a connection that actually starts native work stays
    // fail-closed. A rejection that produced no transport/preparation evidence
    // is a pre-native failure and must not create a false restart block.
    this.gameAttempted=true;
    const task=this.call('connectGame',...args);
    task.catch(()=>{
      if(this.current!==client)return;
      const nativeEvidence=client.operator?.transport||client.operator?.transportReady||
        client.nativeGamePreparation||client.currentGameEvidence||client.preparedGame||
        client.gameConfigurationReady||client.runRef;
      if(!nativeEvidence)this.gameAttempted=false;
    });
    return task;
  }
  learningList(...args){return this.call('learningList',...args);}
  learningDetail(...args){return this.call('learningDetail',...args);}
  experience(...args){return this.call('experience',...args);}
  communicationLog(...args){return this.call('communicationLog',...args);}
  listSaveContexts(...args){return this.call('listSaveContexts',...args);}
  deleteSaveContext(...args){return this.call('deleteSaveContext',...args);}
  autoSaveContextStatus(...args){return this.call('autoSaveContextStatus',...args);}
  bindAutoSaveContext(...args){return this.call('bindAutoSaveContext',...args);}
  resolveComputerUseApproval(...args){return this.call('resolveComputerUseApproval',...args);}
  gameCleanupUnconfirmed(client=this.current){
    if(client.stopped&&nativeCleanupConfirmed(client.nativeCleanupExit))return false;
    return !!(this.gameAttempted||client.modelLock?.locked||client.operator?.transport||client.operator?.transportReady||
      client.preparedGame||client.gameConfigurationReady||client.runRef);
  }
  restartBlock(client=this.current){
    if(this.closing)return 'client_closing';
    if(client!==this.current)return 'session_superseded';
    if(!client.stopped||!client.stopTask)return 'stop_not_confirmed';
    if(this.gameCleanupUnconfirmed(client))return 'native_cleanup_unconfirmed';
    return null;
  }
  stop(reason='human_stop'){
    // Every stop cancels a concurrent rebuild, even if the old stop is cached.
    this.operationEpoch++;
    const client=this.current;
    let task;try{task=Promise.resolve(client.stop(reason));}catch(error){task=Promise.reject(error);}
    return task.then(result=>{
      const accepted=result?.status==='stopped'||result?.status==='stopped_with_warnings';
      const reason=accepted?this.restartBlock(client):'stop_not_confirmed';
      return {...result,restart_allowed:!reason,...(reason?{restart_blocked_reason:reason}:{})};
    });
  }
  restartSession(){
    if(this.restarting)return this.restartTask;
    const reason=this.restartBlock();if(reason)return Promise.resolve(blocked(reason));
    const client=this.current,epoch=this.operationEpoch;
    this.restarting=true;
    let timer;
    const timeout=new Promise(resolve=>{timer=setTimeout(()=>{
      // Invalidate the outstanding work before returning. A late cleanup receipt
      // can never install a replacement after this bounded request has failed.
      this.operationEpoch++;resolve(blocked('runtime_cleanup_timeout'));
    },this.restartTimeoutMs);});
    this.restartTask=Promise.race([this.restart(client,epoch),timeout]).finally(()=>{
      clearTimeout(timer);this.restarting=false;
    });
    return this.restartTask;
  }
  async restart(client,epoch){
    try{
      const stopped=await (client.latestStopTask??client.stopTask);
      if(!['stopped','stopped_with_warnings'].includes(stopped?.status))return blocked('stop_not_confirmed');
      if(epoch!==this.operationEpoch||this.closing)return blocked('restart_interrupted_by_stop');
      await Promise.allSettled([...this.pending]);
      const reason=this.restartBlock(client);if(reason)return blocked(reason);
      if(epoch!==this.operationEpoch)return blocked('restart_interrupted_by_stop');
      // Initialization may have created CU after the original stop snapshot.
      // Verify its final lifecycle too, after all old commands have settled.
      if(client.computerUse?.lifecycle){
        const result=await client.computerUse.lifecycle.close();
        if(result?.state!=='released'||result.admission!==false)return blocked('computer_use_cleanup_unconfirmed');
      }
      if(epoch!==this.operationEpoch||this.closing)return blocked('restart_interrupted_by_stop');
      const closed=await client.close();
      if(closed?.status!=='closed')return blocked('runtime_close_unconfirmed');
      if(epoch!==this.operationEpoch||this.closing)return blocked('restart_interrupted_by_stop');
      const replacement=this.createClient({gamePredecessor:client.retiredGamePredecessor?.()??null});
      this.finishHistory(client,stopped);
      client.off('event',this.forwardEvent);
      this.generation++;this.gameAttempted=false;this.install(replacement);
      return {status:'session_reset',initialized:false,session_generation:this.generation,native_cleanup_verified:false};
    }catch{return blocked('runtime_cleanup_unconfirmed');}
  }
  retireSession({stopTask,pending=[]}={}){
    if(this.retireTask)return this.retireTask;
    // Retirement is terminal for this holder. The managed listener may create a
    // different holder only after this receipt, under its own bounded deadline.
    this.closing=true;this.operationEpoch++;
    const client=this.current;
    this.retireTask=(async()=>{
      let confirmed=true,receipt;
      try{receipt=await (stopTask??client.stop('controller_disconnected'));
        if(!['stopped','stopped_with_warnings'].includes(receipt?.status))confirmed=false;}catch{confirmed=false;}
      await Promise.allSettled([...pending,...this.pending]);
      if(client.computerUse?.lifecycle){try{
        const result=await client.computerUse.lifecycle.close();
        if(result?.state!=='released'||result.admission!==false)confirmed=false;
      }catch{confirmed=false;}}
      try{if((await client.close())?.status!=='closed')confirmed=false;}catch{confirmed=false;}
      if(!confirmed)return blocked('runtime_cleanup_unconfirmed');
      if(this.gameCleanupUnconfirmed(client))return blocked('native_cleanup_unconfirmed');
      this.finishHistory(client,receipt);
      return {status:'retired',native_cleanup_verified:nativeCleanupConfirmed(client.nativeCleanupExit),
        gamePredecessor:client.retiredGamePredecessor?.()??null};
    })();
    return this.retireTask;
  }
  close(){
    this.closing=true;this.operationEpoch++;
    return this.current.close();
  }
}

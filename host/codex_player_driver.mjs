// Host-owned model input, independent of Node REPL tool execution contexts.
// No game knowledge, tactics, coordinates, or information-query tools live here.
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {connectLeanPlayer,nativeCleanupConfirmed} from './lean_player_transport.mjs';
import {compactCard} from './information_projection.mjs';
import {PlayerInformationState,encodeInformationInput,compactInformationForModel,normalizeAttackLocationMessages} from './player_information_state.mjs';
import {REFERENCE_TOOL,readPlayerReference,minimapToolResult} from './player_reference.mjs';
import {RoleDelivery,projectDelivery} from './role_delivery.mjs';
import {projectActionFeedback,projectWaitAction} from './delivery_feedback.mjs';

export function actionToolResult(response, success, includePlacementImage, compact=false) {
  const card=response?.feedback?.command_card;
  if(compact&&card?.result){
    const result=compactCard(card.result);
    if(result!==card.result)response={...response,feedback:{...response.feedback,command_card:{...card,result}}};
  }
  const grid = response?.feedback?.placement_grid;
  if (grid?.status !== 'observed') return {success, contentItems:[{type:'inputText', text:JSON.stringify(response)}]};
  const {raster, ...cells} = grid;
  // Compact callers get one ASCII grid. Existing callers keep color
  // rows or their requested PNG and the original per-button tickets.
  const colors = {G:'🟩', R:'🟥', F:'🟨'};
  const haveImage = includePlacementImage && raster?.encoding === 'png_base64' && typeof raster.data === 'string';
  if (!compact && !haveImage && Array.isArray(cells.grid))
    cells.color_rows = cells.grid.map(row => Array.from(row, cell => colors[cell]).join(''));
  const display = {...response, feedback:{...response.feedback, placement_grid:cells}};
  const contentItems = [{type:'inputText', text:JSON.stringify(display)}];
  if (haveImage) {
    contentItems.push({type:'inputImage', imageUrl:'data:image/png;base64,' + raster.data});
  }
  return {success, contentItems};
}

const secretKey=/authorization|cookie|password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token/i;
const privatePayloadKey=/^(reasoning|input|prompt|messages|history|request|response|body|items)$/i;
const modelSelectionKeys=new Set(['model','effort','model_reasoning_effort','reasoning_effort',
  'reasoningEffort','model_provider','model_providers','allowProviderModelFallback']);
function rejectModelSelection(options,source) {
  if(options&&Object.keys(options).some(key=>modelSelectionKeys.has(key)||key.startsWith('model_providers.')))
    throw new Error(`${source} cannot select model or reasoning effort; choose them in the Codex session`);
}
function safeErrorValue(value) {
  if(typeof value==='string')return value
    .replace(/\bBearer\s+[^\s,;"'}]+/gi,'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+/g,'[REDACTED]')
    .replace(/((?:authorization|cookie|password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi,'$1[REDACTED]');
  if(Array.isArray(value))return value.map(safeErrorValue);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>
    [key,secretKey.test(key)?'[REDACTED]':privatePayloadKey.test(key)?'[OMITTED]':safeErrorValue(item)]));
  return value??null;
}
export function safeErrorMetadata(error) {
  if(!error)return null;
  const result={message:safeErrorValue(error.message??String(error))};
  for(const key of ['code','codexErrorInfo','additionalDetails','misalignment','outcomeUnknown','hostExit'])
    if(error[key]!==undefined)result[key]=safeErrorValue(error[key]);
  if(error.data&&typeof error.data==='object') {
    result.data={};
    for(const key of ['type','code','message','httpStatusCode','codexErrorInfo','additionalDetails'])
      if(error.data[key]!==undefined)result.data[key]=safeErrorValue(error.data[key]);
  }
  return result;
}

export class AppServerRpc extends EventEmitter {
  constructor(child, {timeoutMs=45000}={}) {
    super();
    this.child=child; this.timeoutMs=timeoutMs; this.sequence=0; this.pending=new Map();
    this.lines=createInterface({input:child.stdout});
    this.lines.on('line',line=>{
      let message;
      try {message=JSON.parse(line);} catch {this.fail(new Error('invalid app-server message'));return;}
      if (message.method) {this.emit('message',message);return;}
      const pending=this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);clearTimeout(pending.timer);
      if (message.error) {
        const error=new Error(message.error.message);Object.assign(error,message.error);pending.reject(error);
      } else pending.resolve(message.result);
    });
    child.on('error',error=>this.fail(error));
    child.stdin.on('error',error=>this.fail(error));
    child.on('close',(code,signal)=>this.fail(new Error(`app-server closed (${code??signal})`)));
  }
  fail(error) {
    if(typeof error?.message==='string')error.message=safeErrorValue(error.message);
    if (this.failed) return;
    this.failed=error;
    for (const pending of this.pending.values()) {clearTimeout(pending.timer);pending.reject(error);}
    this.pending.clear();this.emit('failure',error);
  }
  send(message) {
    if (this.failed) throw this.failed;
    this.child.stdin.write(JSON.stringify(message)+'\n',error=>{if(error)this.fail(error);});
  }
  request(method,params={}) {
    if(this.failed)return Promise.reject(this.failed);
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.pending.delete(id);
        // The outcome is unknown; callers must not replay this input/action.
        const error=new Error(`app-server response missing: ${method}`);error.outcomeUnknown=true;reject(error);
      },this.timeoutMs);
      this.pending.set(id,{resolve,reject,timer});
      try{this.send({id,method,params});}catch(error){clearTimeout(timer);this.pending.delete(id);reject(error);}
    });
  }
  notify(method,params={}) {this.send({method,params});}
  respond(id,result) {this.send({id,result});}
  async initialize() {
    const result=await this.request('initialize',{
      clientInfo:{name:'scapi',title:'SCAPI Beta',version:'0.1.0-beta.8'},
      capabilities:{experimentalApi:true,explicitGatewayOauth:true,mcpServerOpenaiFormElicitation:true}});
    this.notify('initialized');return result;
  }
}

export const ACTIONS=Object.freeze([
  'select_at','select_box','select_same_type','camera','assign_group','select_group','focus_selected',
  'save_view','recall_view','move_selected','right_click','attack_move','patrol','move_minimap',
  'attack_move_minimap','patrol_minimap','activate_button','target_at','cancel_pending','unload_one',
  'cancel_production','halt_construction','resume_construction','cancel_construction','cancel_research',
  'cancel_upgrade','cancel_morph','cancel_addon','action_chain','wait_until','experience_record','experience_revise','experience_refute',
  'save_game','load_game','restart_mission','finish']);

// Keep the Operator tool and the worker's direct JSONL entry consistent.
// Only test for text, never evaluate the player's decision or rewrite the log.
function operatorActionError(action){
  const {op,purpose}=action;
  if(op!=='finish'&&(op!=='wait_until'||!Object.hasOwn(action,'purpose')))return null;
  const text=typeof purpose==='string'?purpose.replace(/\\(?:[rntfv]|u[0-9a-f]{4}|x[0-9a-f]{2})|[\u115f\u1160\u3164\uffa0]/gi,''):'';
  if(!/[\p{L}\p{N}]/u.test(text))return op==='wait_until'?'wait_purpose_required':'finish_purpose_required';
  return null;
}

export const ACTION_TOOL={type:'function',name:'scapi_action',
  description:'Submit one game action or authored experience. Game information and learning arrive automatically. If operation usage is unknown, look up its authoritative syntax with scapi_reference; known usage needs no lookup.',
  inputSchema:{type:'object',properties:{op:{type:'string',enum:ACTIONS},
    args:{type:'object',description:'For wait_until, wake_on_threat defaults to false. Choose true or name event_kinds to wake on events. Messages from Tactics interrupt either way. Automatic reports stay active.'},
    purpose:{type:'string',description:'Optional for wait_until and other actions. Required only for finish. Supplied text is recorded for review.'},
    compact_feedback:{type:'boolean',description:'Share identical ticket fields in button_base and use one ASCII placement grid.'},
    placement_image:{type:'boolean',description:'Attach a PNG alongside the JSON placement grid.'}},required:['op'],additionalProperties:false}};

export const CONTEXT_READY_TOOL={type:'function',name:'scapi_context_ready',
  description:'Reply only to the current host context-recovery readiness request after processing its restored information. This confirms you can continue; the host restores its own Menu pause automatically.',
  inputSchema:{type:'object',properties:{run_ref:{type:'string'},generation:{type:'string'},ready:{type:'boolean',enum:[true]}},
    required:['run_ref','generation','ready'],additionalProperties:false}};

export class CodexPlayerDriver extends EventEmitter {
  constructor(rpc,options={}) {
    super();
    rejectModelSelection(options,'driver options');
    const {onHostNotice,connectHost=connectLeanPlayer,actionIntervalMs=334,
      compactionTimeoutMs=180000,preservedPauseCheckMs=1000,ownsRpc=true,compactModelInput=false,
      tacticalOwnsMenu=()=>false}=options;
    if(typeof ownsRpc!=='boolean')throw new Error('ownsRpc must be a boolean');
    if(typeof compactModelInput!=='boolean')throw new Error('compactModelInput must be a boolean');
    this.compactModelInput=compactModelInput;
    if(!Number.isFinite(actionIntervalMs)||actionIntervalMs<334)
      throw new Error('actionIntervalMs must preserve the native minimum of 334ms');
    this.actionIntervalMs=actionIntervalMs;this.lastActionDispatch=null;this.actionPace=null;
    this.rpc=rpc;this.ownsRpc=ownsRpc;this.activeTurn=null;this.inputTail=Promise.resolve();
    this.onHostNotice=onHostNotice;this.connectHost=connectHost;this.lastReceipt=null;this.actionTail=Promise.resolve();
    this.tacticalOwnsMenu=tacticalOwnsMenu;
    this.informationState=new PlayerInformationState();this.needsInformationRebase=false;
    this.delivery=new RoleDelivery();
    this.feedbackRun=null;this.feedbackRevisions={};this.inFlightInformation=null;
    if(!Number.isFinite(compactionTimeoutMs)||compactionTimeoutMs<=0)throw new Error('positive compaction timeout required');
    this.compactionTimeoutMs=compactionTimeoutMs;this.protection=null;this.protectionTail=Promise.resolve();
    if(!Number.isFinite(preservedPauseCheckMs)||preservedPauseCheckMs<334)
      throw new Error('preserved pause observation interval must be at least 334ms');
    this.preservedPauseCheckMs=preservedPauseCheckMs;
    this.seenCompactions=new Set();this.hostRun=null;
    this.transport=null;this.transportReady=null;this.gameHostBinding=null;
    this.rpcFailureListener=error=>this.fail(error);
    this.rpcMessageListener=message=>this.receive(message);
    rpc.on('failure',this.rpcFailureListener);
    rpc.on('message',this.rpcMessageListener);
  }
  fail(error) {
    if(typeof error?.message==='string')error.message=safeErrorValue(error.message);
    if(!this.failed){this.failed=error;this.emit('failure',error);}
    this.releaseCompaction();
    if(this.protection?.readyTimer)clearTimeout(this.protection.readyTimer);
    this.stopPreservedPauseWatch();
    this.releaseActionPace();
    this.cleanupHost();
  }
  releaseCompaction() {
    const pending=this.compaction;this.compaction=null;pending?.resolve();
    if(pending?.timer)clearTimeout(pending.timer);
  }
  async hostControl(protection,phase,extra={}) {
    if(this.closing||this.failed)return {status:'rejected',reason:'session_closing',command_sent:false,gameplay_allowed:false};
    const revision=this.nativeControlRevision??0;
    if(this.nativeControlSuspended)return this.deferNativeControl(protection,phase,extra);
    if(!this.transport&&this.transportReady)await this.transportReady;
    if(this.closing||this.failed)return {status:'rejected',reason:'session_closing',command_sent:false,gameplay_allowed:false};
    if(revision!==(this.nativeControlRevision??0)&&!this.nativeControlSuspended)
      return this.supersededNativeControl();
    if(this.nativeControlSuspended)return this.deferNativeControl(protection,phase,extra);
    if(!this.transport?.control)throw new Error('host compaction control unavailable');
    const task=Promise.resolve(this.transport.control({phase,thread_id:this.threadId,run_ref:protection.run,
      generation:protection.generation,item_id:protection.itemId,...extra}));
    this.nativeControlTasks??=new Set();this.nativeControlTasks.add(task);
    let result;try{result=await task;}finally{this.nativeControlTasks.delete(task);}
    if(revision!==(this.nativeControlRevision??0)&&!this.nativeControlSuspended)
      return this.supersededNativeControl(result);
    if(this.nativeControlSuspended||result.status==='deferred')
      return this.deferNativeControl(protection,phase,extra,result);
    this.diagnose('compaction_protection',{phase,threadId:this.threadId,run_ref:protection.run,
      generation:protection.generation,result});
    // A resume notice synchronously wakes pending player commands. Publish it
    // only after the caller validates the receipt and commits the new phase.
    if(!['resumed','externally_resumed'].includes(result.status)&&
       (phase!=='observe_pause'||result.status!=='preserved_pause'))
      this.emit('hostNotice',{type:'compaction_protection',phase,result});
    return result;
  }
  commitResume(p,phase,result) {
    if(this.protection!==p||this.closing||this.failed||this.nativeControlSuspended||
        (this.hostRun??this.informationState.run)!==p.run)
      return this.supersededNativeControl(result);
    p.phase='resumed';
    if(phase==='observe_pause'){
      // Duplicate readiness must now return the observed external resume.
      p.externalResumeConfirmed=true;
      p.readyTask=Promise.resolve(result);
    }
    this.emit('hostNotice',{type:'compaction_protection',phase,result});
    return result;
  }
  supersededNativeControl(result={}) {
    return {...result,status:'deferred',reason:'native_control_superseded',
      command_sent:result.command_sent??null,prior_control_result:result,
      gameplay_allowed:false,automatic_retry:false};
  }
  deferNativeControl(protection,phase,extra={},result={}) {
    this.nativeControlSuspended=true;
    protection.phase='deferred';protection.deferredControl={phase,extra};
    if(protection.readyTimer)clearTimeout(protection.readyTimer);
    this.stopPreservedPauseWatch(protection);this.releaseCompaction();
    return {...result,status:'deferred',reason:'player_control_active',
      command_sent:result.command_sent??(Object.keys(result).length?null:false),
      ...(Object.keys(result).length?{prior_control_result:result}:{}),
      gameplay_allowed:false,automatic_retry:false};
  }
  blocksTacticalCheckpoint() {
    return !!this.compaction||!!this.protection&&this.protection.phase!=='resumed';
  }
  tacticalCompactionDeferred() {
    return this.protection?.phase==='deferred'&&this.protection.tacticalCu===true;
  }
  suspendNativeControl() {
    this.nativeControlSuspended=true;this.nativeControlRevision=(this.nativeControlRevision??0)+1;
    this.stopPreservedPauseWatch();
    if(this.protection&&this.protection.phase!=='resumed'&&!this.tacticalCompactionDeferred())
      this.deferNativeControl(this.protection,this.protection.deferredControl?.phase??'start');
    this.releaseActionPace();
    return Promise.all([...(this.nativeControlTasks??[])]).then(()=>({status:'suspended',gameplay_allowed:false}));
  }
  async resumeNativeControl() {
    if(this.closing||this.failed)throw new Error('cannot resume native control on a stopped driver');
    this.nativeControlSuspended=false;this.nativeControlRevision=(this.nativeControlRevision??0)+1;
    const p=this.protection;if(!p||p.phase!=='deferred')return {status:'ready'};
    // Called only after explicit player return and verified CU release. The
    // same guard identity is reconciled; native unknown inputs are not replayed.
    if(this.tacticalCompactionDeferred()){
      // Native control is about to start. A matching completion can arrive
      // while it is in flight, but can no longer take the no-pause path.
      clearTimeout(p.readyTimer);
      delete p.tacticalCu;
      p.phase='pausing';
    }
    const result=await this.hostControl(p,'start');
    if(this.closing||this.failed)throw new Error('driver stopped during native control resume');
    if(result.status==='deferred')return result;
    if(['resumed','externally_resumed'].includes(result.status)&&result.native_resume_confirmed===true){
      return this.commitResume(p,'start',result);
    }
    if(result.status==='preserved_pause'&&result.ready_confirmed===true){
      p.phase='preserved_pause';this.watchPreservedPause(p);return result;
    }
    if(!['compacting','awaiting_ready'].includes(result.status)||result.pause_confirmed!==true)
      throw new Error('deferred protection reconciliation unconfirmed');
    p.phase='compacting';p.readyTask=null;p.recoveryAccepted=false;
    let resolve;const promise=new Promise(done=>{resolve=done;});
    const timer=setTimeout(()=>{if(this.protection===p&&this.compaction?.id===p.itemId)
      this.fail(new Error('deferred compaction completion missing; protection retained'));},this.compactionTimeoutMs);
    timer.unref?.();this.compaction={id:p.itemId,promise,resolve,timer};
    if(p.compactionCompleted){
      this.completeCompaction({item:{id:p.itemId},turnId:p.turnId});
      await this.recoveryTask;
    }
    return {status:p.phase,gameplay_allowed:false};
  }
  stopPreservedPauseWatch(p=this.protection) {
    if(p?.pauseWatchTimer)clearTimeout(p.pauseWatchTimer);
    if(p)p.pauseWatchTimer=null;
  }
  watchPreservedPause(p) {
    if(this.closing||this.failed||this.protection!==p||p.phase!=='preserved_pause'||p.pauseWatchTimer)return;
    p.pauseWatchTimer=setTimeout(()=>{
      p.pauseWatchTimer=null;
      p.pauseObservationTask=(async()=>{
        if(this.closing||this.failed||this.protection!==p||p.phase!=='preserved_pause')return;
        if(this.hostRun!==p.run||this.informationState.run!==p.run)
          throw new Error('preserved pause run changed; old readiness invalidated');
        const result=await this.hostControl(p,'observe_pause');
        if(this.closing||this.failed||this.protection!==p)return;
        if(result.status==='deferred')return result;
        if(result.status==='externally_resumed'&&result.native_resume_confirmed===true&&result.gameplay_allowed===true) {
          return this.commitResume(p,'observe_pause',result);
        }
        if(result.status!=='preserved_pause')
          throw new Error('preserved pause observation failed: '+(result.reason??result.status));
        this.watchPreservedPause(p);
        return result;
      })();
      p.pauseObservationTask.catch(error=>{if(!this.closing)this.fail(error);});
    },this.preservedPauseCheckMs);
    p.pauseWatchTimer.unref?.();
  }
  startCompaction(p,{late=false}={}) {
    if(typeof p.item?.id!=='string'||!p.item.id) {this.fail(new Error('compaction item identity missing'));return;}
    if(this.compaction?.id===p.item.id||this.seenCompactions.has(p.item.id))return;
    this.seenCompactions.add(p.item.id);
    this.stopPreservedPauseWatch();
    this.compactionGeneration=(this.compactionGeneration??0)+1;
    this.needsInformationRebase=true;
    this.informationRebaseSources=new Set(this.informationState.baselineSources?.()??['observe_view']);
    const run=this.hostRun??this.informationState.run;
    if(this.tacticalOwnsMenu()){
      if(this.protection?.readyTimer)clearTimeout(this.protection.readyTimer);
      const protection={run,itemId:p.item.id,generation:randomUUID(),turnId:p.turnId,phase:'deferred',tacticalCu:true};
      this.protection=protection;
      protection.readyTimer=setTimeout(()=>{if(this.protection===protection)
        this.fail(new Error('operator compaction completion missing during menu handoff'));},this.compactionTimeoutMs);
      protection.readyTimer.unref?.();
      this.diagnose('compaction_started',{threadId:p.threadId,turnId:p.turnId,itemId:p.item.id,
        run_ref:run,generation:protection.generation,start_event_missing:late,pause_deferred:true});
      return;
    }
    if(!run||!this.transport) {
      // An unconnected driver has no game to protect. It still holds input for
      // this item; connecting while compaction is active is forbidden below.
      if(!this.compaction){let resolve;const promise=new Promise(done=>{resolve=done;});
        this.compaction={id:p.item.id,promise,resolve};}
      return;
    }
    this.releaseCompaction();
    if(this.protection?.readyTimer)clearTimeout(this.protection.readyTimer);
    let resolve;const promise=new Promise(done=>{resolve=done;});
    const protection={run,itemId:p.item.id,generation:randomUUID(),phase:'pausing',turnId:p.turnId};
    this.protection=protection;
    const timer=setTimeout(()=>{if(this.protection===protection&&this.compaction)
      this.fail(new Error('compaction completion missing; game protection retained, no command replay'));},this.compactionTimeoutMs);
    timer.unref?.();this.compaction={id:p.item.id,promise,resolve,timer};
    this.releaseActionPace();
    this.diagnose('compaction_started',{threadId:p.threadId,turnId:p.turnId,itemId:p.item.id,
      run_ref:run,generation:protection.generation,start_event_missing:late});
    // Independent of actionTail/inputTail: native publication already in flight
    // may finish, but ordinary queued actions cannot delay the pause control.
    this.protectionTail=this.protectionTail.then(async()=>{
      if(this.closing||this.failed||this.protection!==protection)return;
      const result=await this.hostControl(protection,'start');
      if(this.protection!==protection)return;
      if(result.status==='deferred')return;
      if(result.status!=='compacting'||result.pause_confirmed!==true)
        throw new Error('native compaction Menu pause not confirmed: '+(result.reason??result.status));
      protection.phase='compacting';
    });
    this.protectionTail.catch(error=>{if(!this.closing)this.fail(error);});
  }
  completeCompaction(p) {
    if(!this.seenCompactions.has(p.item.id))this.startCompaction(p,{late:true});
    if(this.protection?.itemId===p.item.id){
      this.protection.compactionCompleted=true;
      if(this.protection.phase==='deferred'){
        if(this.tacticalCompactionDeferred()){
          const protection=this.protection,binding=this.gameHostBinding,generation=++this.compactionGeneration;
          clearTimeout(protection.readyTimer);
          this.protection=null;
          this.lastCompactionWithoutPause=p.item.id;
          this.needsInformationRebase=true;
          this.informationRebaseSources=new Set(this.informationState.baselineSources?.()??['observe_view']);
          this.diagnose('compaction_completed_without_native_pause',{threadId:p.threadId,turnId:p.turnId,itemId:p.item.id});
          if(protection.run&&this.hostRun===protection.run){
            const notice={status:'deferred',expected:false,protection_owned:false,pause_confirmed:false,
              message:'Context organization finished while Interaction held menu control. The host did not open a protection Menu. Read the restored information and complete the current session readiness request when it is delivered.'};
            this.deliver(encodeInformationInput([{protection:notice}]),{recoveryRun:protection.run,
              recoveryGeneration:protection.generation,guard:()=>this.gameHostBinding===binding&&
                !binding?.retiring&&this.compactionGeneration===generation}).catch(()=>{});
          }
        }
        return;
      }
    }
    if(this.seenCompactions.has(p.item.id)&&this.compaction?.id!==p.item.id)return;
    if(this.compaction?.id!==p.item.id)return;
    const protection=this.protection;
    this.lastCompactionItem=p.item.id;
    this.diagnose('compaction_item_completed',{threadId:p.threadId,turnId:p.turnId,itemId:p.item.id,
      success_proven:false});
    this.releaseCompaction();
    if(!protection)return;
    this.recoveryTask=(async()=>{
      await this.protectionTail;
      if(this.protection!==protection||this.closing||this.failed)return;
      const result=await this.hostControl(protection,'complete');
      if(result.status==='deferred')return;
      if(result.status!=='awaiting_ready'||result.pause_confirmed!==true)
        throw new Error('context recovery pause unavailable: '+(result.reason??result.status));
      await this.transport.deliveredThrough(result.delivery_barrier);
      // The barrier includes changes already queued at the pause boundary.
      // Accepted state plus those changes is effective even for static sources.
      await this.inputTail;
      if(this.protection!==protection||this.informationState.run!==protection.run||this.closing||this.failed)return;
      protection.phase='awaiting_ready';
      const recovery=this.informationState.recoveryMessage({run:protection.run,generation:protection.generation});
      recovery.protection={status:'paused',expected:true,reason:'context_compaction',
        protection_owned:result.protection_owned===true,
        message:'Context organization is complete. The game is paused for context protection. Restored records are cached lawful observations with their original times, not new observations. Process them, then confirm ready with scapi_context_ready using this run_ref and generation. The host will release only its own protection Menu and verify resumption before game actions continue.',
        ready_tool:'scapi_context_ready'};
      await this.deliver(encodeInformationInput([recovery]),{recoveryGeneration:protection.generation});
      if(this.protection===protection){
        protection.recoveryAccepted=true;
        protection.readyTimer=setTimeout(()=>{if(this.protection===protection&&protection.phase==='awaiting_ready')
          this.fail(new Error('explicit Agent context readiness missing; protection retained'));},this.compactionTimeoutMs);
        protection.readyTimer.unref?.();
      }
    })();
    this.recoveryTask.catch(error=>{if(!this.closing)this.fail(error);});
  }
  readyForContext(message) {
    const args=message.params.arguments,p=this.protection;
    const reply=result=>this.rpc.respond(message.id,{success:['resumed','externally_resumed','preserved_pause'].includes(result.status),
      contentItems:[{type:'inputText',text:JSON.stringify(result)}]});
    if(!p||!args||Object.keys(args).some(key=>!['run_ref','generation','ready'].includes(key))||
        args.ready!==true||args.run_ref!==p.run||args.generation!==p.generation) {
      reply({status:'rejected',reason:'no_matching_context_readiness_request',command_sent:false});return;
    }
    if(p.readyTask){p.readyTask.then(reply,error=>reply({status:'failed',reason:'context_readiness_failed'}));return;}
    if(p.phase!=='awaiting_ready') {
      reply({status:'rejected',reason:'no_matching_context_readiness_request',command_sent:false});return;
    }
    p.readyTask=(async()=>{
      await this.recoveryTask;
      if(this.failed||this.closing||this.protection!==p||!p.recoveryAccepted||this.informationState.run!==p.run)
        return {status:'rejected',reason:'stale_context_readiness',command_sent:false};
      const result=await this.hostControl(p,'ready',{ready:true});
      if(this.protection!==p)return {status:'rejected',reason:'superseded_context_readiness',command_sent:false};
      if(result.status==='deferred')return result;
      if(result.status==='resumed'&&result.native_resume_confirmed===true&&result.gameplay_allowed===true) {
        clearTimeout(p.readyTimer);
        return this.commitResume(p,'ready',result);
      }
      if(result.status==='preserved_pause'&&result.ready_confirmed===true){
        clearTimeout(p.readyTimer);p.phase='preserved_pause';this.watchPreservedPause(p);return result;
      }
      throw new Error('native game resume not confirmed: '+(result.reason??result.status));
    })();
    p.readyTask.then(reply,error=>{reply({status:'failed',reason:'context_readiness_failed',command_sent:false});
      if(!this.closing)this.fail(error);});
  }
  releaseActionPace() {
    const pending=this.actionPace;this.actionPace=null;
    if(pending){clearTimeout(pending.timer);pending.resolve();}
  }
  async waitForActionSlot() {
    const wait=this.lastActionDispatch===null?0:this.lastActionDispatch+this.actionIntervalMs-performance.now();
    if(wait<=0)return;
    await new Promise(resolve=>{
      const timer=setTimeout(()=>{this.actionPace=null;resolve();},Math.ceil(wait));
      this.actionPace={timer,resolve};
    });
  }
  rememberActionFeedback(response) {
    const feedback=response?.feedback,revision=feedback?.revision;
    if(!Number.isSafeInteger(revision)||revision<0)return;
    const run=this.informationState.run;
    if(this.feedbackRun!==run){this.feedbackRun=run;this.feedbackRevisions={};}
    for(const [field,source] of [['selection','current_selection'],['command_card','command_card']]) {
      const item=feedback[field];
      if(item?.fresh===true&&item.result&&item.result.status!=='outcome_unknown'&&
          revision>=(this.feedbackRevisions[source]??-1)) {
        this.feedbackRevisions[source]=Math.max(this.feedbackRevisions[source]??-1,revision);
        this.informationState.rememberFeedback?.(source,item);
      }
    }
    const pending=this.inFlightInformation;
    if(pending) {
      const superseded=pending.records.filter(row=>row.run===this.feedbackRun&&
        row.revision<(this.feedbackRevisions[row.source]??-1));
      if(superseded.length)this.diagnose('model_input_already_started_with_superseded_current_records',{
        delivery_ids:pending.ids,records:superseded,revocation_possible:false});
    }
  }
  currentRecordMetadata(messages) {
    return messages.flatMap(message=>(message.records??message.observations??[])
      .filter(record=>['current_selection','command_card'].includes(record?.source)&&
        Number.isSafeInteger(record.feedback_revision)&&record.feedback_revision>=0)
      .map(record=>({source:record.source,revision:record.feedback_revision,
        run:message.run_ref??this.informationState.run})));
  }
  filterSupersededCurrentRecords(text,messages) {
    const superseded=[],omittedRecords=Object.create(null);
    const output=messages.map(message=>{
      if(typeof message.delivery_id!=='string')return message;
      if(message.run_ref!==undefined&&message.run_ref!==this.feedbackRun)return message;
      const key=Array.isArray(message.records)?'records':Array.isArray(message.observations)?'observations':null;
      if(!key)return message;
      const records=message[key].filter((record,index)=>{
        if(!['current_selection','command_card'].includes(record?.source))return true;
        const revision=record?.feedback_revision,fresh=this.feedbackRevisions[record?.source];
        if(!Number.isSafeInteger(revision)||revision<0||fresh===undefined||revision>=fresh)return true;
        superseded.push({source:record.source,revision,freshRevision:fresh});
        if(typeof message.delivery_id==='string') {
          const omitted=omittedRecords[message.delivery_id]??=[];
          omitted.push({index,source:record.source,feedback_revision:revision});
        }
        return false;
      });
      return records.length===message[key].length?message:{...message,[key]:records};
    });
    return {text:superseded.length?encodeInformationInput(output):text,messages:output,superseded,omittedRecords};
  }
  diagnose(kind,details) {this.emit('diagnostic',{kind,...details});}
  actionTiming(message,phase) {
    if(message.params?.tool==='scapi_action')this.diagnose('action_timing',{
      phase,callId:message.id??null,op:message.params.arguments?.op??null,monotonic_ms:performance.now(),
      ...(phase==='rpc_result_sent'?{boundary:'app_server_write'}:{})});
  }
  async beforeActionReply(message,transport,response) {
    const delivery=transport.inputBeforeResult?.(response?.id);
    if(!delivery||this.closing||this.failed||response?.result?.status==='outcome_unknown')return;
    const sent=()=>this.activeToolCall?.inputWrite?.ids.includes(delivery);
    // Let already runnable delivery work submit its RPC. An older in-flight
    // input or compaction may still block it. Never await a model receipt,
    // the delivery tail, or an action-dependent callback here.
    if(!sent())await new Promise(resolve=>setImmediate(resolve));
    const write=sent()?this.activeToolCall.inputWrite:null;
    this.diagnose('action_input_order',{callId:message.id,requestId:response.id,
      delivery_id:delivery,method:write?.method??null,submitted_before_result:!!write,
      submitted_ms:write?.at??null,monotonic_ms:performance.now()});
  }
  replyAction(message,result) {
    this.rpc.respond(message.id,result);
    this.actionTiming(message,'rpc_result_sent');
  }
  recordAction(call,response,{status='outcome_unknown',reason=null}={}) {
    const result=response?.result;
    const failedStep=Number.isSafeInteger(result?.failed_step)&&Array.isArray(result.steps)?
      result.steps.find(step=>step?.index===result.failed_step):null;
    const nativeError=result?.error_text??failedStep?.result?.error_text;
    const detail={op:typeof call.params?.arguments?.op==='string'?call.params.arguments.op:null,
      callId:call.id??null,
      status:typeof result?.status==='string'?result.status:status,
      reason:typeof result?.reason==='string'?safeErrorValue(result.reason):reason,
      id:typeof response?.id==='string'||typeof response?.id==='number'?response.id:null,
      ...(ACTIONS.includes(failedStep?.op)?{failed_op:failedStep.op,
        failed_status:failedStep.result?.status,failed_step:result.failed_step}:{}),
      ...(typeof nativeError==='string'&&nativeError.trim()?{
        error_text:safeErrorValue(nativeError).replace(/[\u0000-\u001f\u007f\s]+/g,' ').trim().slice(0,240)}:{})};
    this.lastActionResolution=detail;this.diagnose('action_resolution',detail);
  }
  cleanupHost() {
    // A startup failure may precede discovery of the original host handle.
    // Attaching it later must still close that same process exactly once.
    if(this.transport&&!this.hostCleanup) {
      const transport=this.transport;
      this.hostCleanup=Promise.resolve().then(async()=>{
        const exit=await transport.endInput();
        const hostExit={code:Number.isInteger(exit?.code)?exit.code:null,
          signal:typeof exit?.signal==='string'?exit.signal:null};
        this.diagnose('host_exit',{...hostExit,native_cleanup_verified:exit?.native_cleanup_verified===true});
        if(hostExit.code!==0||hostExit.signal!==null){
          const error=new Error('player host did not exit normally');
          error.code='host_exit_failed';error.hostExit=hostExit;throw error;
        }
        return exit;
      });
      this.hostCleanup.catch(error=>this.emit('cleanupFailure',error));
    }
    return this.hostCleanup;
  }
  _assertCanBindThread({allowPending=false}={}) {
    if(this.failed||this.closing)throw new Error('cannot bind a closing or failed player driver');
    if(this.threadId||this.transport||this.transportReady||(!allowPending&&this.threadStartPending))
      throw new Error('player driver already bound, connecting, or starting a thread');
  }
  _bindThread(started) {
    if(typeof started?.thread?.id!=='string'||!started.thread.id.trim())
      throw new Error('trusted thread/start response requires a nonempty thread id');
    this.threadId=started.thread.id;
    // Observed startup metadata only; later input always follows Codex's session settings.
    this.effective=Object.freeze({model:started.model,effort:started.reasoningEffort});
    this.diagnose('session_start_effective',this.effective);
    return started;
  }
  adoptThread(started,options={}) {
    this._assertCanBindThread();
    rejectModelSelection(options,'driver adoption options');
    const {expectedInstructionSources=[]}=options;
    const sources=started?.instructionSources;
    if(!Array.isArray(expectedInstructionSources)||expectedInstructionSources.some(source=>
        typeof source!=='string'||!source.trim()))
      throw new Error('expectedInstructionSources must be an explicit string allowlist');
    if(!Array.isArray(sources)||sources.some(source=>typeof source!=='string'||!source.trim()))
      throw new Error('trusted thread/start response must include instructionSources');
    if(sources.some(source=>!expectedInstructionSources.includes(source)))
      throw new Error('thread instructionSources contain an unapproved source');
    const result=this._bindThread(started);
    this.instructionSources=Object.freeze([...sources]);
    return result;
  }
  async start(options={}) {
    this._assertCanBindThread();
    rejectModelSelection(options,'driver start options');
    const {cwd,config={},baseInstructions,developerInstructions}=options;
    const sessionConfig={...config};
    rejectModelSelection(sessionConfig,'driver config');
    this.threadStartPending=true;
    try {
      await this.rpc.initialize();
      this._assertCanBindThread({allowPending:true});
      const started=await this.rpc.request('thread/start',{
        cwd,config:sessionConfig,
        ephemeral:true,approvalPolicy:'never',sandbox:'read-only',experimentalRawEvents:true,
        ...(baseInstructions===undefined?{}:{baseInstructions}),
        ...(developerInstructions===undefined?{}:{developerInstructions}),dynamicTools:[ACTION_TOOL,REFERENCE_TOOL,CONTEXT_READY_TOOL]});
      this._assertCanBindThread({allowPending:true});
      // Legacy synthetic callers do not provide instructionSources. New client
      // adoption must use adoptThread's strict source gate instead.
      return this._bindThread(started);
    } finally {this.threadStartPending=false;}
  }
  receive(message) {
    const p=message.params??{};
    if(p.threadId!==this.threadId) {
      if(message.id!==undefined&&p.threadId===undefined) {
        this.rpc.send({id:message.id,error:{code:-32601,message:'Unsupported host request'}});
        this.fail(new Error('required app-server host request unsupported: '+message.method));
      }
      return;
    }
    if(['function_call','custom_tool_call'].includes(p.item?.type)) {
      // Raw event opt-in is used only for executable public tool inputs.
      // No reasoning/message/output/encrypted metadata is retained here.
      const item=p.item;
      this.diagnose('public_tool_code',{threadId:p.threadId,turnId:p.turnId??null,
        itemType:item.type,callId:item.call_id??null,name:item.name,namespace:item.namespace??null,
        input:item.type==='custom_tool_call'?item.input:item.arguments});
      return;
    }
    if(/raw/i.test(message.method)||['reasoning','message','function_call_output','custom_tool_call_output'].includes(p.item?.type))
      return;
    if(message.method==='turn/started') {
      this.activeTurn=p.turn.id;
    }
    if(message.method==='item/started'&&p.item?.type==='contextCompaction') {
      this.startCompaction(p);
    }
    if(message.method==='item/completed'&&p.item?.type==='contextCompaction') {
      this.completeCompaction(p);
    }
    if(message.method==='thread/compacted') {
      this.diagnose('thread_compacted',{threadId:p.threadId,turnId:p.turnId});
      // Deprecated, unbound completion is not permission to resume or accept
      // readiness for a different contextCompaction item.
    }
    if(message.method==='error') {
      const detail={threadId:p.threadId,turnId:p.turnId,willRetry:p.willRetry,
        error:safeErrorMetadata(p.error)};
      this.diagnose('server_error',detail);
      if(p.willRetry!==true){
        const error=new Error(detail.error?.message??'app-server turn failed');
        error.diagnostic=detail;this.fail(error);
      }
    }
    if(message.method==='turn/completed') {
      this.lastCompletedTurn=p.turn.id;
      if(this.activeTurn===p.turn.id)this.activeTurn=null;
      this.diagnose('turn_completed',{threadId:p.threadId,turnId:p.turn.id,status:p.turn.status,
        error:safeErrorMetadata(p.turn.error)});
      if(p.turn.status==='failed') {
        const error=new Error(safeErrorValue(p.turn.error?.message??'app-server turn failed without error details'));
        error.diagnostic={threadId:p.threadId,turnId:p.turn.id,status:'failed',error:safeErrorMetadata(p.turn.error)};
        this.fail(error);
      }
      if(p.turn.status==='completed'&&this.compaction)
        this.fail(new Error('turn completed without matching compaction completion; protection retained'));
    }
    if(message.method==='item/tool/call') {
      this.diagnose('public_tool_call',{callId:message.id??null,tool:p.tool,namespace:p.namespace??null,
        arguments:p.arguments});
      if(p.tool==='scapi_context_ready'&&(p.namespace==null||p.namespace==='')) {
        this.readyForContext(message);return;
      }
      if(p.tool==='scapi_reference'&&(p.namespace==null||p.namespace==='')) {
        const gameBinding=this.gameHostBinding;
        const args=p.arguments,source=args&&Object.hasOwn(args,'source')?args.source:'manual';
        const reply=(result,extra={})=>{
          const text=JSON.stringify(result);
          this.diagnose('reference_resolution',{callId:message.id??null,
            mode:['index','op','topic'].includes(args?.mode)?args.mode:null,
            op:result.op??null,topic:result.topic??null,status:result.status,reason:result.reason??null,
            source:result.source??(['manual','knowledge','tips','terrain','minimap'].includes(source)?source:null),bytes:Buffer.byteLength(text),...extra});
          this.rpc.respond(message.id,source==='minimap'?minimapToolResult(result):
            {success:result.status==='ok',contentItems:[{type:'inputText',text}]});
        };
        const closing=()=>this.closing||this.failed||gameBinding?.retiring||gameBinding!==this.gameHostBinding;
        if(closing())reply({status:'rejected',reason:'session_closing',automatic_retry:false});
        else if(source==='manual') {
          if(args&&typeof args==='object'&&!Array.isArray(args)) {
            const {source:ignored,...request}=args;
            reply(readPlayerReference(request));
          } else reply(readPlayerReference(args));
        } else if(['knowledge','tips','terrain','minimap'].includes(source)) {
          this.actionTail=this.actionTail.then(async()=>{
            if(closing()){reply({status:'rejected',reason:'session_closing',automatic_retry:false});return;}
            await this.transportReady;
            if(closing()){reply({status:'rejected',reason:'session_closing',automatic_retry:false});return;}
            this.activeToolCall={callId:message.id??null,tool:'scapi_reference'};
            const response=await this.transport.request({op:'reference_read',args});
            if(!response?.result||typeof response.result!=='object')throw new Error('invalid reference response');
            reply(response.result,{id:response.id??null});
          }).catch(error=>{
            reply({status:'unavailable',reason:'reference_transport_unavailable',automatic_retry:false},
              {error:safeErrorMetadata(error)});
            if(!closing())this.fail(error);
          }).finally(()=>{this.activeToolCall=null;});
        } else reply({status:'unavailable',reason:'unsupported_reference_source',automatic_retry:false});
        return;
      }
      this.actionTiming(message,'action_received');
      const gameBinding=this.gameHostBinding;
      const retired=()=>gameBinding?.retiring||gameBinding!==this.gameHostBinding;
      const protectedNow=()=>retired()||this.nativeControlSuspended||this.compaction||this.protection&&this.protection.phase!=='resumed';
      if(this.closing||this.actionBusy||this.failed||protectedNow()) {
        const reason=this.closing||this.failed?'session_closing':protectedNow()?'context_protection_active':'busy';
        this.recordAction(message,null,{status:'rejected',reason});
        this.replyAction(message,{success:false,contentItems:[{type:'inputText',text:JSON.stringify({
          status:'rejected',reason,command_sent:false})}]});return;
      }
      this.actionBusy=true;
      const deliveryRevision=this.delivery.revision;
      const feedback=value=>this.delivery.revision===0?value:
        projectActionFeedback(value,this.delivery.since(deliveryRevision));
      const op=p.arguments?.op;
      const interruptible=['action_chain','wait_until'].includes(op)?
        {id:randomUUID(),op,turnId:p.turnId,controller:new AbortController(),args:p.arguments.args}:null;
      this.interruptible=interruptible;
      if(op==='wait_until')this.onWaitStart?.(interruptible);
      this.actionTail=this.actionTail.then(async()=>{
        if(this.failed){
          this.recordAction(message,null,{status:'rejected',reason:'session_closing'});
          this.replyAction(message,{success:false,contentItems:[{type:'inputText',text:JSON.stringify({
            status:'rejected',reason:'session_closing',command_sent:false})}]});return;
        }
        if(p.tool!=='scapi_action'||(p.namespace!=null&&p.namespace!=='')||!ACTIONS.includes(p.arguments?.op)) {
          this.replyAction(message,{success:false,contentItems:[{type:'inputText',text:'Unsupported game action'}]});return;
        }
        if (['placement_image','compact_feedback'].some(key=>Object.hasOwn(p.arguments,key)&&typeof p.arguments[key]!=='boolean')) {
          this.replyAction(message, actionToolResult({status:'rejected',reason:'invalid_public_arguments',
            command_sent:false}, false));return;
        }
        const reason=operatorActionError(p.arguments);
        if(reason){
          const response={result:{status:'rejected',reason,command_sent:false,automatic_retry:false}};
          this.recordAction(message,response);
          this.replyAction(message,actionToolResult(response,false));
          return;
        }
        await this.transportReady;
        if(this.closing||this.failed||protectedNow()) {
          const reason=protectedNow()?'context_protection_active':'session_closing';
          this.recordAction(message,null,{status:'rejected',reason});
          this.replyAction(message,{success:false,contentItems:[{type:'inputText',text:JSON.stringify({
            status:'rejected',reason,command_sent:false})}]});return;
        }
        const isPassiveWait=p.arguments?.op==='wait_until';
        if(!isPassiveWait){
          this.actionTiming(message,'pace_begin');
          await this.waitForActionSlot();
          this.actionTiming(message,'pace_end');
        }
        if(this.closing||this.failed||protectedNow()) {
          const reason=protectedNow()?'context_protection_active':'session_closing';
          this.recordAction(message,null,{status:'rejected',reason});
          this.replyAction(message,{success:false,contentItems:[{type:'inputText',text:JSON.stringify({
            status:'rejected',reason,command_sent:false})}]});return;
        }
        const previousId=this.transport.result?.()?.id??null;
        const transport=this.transport;
        let response;
        try {
          this.activeToolCall={callId:message.id??null,tool:p.tool};
          if(!isPassiveWait)this.lastActionDispatch=performance.now();
          const {placement_image, compact_feedback, ...action} = p.arguments;
          response=await transport.request(projectWaitAction(action,this.delivery.since(deliveryRevision)),
            {signal:interruptible?.controller.signal});
          if(p.arguments?.op==='action_chain')this.lastActionDispatch=performance.now();
        } catch(error) {
          if(retired()){
            this.replyAction(message,{success:false,contentItems:[{type:'inputText',text:JSON.stringify({
              result:{status:'outcome_unknown',reason:'game_episode_retired',automatic_retry:false}})}]});return;
          }
          // The command response can be known even when its information-delivery
          // fence failed. Retain it only when it belongs to a new request id.
          let retained;
          try{retained=transport.result?.();}catch{}
          const known=retained?.type==='response'&&retained.id!=null&&retained.id!==previousId&&
            typeof retained.result?.status==='string'&&retained.result.status!=='outcome_unknown';
          if(known)this.rememberActionFeedback(retained);
          this.recordAction(message,known?retained:null,{reason:known?'known_response_before_delivery_failure':'transport_request_failed'});
          this.replyAction(message,actionToolResult(
            known?feedback(retained):{result:{status:'outcome_unknown',automatic_retry:false}}, !!known, p.arguments.placement_image === true,
            p.arguments.compact_feedback===true));
          throw error;
        }
        if(!retired()){this.rememberActionFeedback(response);this.recordAction(message,response);}
        if(!retired()){
          // Optional ordering evidence must not swallow a known game result.
          try{await this.beforeActionReply(message,transport,response);}
          catch(error){
            try{this.diagnose('action_input_order_unavailable',{callId:message.id,message:error.message});}
            catch{} // An auxiliary diagnostic listener may itself have failed.
          }
        }
        // A game result belongs to the pending tool call, not another user turn.
        this.replyAction(message,actionToolResult(feedback(response), true, p.arguments.placement_image === true,
          p.arguments.compact_feedback===true));
      }).catch(error=>{if(!retired())this.fail(error);}).finally(()=>{
        if(this.interruptible===interruptible)this.interruptible=null;
        this.activeToolCall=null;this.actionBusy=false;
      });
    } else if(message.id!==undefined) {
      // This driver does not execute unrelated server requests or autoapprove them.
      this.rpc.send({id:message.id,error:{code:-32601,message:'Unsupported host operation'}});
    }
    this.emit('notification',message);
  }
  deliveryChanged(previous){
    this.informationState.recentThreats=this.informationState.recentThreats.filter(e=>this.delivery.allowsEvent(e.kind,e));
    const wait=this.interruptible;
    if(wait?.op==='wait_until'&&!wait.controller.signal.aborted){
      const action={op:wait.op,args:wait.args};
      // A worker already polling a now-muted condition cannot be retargeted.
      // Cancel only that wait. Never cancel a command chain or consume mail.
      const before=projectWaitAction(action,previous),after=projectWaitAction(before,this.delivery);
      if(JSON.stringify(before.args)!==JSON.stringify(after.args))wait.controller.abort('operator_interrupt');
    }
  }
  deliver(text,{recoveryGeneration=null,recoveryRun=null,guard=null,restore=null}={}) {
    const revision=this.delivery.revision;
    let incomingMessages,filteredEmpty=false;
    try{
      const original=JSON.parse(text);
      incomingMessages=normalizeAttackLocationMessages(original);
      if(incomingMessages!==original){
        filteredEmpty=incomingMessages.length===0;
        text=encodeInformationInput(incomingMessages);
      }
    }catch(error){return Promise.reject(error);}
    // Once close() owns the driver, no later caller may enqueue more model
    // input behind a still-running tail. Queued work that already entered the
    // tail is checked again immediately before every turn/start or turn/steer.
    if(this.closing)return Promise.reject(new Error('model-input session closing'));
    const task=this.inputTail.then(async()=>{
      if(guard&&!guard())return {status:'superseded'};
      if(this.failed)throw this.failed;
      if(this.closing)throw new Error('model-input session closing');
      if(!this.threadId)throw new Error('model thread not initialized');
      if(filteredEmpty)return {status:'filtered_onscreen_location'};
      if(!recoveryGeneration)for(const message of incomingMessages) {
        const liveRun=message.current_run_ref??(message.historical===true?null:message.run_ref);
        if(typeof liveRun!=='string'||!liveRun)continue;
        if(this.protection&&liveRun!==this.protection.run) {
          if(this.tacticalCompactionDeferred()&&!this.protection.run)this.protection.run=liveRun;
          else if(this.protection.phase!=='resumed') {
            this.fail(new Error('game run changed during context protection; old readiness invalidated'));
            throw this.failed;
          }else{
            this.protection=null;this.seenCompactions.clear();
          }
        }
        // Host identity is known before model acceptance. Compaction triggered
        // by the first input must not let a connected session arm unprotected
        // merely because its staged model cache has not committed yet.
        this.hostRun=liveRun;
      }
      while(this.compaction){
        await this.compaction.promise;
        if(guard&&!guard())return {status:'superseded'};
        if(this.failed)throw this.failed;
        if(this.closing)throw new Error('model-input session closing');
      }
      if(recoveryGeneration) {
        if(!recoveryRun&&this.protection?.generation!==recoveryGeneration)return {superseded:true};
        const run=recoveryRun??this.protection.run;
        if(recoveryRun&&this.informationState.run!==run)return {superseded:true};
        const notice=JSON.parse(text)[0].protection;
        text=encodeInformationInput([{...this.informationState.recoveryMessage({run,
          generation:recoveryGeneration}),protection:notice}]);
      }
      if(restore){
        const state=this.informationState;
        if(!state.run||guard&&!guard())return {status:'superseded'};
        const snapshot=state.recoveryMessage();
        const records=snapshot.records.filter(r=>!restore.allowsSource(r.source)&&this.delivery.allowsSource(r.source));
        const batch=[];
        if(!restore.allows('status')&&this.delivery.allows('status')&&snapshot.context){
          // A refresh has no Python delivery identity. Reusing the startup
          // ID here could deduplicate this entire local snapshot as a retry.
          const {delivery_id,...context}=snapshot.context;
          batch.push({...context,restored_from_cache:true});
        }
        if(records.length)batch.push({type:'information',run_ref:state.run,records});
        if(!batch.length)return {status:'no_cached_state'};
        text=encodeInformationInput(batch);
      }
      const messages=JSON.parse(text);
      const ids=messages.map(x=>x.delivery_id).filter(x=>typeof x==='string');
      // Python's one-inflight delivery protocol needs only the latest receipt,
      // not an ever-growing in-memory history of all observations.
      if(ids.length&&JSON.stringify(ids)===this.lastReceipt?.key)return this.lastReceipt;
      const filtered=this.filterSupersededCurrentRecords(text,messages);
      if(filtered.superseded.length)this.diagnose('superseded_current_records',{
        delivery_ids:ids,records:filtered.superseded});
      const preparedGeneration=this.compactionGeneration??0;
      // The wire baseline must continue through hidden patches. A cached
      // refresh is only a projection, never the next wire baseline.
      const prepared=restore?{text,commit:()=>{}}:this.informationState.prepare(filtered.text,
        {rebase:this.needsInformationRebase,rebaseSources:this.informationRebaseSources});
      let modelText;
      const prepareInput=()=>{
        const policy=this.delivery.since(revision);
        let visible=prepared.text;
        if(!policy.allEnabled){
          const batch=projectDelivery(JSON.parse(visible),policy);
          if(!batch.length)return null;
          visible=encodeInformationInput(batch);
        }
        modelText=this.compactModelInput?compactInformationForModel(visible,
          restore||this.needsInformationRebase?null:this.informationState):visible;
        return [{type:'text',text:modelText}];
      };
      const commit=()=>{
        prepared.commit();
        const policy=this.delivery.since(revision);
        if(!policy.allEnabled)this.informationState.recentThreats=
          this.informationState.recentThreats.filter(e=>policy.allowsEvent(e.kind,e));
      };
      const muted=()=>{
        commit();
        const receipt={status:'filtered_by_role',key:JSON.stringify(ids),modelInputBytes:0,
          hostInputBytes:Buffer.byteLength(text),omitted_records:filtered.omittedRecords};
        if(ids.length)this.lastReceipt=receipt;
        return receipt;
      };
      let receipt;
      const requestInput=(method,params)=>{
        const pending=this.rpc.request(method,params);
        if(ids.length&&this.activeToolCall?.tool==='scapi_action')
          this.activeToolCall.inputWrite={ids,method,at:performance.now()};
        return pending;
      };
      const inFlight={ids,records:this.currentRecordMetadata(filtered.messages)};
      this.inFlightInformation=inFlight;
      try {
        if(guard&&!guard())return {status:'superseded'};
        if(this.closing)throw new Error('model-input session closing');
        let input=prepareInput();
        if(!input)return muted();
        if(this.activeTurn) {
          const expectedTurnId=this.activeTurn;
          try {
            if(this.closing)throw new Error('model-input session closing');
            receipt=await requestInput('turn/steer',{threadId:this.threadId,expectedTurnId,input});
          } catch(error) {
            // Only a definitive server precondition rejection permits a new turn.
            // Timeout/disconnect remains unknown and is never replayed.
            if(error.outcomeUnknown||!Number.isInteger(error.code)||
                !/no active turn|no turn is active|turn.*(mismatch|does not match|not active)|not.*active.*turn/i.test(error.message))throw error;
            if(guard&&!guard())return {status:'superseded'};
            if(this.failed)throw this.failed;
            if(this.closing)throw new Error('model-input session closing');
            this.activeTurn=null;
            if(this.closing)throw new Error('model-input session closing');
            input=prepareInput();
            if(!input)return muted();
            receipt=await requestInput('turn/start',{threadId:this.threadId,input});
            this.activeTurn=this.lastCompletedTurn===receipt.turn.id?null:receipt.turn.id;
          }
        } else {
          if(this.closing)throw new Error('model-input session closing');
          receipt=await requestInput('turn/start',{threadId:this.threadId,input});
          this.activeTurn=this.lastCompletedTurn===receipt.turn.id?null:receipt.turn.id;
        }
        if(this.failed)throw this.failed;
        if(this.closing)throw new Error('model-input session closing');
      } catch(error) {
        if(guard&&!guard())return {status:'superseded'};
        this.diagnose('model_input_error',{threadId:this.threadId,turnId:this.activeTurn,
          error:safeErrorMetadata(error)});
        throw error;
      } finally {
        if(this.inFlightInformation===inFlight)this.inFlightInformation=null;
      }
      if(guard&&!guard())return {status:'superseded'};
      commit();
      if(restore){
        // Recovery omits transient effects. The next live view must therefore
        // include unchanged fields before dependent patches can resume.
        if(messages.some(m=>m.records?.some(r=>r.source==='observe_view')))this.informationState.viewNeedsRefresh=true;
      }
      const deliveredSources=prepared.deliveredSources??(prepared.hasView?['observe_view']:[]);
      if(preparedGeneration===(this.compactionGeneration??0)){
        for(const source of deliveredSources)this.informationRebaseSources?.delete(source);
        if(deliveredSources.length&&(!this.informationRebaseSources||!this.informationRebaseSources.size))
          this.needsInformationRebase=false;
      }else if(this.needsInformationRebase){
        // A source first accepted while compaction began still needs a later
        // complete model baseline; unknown input never reaches this commit.
        for(const source of deliveredSources)this.informationRebaseSources?.add(source);
      }
      const inputMetrics={modelInputBytes:Buffer.byteLength(modelText),
        hostInputBytes:Buffer.byteLength(text),informationRebased:prepared.rebased===true,
        supersededCurrentRecords:filtered.superseded.length,omitted_records:filtered.omittedRecords};
      const acceptedReceipt={key:JSON.stringify(ids),turnId:receipt.turnId??receipt.turn?.id,...inputMetrics};
      if(ids.length)this.lastReceipt=acceptedReceipt;
      if(this.delivery.revision===revision)this.onAcceptedInput?.(modelText);
      else {
        const stillVisible=projectDelivery(JSON.parse(modelText),this.delivery.since(revision));
        if(stillVisible.length)this.onAcceptedInput?.(encodeInformationInput(stillVisible));
      }
      this.emit('delivered',{delivery_ids:ids,turnId:receipt.turnId??receipt.turn?.id,...inputMetrics});
      return acceptedReceipt;
    });
    this.inputTail=task.catch(error=>{if(!this.closing)this.fail(error);throw error;});
    // Register a rejection handler immediately even before the host awaits it.
    this.inputTail.catch(()=>{});
    return task;
  }
  async connect(options={}) {
    if(this.closing||this.failed)throw new Error('cannot connect a closing or failed player driver');
    if(this.transport||this.transportReady)throw new Error('game host already connected');
    if(this.compaction)throw new Error('cannot connect gameplay host during model compaction');
    const binding={retiring:false};this.gameHostBinding=binding;
    const current=()=>this.gameHostBinding===binding&&!binding.retiring&&!this.closing&&!this.failed;
    // Attach input before opening Python: startup information must be accepted
    // by the model before the existing host arms actions.
    this.transportReady=this.connectHost({...options,emitText:text=>current()?this.deliver(text,{guard:current}):Promise.resolve({status:'superseded'}),
      onRequestTiming:event=>this.diagnose('transport_timing',{...event,
        callId:this.activeToolCall?.callId??null,tool:this.activeToolCall?.tool??null}),
      onTransport:transport=>{
        if(this.gameHostBinding!==binding||binding.retiring){
          Promise.resolve().then(()=>transport.endInput()).catch(error=>this.emit('cleanupFailure',error));return;
        }
        this.transport=transport;binding.transport=transport;
        options.onTransport?.(transport);
        if(this.failed||this.closing)this.cleanupHost();
      },
      onHostNotice:notice=>{
        if(!current())return {status:'superseded'};
        this.emit('hostNotice',notice);
        if(typeof this.onHostNotice!=='function')throw new Error('host supervisor required for menu operation');
        return this.onHostNotice(notice);
      }}).then(connection=>{
        if(this.gameHostBinding!==binding||binding.retiring)return connection.transport;
        this.transport=connection.transport;binding.transport=connection.transport;
        if(this.failed||this.closing)this.cleanupHost();return this.transport;
      })
      .catch(error=>{
        if(this.gameHostBinding===binding&&!binding.retiring){
          if(error.transport)this.transport=error.transport;this.fail(error);
        }
        throw error;
      });
    this.transportReady.catch(()=>{});
    return this.transportReady;
  }
  disconnect() {
    return this.gameHostBinding?this.retireGameHost():Promise.resolve({status:'disconnected'});
  }
  retireGameHost({transport=this.transport}={}) {
    if(this.closing||this.failed)return Promise.reject(new Error('cannot retire a closing or failed player driver'));
    const binding=this.gameHostBinding;
    if(!binding||!transport||transport!==this.transport||transport!==binding.transport)
      return Promise.reject(new Error('game_episode_transport_binding_required'));
    if(binding.retirement)return binding.retirement;
    binding.retiring=true;
    const suspension=this.suspendNativeControl();
    binding.retirement=(async()=>{
      const ended=await this.cleanupHost();
      const exited=await transport.exitPromise;
      if(ended?.worker_exit_observed!==true||exited?.worker_exit_observed!==true||
        ended.code!==exited.code||ended.signal!==exited.signal||
        !nativeCleanupConfirmed(ended)||!nativeCleanupConfirmed(exited))
        throw new Error('game_episode_native_cleanup_unconfirmed');
      await suspension;await this.actionTail;
      if(this.closing||this.failed||this.gameHostBinding!==binding||this.transport!==transport)
        throw new Error('game_episode_retirement_superseded');
      this.stopPreservedPauseWatch();
      if(this.tacticalCompactionDeferred()){
        // This model item was never given native authority over the retired run.
        // It still needs its real completion or a guard on the new attachment.
        this.protection.run=null;
      }else{
        if(this.protection?.readyTimer)clearTimeout(this.protection.readyTimer);
        this.protection=null;
      }
      this.releaseCompaction();this.releaseActionPace();
      this.compactionGeneration=(this.compactionGeneration??0)+1;
      this.transport=null;this.transportReady=null;this.hostCleanup=null;this.gameHostBinding=null;
      this.informationState=new PlayerInformationState();this.hostRun=null;this.lastReceipt=null;
      this.feedbackRun=null;this.feedbackRevisions={};this.inFlightInformation=null;
      this.needsInformationRebase=false;this.informationRebaseSources=null;
      this.lastActionDispatch=null;this.lastActionResolution=null;this.activeToolCall=null;
      this.diagnose('game_episode_retired',{native_cleanup_verified:true});
      return {status:'retired',exit:exited};
    })();
    binding.retirement.catch(error=>this.emit('cleanupFailure',error));
    return binding.retirement;
  }
  close() {
    if(this.closeTask)return this.closeTask;
    this.closing=true;
    this.closeTask=this._close();
    return this.closeTask;
  }
  async _close() {
    this.stopPreservedPauseWatch();
    if(this.protection?.readyTimer)clearTimeout(this.protection.readyTimer);
    this.releaseCompaction();
    this.releaseActionPace();
    // Drain every already-queued delivery before releasing the model runtime.
    // The close gate above makes those deliveries abort instead of issuing a
    // turn/start or turn/steer; their rejection belongs to close, not to a
    // second failure report. A caller-provided cleanup error still propagates.
    try{await this.inputTail;}catch{}
    const cleanup=this.cleanupHost();
    if(this.activeTurn) {
      try{await this.rpc.request('turn/interrupt',{threadId:this.threadId,turnId:this.activeTurn});}
      catch(error){this.emit('cleanupFailure',error);}
    }
    let cleanupError;
    try {
      if(cleanup)await cleanup;
      if(this.transport&&!this.hostCleanup)await this.cleanupHost();
    } catch(error){cleanupError=error;}
    // Existing transport response/exit timeouts bound these waits. No command
    // is replayed. actionTail's catch calls fail synchronously, never close().
    try{await this.actionTail;}catch(error){cleanupError??=error;}
    // A pending readiness tool result must be returned before ending app-server
    // input. The reader invalidates queued native work when it observes EOF;
    // host exit above is awaited separately. No Menu operation is replayed.
    if(this.protection?.readyTask)try{await this.protection.readyTask;}catch{}
    if(this.ownsRpc)this.rpc.child.stdin.end();
    this.rpc.off('failure',this.rpcFailureListener);
    this.rpc.off('message',this.rpcMessageListener);
    if(cleanupError)throw cleanupError;
  }
}

export function spawnAppServer(executable,{args=[],timeoutMs,env,cwd}={}) {
  const child=spawn(executable,[...args,'app-server','--stdio'],{
    windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],
    ...(env===undefined?{}:{env}),...(cwd===undefined?{}:{cwd})});
  // The embedding host owns stderr policy; never send diagnostic bytes to the model.
  child.stderr.resume();
  return new AppServerRpc(child,{timeoutMs});
}

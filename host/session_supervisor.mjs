// Host-owned campaign flow. Model observations carry original-CU image receipts;
// model prose never supplies a native victory event or a player authorization.
import {randomUUID} from 'node:crypto';

const bad=reason=>({status:'rejected',reason,automatic_retry:false});
const nonempty=value=>typeof value==='string'&&value.trim().length>0;
const MAX_OPENING_DIALOGUE_CHARS=8000;
const gameplayRoles=['tactics','operator'];
const operatorOnly=['operator'];
const observationPhases=['menu','briefing','awaiting_start','loading','binding','handoff_ready','awaiting_tips_close','navigating','player_control'];
// Human takeover is strictly an outside-gameplay owner switch. victory_wait is
// special: the only live run allowed there is retired natively first. Pending
// prestart preparation is outside gameplay too: entering takeover retires the
// unfinished challenge instead of leaving a usable role-readiness edge behind.
const humanTakeoverOutsidePhases=['menu','navigating','briefing','briefing_wait','victory_wait','awaiting_start',
  'preparing','prestart_ready','role_preparation_wait'];
const beforeStartPhases=['menu','navigating','briefing','briefing_wait','preparing','prestart_ready','role_preparation_wait','awaiting_start'];
const restartObservationScenes={
  navigate:['restart_menu','defeat_dialog','defeat_score'],
  select:['restart_confirmation','restart_tips','restart_gameplay'],
  confirm:['restart_tips','restart_gameplay'],
  defeat_dialog:['defeat_score'],
  defeat_score:['restart_tips','restart_gameplay'],
};
const explicit=(value,kind)=>{
  if(/[?？]/u.test(value))return false;
  const normalized=value.trim().replace(/[。！!，,？?\s]+$/u,'');
  return (kind==='start'?['开始','开始吧','开始游戏','可以开始','可以开始了','start']:
    ['继续','继续吧','进入下一关','继续下一关','可以继续','continue']).includes(normalized.toLowerCase());
};

export const CU_PROMPTS=Object.freeze({
  native:Object.freeze({
    initialMenu:'当前主机已启用本代菜单原生CU，所有角色已绑定。请使用原生CU工具starcraft_status确认准确的游戏进程与窗口，调用starcraft_focus聚焦，再调用starcraft_screenshot观察当前画面；不要依赖其他Computer Use运行时。尚无玩家目标时不要自行选择战役、任务或开始游戏，也不要点击Campaign图标；先报告当前菜单并等待玩家目标。已有明确玩家导航目标才可按该目标处理菜单；获得授权点击Campaign图标时使用starcraft_click并传start_briefing_record:true，保留返回的briefing_recorder回执。开局仍必须等待简报实际结束且四个头像全部消失，并遵守简报结束后的玩家授权及主机双方就绪流程；此通知不授权点击Start，不授权自动进入下一关，不得自动连续任务。',
    observation:'宿主已核实当前阶段及本代原生CU准入仍开放。先调用starcraft_status确认准确的游戏进程与窗口，再调用starcraft_focus聚焦，然后调用starcraft_screenshot({focus_first:true})取得当前新图；已有原生CU会话可继续使用，不重置会话。成功后用本次observation_request_id调用current_observation取得新图回执，并只报告本次新鲜观察；旧图和许可不是截图成功证明。只做本次观察，不点击菜单/Start、不导航、不重放未知输入、不循环截图或重试。工具若失败，报告本次真实错误，不能凭上次UNKNOWN声称准入关闭。后续Stop、阶段/代次变化与逐次CU闸门仍优先。'}),
});

export class SessionSupervisor {
  constructor({cu,game,deliver,notify,record=async()=>{},roles,clock=()=>performance.now(),now=null,outcomeReprobeIntervalMs=5000,outcomeReprobeMaxAttempts=12,handoffScriptRetryIntervalMs=1000,handoffScriptMaxWaitMs=120000,onLoad=async()=>{},onPlayerStart=async()=>{},onPlayerCommand=()=>null,onFault=()=>{},onPlayerControl=()=>{},onBeforeHandoffReady=async()=>{},onBriefingFinished=()=>{},onExperienceFinalize=null,hasActiveWorker=()=>false,actionSeq=null,goalVersion=null,cuPrompts=null,tacticalSaveCooldownMs=300000}){
    this.cu=cu;this.game=game;this.deliver=deliver;this.notify=notify;this.record=record;
    this.onExperienceFinalize=typeof onExperienceFinalize==='function'?onExperienceFinalize:null;
    this.experienceFinalize=null;this.experienceFinalizeKeys=new Set();
    const base=CU_PROMPTS.native;
    this.cuPrompts={...base,...(cuPrompts??{})};
    this.roles=roles;this.clock=clock;this.outcomeNow=typeof now==='function'?now:clock;
    this.outcomeReprobeIntervalMs=Number.isSafeInteger(outcomeReprobeIntervalMs)&&outcomeReprobeIntervalMs>=0?
      outcomeReprobeIntervalMs:5000;
    this.outcomeReprobeMaxAttempts=Number.isSafeInteger(outcomeReprobeMaxAttempts)&&outcomeReprobeMaxAttempts>=0?
      outcomeReprobeMaxAttempts:12;
    this.handoffScriptRetryIntervalMs=Number.isSafeInteger(handoffScriptRetryIntervalMs)&&
      handoffScriptRetryIntervalMs>=0?handoffScriptRetryIntervalMs:1000;
    this.handoffScriptMaxWaitMs=Number.isSafeInteger(handoffScriptMaxWaitMs)&&handoffScriptMaxWaitMs>=0?
      handoffScriptMaxWaitMs:120000;
    this.handoffScriptRetryTimer=null;
    this.outcomeReprobeAttempts=0;
    // Set only while an in-game outcome recovery is being bound back to API.
    // It distinguishes resumeOutcome sources from new-game handoff sources.
    this.outcomeHandoffSource=null;
    // A player can leave CU on Game Menu across several chat turns. Each
    // command has its own execution, while this ownership ends with the run.
    this.playerMenu=null;
    this.defeatRecovery=null;
    this.tacticalSaveCooldownMs=Number.isSafeInteger(tacticalSaveCooldownMs)&&tacticalSaveCooldownMs>=0?
      tacticalSaveCooldownMs:300000;
    this.lastTacticalSaveAt=null;this.tacticalCheckpoint=null;this.tacticalLoadPending=null;
    // Identity of the latest accepted game.briefing call. Re-binding inside one
    // run must not requeue the same briefing and disarm the roles mid-run.
    this.briefingDelivery=null;
    this.onLoad=onLoad;this.onPlayerStart=onPlayerStart;this.onFault=onFault;this.phase='menu';this.generation=randomUUID();
    this.onPlayerControl=onPlayerControl;this.onBeforeHandoffReady=onBeforeHandoffReady;
    this.onBriefingFinished=onBriefingFinished;this.hasActiveWorker=hasActiveWorker;
    // Optional live host counters. Existing direct constructions keep them null,
    // so readiness messages stay byte-compatible unless the coordinator wires them.
    this.actionSeqSource=typeof actionSeq==='function'?actionSeq:null;
    this.goalVersionSource=typeof goalVersion==='function'?goalVersion:null;
    this.episodeId=randomUUID();this.stopped=false;this.actionsAllowed=false;this.usedImages=new Set();
    this.onPlayerCommand=onPlayerCommand;this.playerExecutionRevision=0;this.goalVersion=0;
    this.pendingOpeningDialogues=[];this.tipsVisible=false;
    // Tips remains a native pause. This gate is set only after every required
    // role has accepted and explicitly confirmed the current handoff challenge.
    this.tipsCloseAuthorized=false;
    this.lastBoundary=null;this.phaseSequence=-1;this.operationRevision=0;
  }
  // CU handoff screenshots can contain the mission's opening transmission
  // before native event hooks attach. Keep the verbatim capture only until the
  // coordinator has relayed it to both tactical roles for this episode.
  clearPendingOpeningDialogues(){this.pendingOpeningDialogues=[];}
  peekPendingOpeningDialogues(){return this.pendingOpeningDialogues.map(record=>({...record}));}
  consumePendingOpeningDialogues(){
    const records=this.pendingOpeningDialogues.map(record=>({...record}));
    this.pendingOpeningDialogues=[];return records;
  }
  captureOpeningDialogue(record){
    if(!record)return null;
    if(!this.pendingOpeningDialogues.some(item=>item.text===record.text))
      this.pendingOpeningDialogues.push(record);
    return record;
  }
  validateOpeningDialogue(args,event,receipt,scene=null){
    if(args?.opening_dialogue===undefined)return {record:null};
    if(typeof args.opening_dialogue!=='string')return {error:bad('invalid_opening_dialogue')};
    const text=args.opening_dialogue.trim();
    if(!text)return {record:null};
    if(text.length>MAX_OPENING_DIALOGUE_CHARS)return {error:bad('opening_dialogue_too_long')};
    return {record:{text,event,scene:scene??null,observation_id:receipt.id,
      at_utc:new Date().toISOString()}};
  }
  // Rotation retires episode-local visual evidence and player menu ownership.
  resetEpisode(){this.playerMenu=null;this.clearPendingOpeningDialogues();}
  endEpisode(){this.playerMenu=null;this.clearPendingOpeningDialogues();}
  hostCounter(source){
    if(typeof source!=='function')return null;
    try{const value=source();return Number.isSafeInteger(value)&&value>=0?value:null;}catch{return null;}
  }
  stamp(event,extra={}){const value={event,at_ms:this.clock(),clock:'supervisor.performance.now',
    generation:this.generation,episode_id:this.episodeId,phase:this.phase,...extra};
    this.lastBoundary=value;return this.record('session_boundary',value);}
  async begin(){const token=this.operationToken();
    if(await this.enableCu({phase:'menu',episodeId:this.episodeId,reason:'initial_menu'},token,['menu'])){
      const state=await this.cu.status();
      if(!this.current(token,['menu']))return;
      // Admission opens before thread/start initializes the original MCP. Its
      // runtime can still be awaiting_proxy here; readiness is checked after binding.
      if(state.admission!==true||!Number.isSafeInteger(state.generation)||state.generation<=0||
          ['failed','cleanup_failed'].includes(state.state))throw new Error('initial_menu_cu_admission_not_open');
      this.initialMenu={token,cuGeneration:state.generation};
      await this.stamp('menu_enabled');}}
  async announceInitialMenu(){
    const menu=this.initialMenu,thread=this.roles('interaction')?.threadId;
    const current=()=>!this.stopped&&menu&&this.initialMenu===menu&&
      this.current(menu.token,['menu'])&&this.roles('interaction')?.threadId===thread;
    if(!thread||!current()||menu.announced)return bad('initial_menu_notification_not_current');
    const state=await this.cu.status();
    if(!current()||state.state!=='ready'||state.admission!==true||state.generation!==menu.cuGeneration)
      return bad('initial_menu_cu_not_current');
    menu.announced=true;
    const result=await this.deliver('interaction',[{type:'host_session_phase',...this.status(),
      cu_generation:menu.cuGeneration,authorization:'current_menu_observation',
      instruction:this.cuPrompts.initialMenu}],
      {guard:current});
    if(!current()||result?.status==='superseded')return bad('initial_menu_notification_superseded');
    await this.stamp('initial_menu_notified',{thread_id:thread,cu_generation:menu.cuGeneration});
    return {status:'accepted',...this.status()};
  }
  status(){return {phase:this.phase,generation:this.generation,episode_id:this.episodeId,
    actions_allowed:this.actionsAllowed,run_ref:this.runRef??null,
    next_mission_ready:this.nextMissionReady(),
    ...(this.playerControl?{player_control:{...this.playerControl}}:{}),
    ...(this.experienceFinalize?.episode_id===this.episodeId?{experience_finalize:{...this.experienceFinalize}}:{}),
    challenge:this.challenge?{id:this.challenge.id,stage:this.challenge.stage,ready:[...this.challenge.ready]}:null};}
  nextMissionReady(){
    const review=this.experienceFinalize;
    return !this.stopped&&this.phase==='victory_wait'&&review?.outcome==='victory'&&
      review.episode_id===this.episodeId&&nonempty(review.review_id)&&
      (review.run_ref===this.runRef||(this.runRef===null&&this.retiredVictoryReview===review))&&
      review.status==='completed'&&review.all_completed===true&&review.pending_writes===0&&
      review.timed_out===false&&review.partial===false&&review.roles_confirmed===true;
  }
  // Authorization belongs to the instant the player spoke. A delayed model
  // interpretation must never upgrade a pre-review message into consent.
  canContinueFrom(source){
    return this.nextMissionReady()&&source?.reviewId===this.experienceFinalize.review_id&&
      this.currentPlayerSource(source);
  }
  victoryControlLocked(){
    return this.phase==='victory_wait'||this.phase==='victory_stopping'||
      (this.phase==='ending_episode'&&this.experienceFinalize?.outcome==='victory'&&
        this.experienceFinalize.episode_id===this.episodeId);
  }
  // Called only after the supervisor itself confirmed victory/defeat. The host
  // orchestrator owns the reviews and notices. One signal per episode, run and
  // outcome gates the next mission without blocking defeat recovery.
  signalTerminalExperience(outcome){
    if(this.stopped||!['victory','defeat'].includes(outcome)||!nonempty(this.runRef))return null;
    const key=JSON.stringify([this.episodeId,this.runRef,outcome]);
    if(this.experienceFinalizeKeys.has(key))
      return this.experienceFinalize?.episode_id===this.episodeId&&this.experienceFinalize?.run_ref===this.runRef&&this.experienceFinalize?.outcome===outcome?
        this.experienceFinalize:null;
    this.experienceFinalizeKeys.add(key);
    if(this.experienceFinalizeKeys.size>128)
      this.experienceFinalizeKeys.delete(this.experienceFinalizeKeys.values().next().value);
    const signal={outcome,run_ref:this.runRef,episode_id:this.episodeId,review_id:randomUUID()};
    this.experienceFinalize={phase:'experience_finalize',status:'started',...signal,
      started_at_ms:this.outcomeNow()};
    try{this.onExperienceFinalize?.({...signal});}
    catch(error){
      this.experienceFinalize.status='failed';
      this.experienceFinalize.reason=error?.message??'experience_finalize_signal_failed';
    }
    return this.experienceFinalize;
  }
  setExperienceFinalizeCompleted(result={}){
    const current=this.experienceFinalize;
    if(!current||!result||this.stopped||current.episode_id!==this.episodeId||current.run_ref!==this.runRef||
      result.episode_id!==current.episode_id||result.run_ref!==current.run_ref||
      result.outcome!==current.outcome||result.review_id!==current.review_id)return;
    const rolesConfirmed=['interaction',...gameplayRoles].every(role=>{
      const entry=result.roles?.[role];
      return entry?.done===true&&entry.status==='completed'&&
        (!Object.hasOwn(entry,'turn_status')||entry.turn_status==='completed')&&
        entry.failed_writes===0&&entry.unknown_writes===0;
    })&&[result.timed_out_roles,result.unavailable_roles].every(list=>
      list===undefined||Array.isArray(list)&&list.length===0);
    Object.assign(current,{phase:'experience_finalize',status:result.status??'unknown',
      ...(result.status==='draining'?{}:{completed_at_ms:this.outcomeNow()}),
      pending_writes:result.pending_writes??null,timed_out:result.timed_out??null,
      all_completed:result.all_completed===true,partial:result.partial??null,roles_confirmed:rolesConfirmed,
      ...(Array.isArray(result.timed_out_roles)?{timed_out_roles:[...result.timed_out_roles]}:{}),
      ...(Array.isArray(result.unavailable_roles)?{unavailable_roles:[...result.unavailable_roles]}:{})});
  }
  active(){if(this.stopped)throw new Error('session supervisor stopped');}
  invalidate(){this.clearHandoffScriptRetry();this.operationRevision++;this.challenge=null;this.actionsAllowed=false;
    if(this.briefingDelivery&&(this.briefingDelivery.runRef!==this.runRef||
      this.briefingDelivery.briefing!==this.briefing))this.briefingDelivery=null;}
  operationToken(){return {revision:this.operationRevision,generation:this.generation,
    episodeId:this.episodeId,run:this.runRef};}
  current(token,phases=null){
    this.active();return token.revision===this.operationRevision&&token.generation===this.generation&&
      token.episodeId===this.episodeId&&token.run===this.runRef&&(!phases||phases.includes(this.phase));
  }
  releaseCu(args){
    // Retain the actual RPC promise. A new owner waits for this release rather
    // than issuing another private-control revision that supersedes it.
    let task;try{task=Promise.resolve(this.cu.release(args));}catch(error){task=Promise.reject(error);}
    this.cuReleaseTask=task;
    task.finally(()=>{if(this.cuReleaseTask===task)this.cuReleaseTask=null;}).catch(()=>{});
    return task;
  }
  async enableCu(args,token,phases){
    const enabled=await this.cu.enable(args);
    if(this.current(token,phases)){this.cuGeneration=enabled.generation;return true;}
    // A delayed enable already submitted while authorized can complete after
    // its operation was invalidated. Waiting/fault phases still owe release.
    if(!['menu','briefing','awaiting_start','loading','binding','awaiting_tips_close','navigating','player_control'].includes(this.phase)){
      const cleanup=await this.releaseCu({phase:this.phase,episodeId:this.episodeId,reason:'superseded_cu_enable'});
      if(cleanup.state!=='released'||cleanup.admission!==false)await this.fault('superseded_cu_release_unconfirmed');
    }
    return false;
  }
  playerMenuOwnsCu(){
    const menu=this.playerMenu;
    return !!menu&&!this.stopped&&menu.episodeId===this.episodeId&&this.sameRun(menu)&&
      this.playerControl?.control==='computer_use'&&this.playerControl.executor==='interaction'&&
      this.playerControl.execution_id===menu.executionId&&this.cuGeneration===menu.cuGeneration;
  }
  isPlayerMenuHandoff(source){
    return this.playerMenu?.returning===true&&this.playerMenuOwnsCu()&&
      this.executionOwnsCu()&&this.execution.source===source;
  }
  // Record the actual load handoff before a new player command retires its
  // challenge and execution. A handoff phase alone is never a menu grant.
  loadMenuHandoff(){
    const load=this.currentExecution(),ch=this.challenge;
    if(!load||!ch||ch.stage!=='handoff'||ch.finishing||this.hasTips||
        (this.health?.menu_open!==true&&this.health?.handoff_pause_owned!==true)||
        (load.tactical_action!=='load'&&load.lifecycle_action!=='load_save')||
        ch.playerSource!==load.source||!this.isCheckpointHandoff(load.source)||
        !this.observedExecution(load)||!this.challengeCurrent(ch,['handoff_ready']))return null;
    return {generation:ch.generation,run_ref:ch.run,episodeId:this.episodeId,cuGeneration:this.cuGeneration};
  }
  async observeFrozenMenu(menu,current){
    const state=await this.game.observePlayerControl({run_ref:menu.run_ref,generation:menu.generation,guard:current});
    if(!current()||state?.status!=='observed'||state.generation!==menu.generation||
        !state.session||!this.sameRun(state)||!this.sameRun(menu)||
        !Number.isSafeInteger(state.session.pid)||state.session.pid<=0||!nonempty(state.session.process_creation)||
        !Number.isSafeInteger(state.session.epoch)||!Number.isSafeInteger(state.capture_generation)||state.capture_generation<=0||
        state.player_control_owned!==true||state.handoff_held!==true||
        state.actions_armed!==false||state.gameplay_allowed!==false||
        state.role_protection_blocked!==false||state.handoff_pause_owned===true)
      throw new Error('player_menu_ownership_unconfirmed');
    return state;
  }
  // An Operator compaction can begin after the resume grant, while the old
  // CU generation can still click. Revoke it before waiting for completion.
  suspendMenuResume(menu){
    if(menu.suspended)return menu.suspended;
    this.playerControl.ready=false;
    const current=()=>this.playerMenu===menu&&this.playerMenuOwnsCu()&&this.phase==='player_control';
    const release=this.releaseCu({phase:'player_control',episodeId:this.episodeId,reason:'operator_compaction'});
    menu.suspended=this.queueControlOperation(async()=>{
      const result=await release;
      if(!current())return;
      if(result.state!=='released'||result.admission!==false)throw new Error('cu_release_unconfirmed');
      const state=await this.observeFrozenMenu(menu,current);
      if(state.paused===true&&state.menu_open===true)return;
      // The old click may already have landed. Do not replay it or leave a
      // running game unattended. Establish a real native pause before waiting.
      const held=await this.game.hold({run_ref:menu.run_ref,generation:randomUUID(),guard:current});
      if(!current())return;
      if(!this.sameRun(held)||held.handoff_pause_owned!==true||held.menu_open!==true||held.paused!==true)
        throw new Error('player_menu_protection_unconfirmed');
    },current);
    return menu.suspended;
  }
  async resumePlayerMenu(){
    const menu=this.playerMenu;
    const current=()=>!this.stopped&&this.playerMenu===menu&&
      (menu?this.phase==='player_control'&&this.playerMenuOwnsCu():this.phase==='playing');
    if(menu?.suspended)await menu.suspended;
    if(!current()||this.game.operatorCompactionActive?.())return;
    const request=this.playerCommand;
    if(request?.waitingForOperator&&this.currentPlayerSource(request)&&!request.consumed&&
        this.current(request.waitingForOperator)){
      if(menu)menu.reopening=true;
      delete request.waitingForOperator;
      return this.deliver('interaction',[{type:'host_session_phase',authorization:'retry_player_menu_command',
        command_request_id:request.id,source_text:request.message,
        instruction:'操作组压缩已结束。现在用同一请求编号和完整原文重新调用 scapi_player_command 申请 CU，无需玩家重复。授权前保持已有暂停，授权后先核实画面，再按原指令操作。'}],
        {guard:()=>current()&&this.currentPlayerSource(request)&&!request.consumed});
    }
    if(menu?.suspended&&!menu.reopening){
      const execution=this.currentExecution(menu.executionId);
      if(!execution)return;
      menu.reopening=true;
      const result=await this.playerControlCu(execution.source);
      if(this.stopped||!this.currentExecution(menu.executionId))return;
      if(result.status==='waiting_for_operator_compaction')return;
      if(result.status!=='control_authorized')throw new Error(result.reason??'player_menu_reopen_failed');
      await this.deliver('interaction',[{type:'host_session_phase',authorization:'resume_player_menu_command',
        ...this.executionPublic(execution),cu_generation:this.cuGeneration,
        instruction:'操作组压缩已结束，重新取得当前菜单的新图。只按原任务执行，确认实际画面后再操作，不重放未知输入。'}],
        {guard:()=>this.playerMenuOwnsCu()&&this.currentExecution(menu.executionId)===execution});
    }
  }
  isCheckpointHandoff(source){
    const execution=this.currentExecution();
    if(!execution||execution.source!==source)return false;
    return execution.lifecycle_action==='load_save'||execution.lifecycle_action==='restart_mission'||execution.savedGame===true||
      (['tactical_checkpoint','defeat_recovery'].includes(source.kind)&&execution.apiRequested===true);
  }
  isOutcomeHandoff(source){
    return !!source&&this.outcomeHandoffSource===source&&this.outcomeRecovery?.source===source;
  }
  readinessRoles(stage,source){
    if(this.isOutcomeHandoff(source))return this.outcomeRecovery.dualReady?gameplayRoles:operatorOnly;
    return stage!=='prestart'&&(this.isCheckpointHandoff(source)||this.isPlayerMenuHandoff(source))?
      operatorOnly:gameplayRoles;
  }
  challengeCurrent(challenge,phases=null,{ready=false}={}){
    return (!challenge.playerSource||this.currentPlayerSource(challenge.playerSource))&&this.current(challenge.token,phases)&&this.challenge===challenge&&
      (!challenge.playerMenu||challenge.playerMenu===this.playerMenu&&this.isPlayerMenuHandoff(challenge.playerSource))&&
      challenge.requiredRoles.every(role=>{const state=this.roles(role);return state?.threadId&&
        state.threadId===challenge.threads[role]&&!state.unavailable&&!state.preparing&&
        (!ready||challenge.ready.has(role)&&challenge.accepted.has(role));});
  }
  async rolePreparing(role,stage=null,playerSource=null){
    if(role==='operator'&&this.phase==='player_control'&&this.playerMenuOwnsCu()&&this.playerControl.ready&&
        this.playerMenu.resuming&&!this.playerMenu.returning)return this.suspendMenuResume(this.playerMenu);
    this.active();if(!['tactics','operator'].includes(role)||['playing','player_control','returning_to_api'].includes(this.phase))return;
    stage??=this.challenge?.stage??this.waitingStage??
      (['preparing','prestart_ready','awaiting_start'].includes(this.phase)?'prestart':
        ['binding','handoff_ready','awaiting_tips_close','releasing_cu'].includes(this.phase)?'handoff':null);
    if(!stage||['fault','stopped','cleanup_blocked'].includes(this.phase))return;
    if(!playerSource){
      const source=this.challenge?.playerSource??this.waitingPlayerSource??
        (this.phase==='binding'?this.currentExecution()?.source:null);
      if(this.isCheckpointHandoff(source)||this.isOutcomeHandoff(source)||this.isPlayerMenuHandoff(source))playerSource=source;
      // coordinator.mjs calls rolePreparing(role) with no source. During an
      // outcome recovery binding the execution source can differ from the probe
      // source, so adopt the explicitly tagged outcome handoff source instead.
      else if(this.isOutcomeHandoff(this.outcomeHandoffSource))playerSource=this.outcomeHandoffSource;
    }
    if(!this.readinessRoles(stage,playerSource).includes(role))return;
    if(this.phase==='role_preparation_wait'&&this.preparationTask)return this.preparationTask;
    // Compaction changes role readiness, not the identity of an in-flight
    // native load or health check. That binding rechecks the real role states
    // at requestReady; Stop and a new execution still revoke its token.
    if(this.phase==='binding'&&(this.bindingActivity?!this.bindingActivity.atReadiness:!!this.bindingTask))
      return {status:'waiting_for_binding_and_role_preparation',...this.status()};
    if(this.executionOwnsCu()){
      this.invalidate();this.waitingStage=stage;this.waitingPlayerSource=playerSource;
      this.phase='role_preparation_wait';
      const execution=this.currentExecution(),token=this.operationToken();
      const current=()=>!this.stopped&&this.current(token,['role_preparation_wait'])&&
        this.currentExecution(execution.id)===execution;
      this.preparationTask=(async()=>{
        await this.stamp('role_preparation_wait',{stage,reason:'execution_owns_cu'});
        if(execution.tactical_action&&execution.apiRequested&&!this.hasTips&&current()&&
          this.game.tacticalCompactionDeferred?.()){
          // A checkpoint returning from gameplay can give up CU before the
          // operator declares readiness. Native protection cannot start while
          // CU owns the menu, and API actions stay disarmed through readiness.
          const health=await this.game.health({guard:current,keep_cu:true});
          if(!current())return bad('superseded_role_preparation');
          if(this.validHealth(health)&&this.sameRun(health)&&health.paused===false&&
              health.menu_open===false&&health.control==='player'){
            const cleanup=await (this.cuReleaseTask??this.releaseCu({phase:'role_preparation_wait',
              episodeId:this.episodeId,reason:'tactical_checkpoint_compaction_return'}));
            if(!current())return bad('superseded_role_preparation');
            if(cleanup.state!=='released'||cleanup.admission!==false)return this.fault('cu_release_unconfirmed');
            this.playerControl=null;
            await this.game.resume({guard:current});
            if(!current())return bad('superseded_role_preparation');
          }
        }
        return {status:'waiting_for_role_preparation',...this.status()};
      })();
      return this.preparationTask;
    }
    this.invalidate();this.waitingStage=stage;this.waitingPlayerSource=playerSource;this.phase='role_preparation_wait';
    const token=this.operationToken();
    this.preparationTask=(async()=>{
      await this.stamp('role_preparation_wait',{stage});
      const cleanup=await this.releaseCu({phase:'role_preparation_wait',episodeId:this.episodeId,reason:'role_preparation_changed'});
      if(!this.current(token,['role_preparation_wait']))return bad('superseded_role_preparation');
      if(cleanup.state!=='released'||cleanup.admission!==false)return this.fault('role_preparation_cu_release_unconfirmed');
      this.notify('角色正在整理上下文或准备，暂不开始或放行游戏，准备完成后重新确认待命。');
      return {status:'waiting_for_role_preparation',...this.status()};
    })();return this.preparationTask;
  }
  // The native recorder/digest is optional: a disabled recorder reports
  // no digest at all and keeps the historical briefing flow byte-identical.
  checkBriefingDigestReady(cu){
    if(!cu?.briefingDigest||typeof cu.briefingDigest!=='object')return null;
    if(cu.briefingDigest.active===true)return bad('briefing_recording_still_active_stop_and_read_digest');
    if(cu.briefingDigest.stopped===true&&Number(cu.briefingDigest.totalImages)>0&&
      Number(cu.briefingDigest.remainingImages)>0)return bad('briefing_digest_images_not_fully_read');
    return null;
  }
  async observation(role,args){
    if(args?.event==='request_observation')return this.requestObservation(role,args);
    this.active();if(role!=='interaction')return bad('interaction_observation_only');
    if(['outcome_observed','outcome_failed'].includes(args?.event))return this.reportOutcome(args);
    if(args?.event==='defeat_recovery_failed')return this.reportDefeatRecoveryFailure(args);
    if(args?.event==='restart_mission_failed')return this.reportMissionRestartFailure(args);
    let token=this.operationToken();const cu=await this.cu.status();
    if(this.stopped||!this.current(token))return bad('superseded_session_observation');
    const receipt=cu.lastImageReceipt??cu.lastObservation??cu.last_observation;
    if(args.event==='current_observation'&&args.observation_request_id!==undefined){
      const source=this.activePlayerObservation;
      if(!source||!source.authorized||args.observation_request_id!==source.id||
          !this.currentPlayerSource(source)||!this.current(source.token,[source.phase])||
          cu.generation!==source.cuGeneration||cu.episodeId!==source.token.episodeId)
        return bad('stale_or_unbound_observation_request');
      if(cu.state!=='ready'||cu.admission!==true||receipt?.has_image!==true||
          receipt.generation!==cu.generation||receipt.id===source.previousImageId)
        return bad('fresh_cu_image_required');
      return {status:'observed',observation:receipt,observation_request_id:source.id,session:this.status()};
    }
    if(args.event==='current_observation')return receipt&&cu.admission===true?
      {status:'observed',observation:receipt,session:this.status()}:bad('fresh_cu_image_required');
    if(args.execution_id!==undefined||this.executionOwnsCu())
      return this.executionObservation(args,cu,receipt);
    // A game picture before authorized Start is a fault, not a normal briefing
    // completion. Accept correction of the latest consumed briefing image even
    // after releasing CU: this can only close/protect, never reopen or load it.
    if(args.event==='unexpected_gameplay'||
        (beforeStartPhases.includes(this.phase)&&['playing_observed','tips_visible'].includes(args.event))){
      if(!beforeStartPhases.includes(this.phase))return bad('unexpected_gameplay_phase');
      const correctsBriefing=this.phase==='briefing_wait'&&this.usedImages.has(receipt?.id);
      if(!receipt||receipt.has_image!==true||args.observation_id!==receipt.id||
          args.cu_generation!==cu.generation||receipt.generation!==cu.generation||
          cu.generation!==this.cuGeneration||!(cu.admission===true||correctsBriefing))
        return bad('fresh_bound_cu_image_required');
      this.usedImages.add(receipt.id);
      return this.fault('unexpected_gameplay_before_start',{observation_id:receipt.id,
        cu_generation:cu.generation,reported_event:args.event,prior_phase:this.phase});
    }
    if(!receipt||cu.admission!==true||receipt.has_image!==true||args.observation_id!==receipt.id||
        args.cu_generation!==cu.generation||receipt.generation!==cu.generation||this.usedImages.has(receipt.id))
      return bad('fresh_bound_cu_image_required');
    const event=args.event;
    if(this.phase==='awaiting_tips_close'&&args.tipsVisible!==true&&cu.generation===this.cuGeneration&&
      (event==='playing_observed'&&(args.scene===undefined||args.scene==='gameplay')||
        event==='game_loaded'&&args.scene==='gameplay')){
      // The Tips window vanished before the agent could click OK. A fresh current
      // generation gameplay image is stronger evidence than a blind click on a
      // gate that no longer exists, so retire Tips and complete the same handoff.
      this.usedImages.add(receipt.id);this.hasTips=false;this.tipsVisible=false;
      this.tipsCloseAuthorized=false;
      await this.stamp('tips_close_reported',{observation_id:receipt.id,source:'current_gameplay_without_tips',
        via:event});
      if(!this.current(token,['awaiting_tips_close']))return bad('superseded_session_observation');
      return this.finishHandoff();
    }
    if(event==='briefing_started'){
      if(!['menu','navigating'].includes(this.phase))return bad('unexpected_briefing_start');
      this.usedImages.add(receipt.id);this.phase='briefing';this.briefingStarted=true;this.briefingSceneClosed=false;
      await this.stamp('briefing_started',{observation_id:receipt.id});
      return this.current(token,['briefing'])?{status:'accepted',...this.status()}:bad('superseded_session_observation');
    }
    if(event==='briefing_finished'){
      if(this.phase!=='briefing'||!this.briefingStarted||this.briefingSceneClosed===true||args.avatars_visible!==0||!nonempty(args.briefing_text))
        return bad('actual_started_briefing_and_empty_portraits_required');
      // Reject before finishBriefing consumes the image: the same receipt must
      // still authorize the retry after the recorder is stopped and read.
      const digestBlocked=this.checkBriefingDigestReady(cu);
      if(digestBlocked)return digestBlocked;
      return this.finishBriefing(args,receipt);
    }
    if(event==='start_applied'){
      if(!this.currentStartGrant()||args.input_confirmed!==true)return bad('start_not_authorized_or_unknown');
      const scene=args.scene;
      // game_menu is a loaded-game scene only for execution-bound game_loaded.
      // A default Start may fast-bind only when the same post-Start image already
      // proves gameplay or Tips; otherwise the legacy two-turn flow is retained.
      if(scene!==undefined&&!['gameplay','tips'].includes(scene))return bad('invalid_start_scene');
      const opening=this.validateOpeningDialogue(args,'start_applied',receipt,scene??null);
      if(opening.error)return opening.error;
      this.invalidate();token=this.operationToken();
      this.briefingSceneClosed=true;this.startedEpisodeId=this.episodeId;this.usedImages.add(receipt.id);
      this.captureOpeningDialogue(opening.record);
      const boundary=opening.record?{opening_dialogue:opening.record.text}:{};
      if(scene==='gameplay'||scene==='tips'){
        this.tipsVisible=scene==='tips';this.hasTips=this.tipsVisible;this.phase='binding';
        this.tipsCloseAuthorized=false;
        await this.stamp('start_reported',{observation_id:receipt.id,source:'interaction_visual_report',
          exact_native_input_time_verified:false,fast_bind:true,scene,...boundary});
        if(!this.current(token,['binding']))return bad('superseded_session_observation');
        await this.stamp('binding_started',{scene:scene==='tips'?'tips_visible':'playing_observed',
          via:'start_applied',...boundary});
        if(!this.current(token,['binding']))return bad('superseded_session_binding');
        const binding=Promise.resolve().then(()=>this.onLoad());this.bindingTask=binding;
        try{await binding;}finally{if(this.bindingTask===binding)this.bindingTask=null;}
        if(!this.current(token,['binding']))return bad('superseded_session_binding');
        return this.bindHandoff(token);
      }
      this.phase='loading';
      await this.stamp('start_reported',{observation_id:receipt.id,source:'interaction_visual_report',
        exact_native_input_time_verified:false,...boundary});
      return this.current(token,['loading'])?{status:'accepted',...this.status()}:bad('superseded_session_observation');
    }
    if(['tips_visible','playing_observed'].includes(event)){
      if(this.phase!=='loading')return bad('unexpected_loading_observation');
      const scene=event==='tips_visible'?'tips':'gameplay';
      const opening=this.validateOpeningDialogue(args,event,receipt,scene);
      if(opening.error)return opening.error;
      this.usedImages.add(receipt.id);this.hasTips=this.tipsVisible=event==='tips_visible';this.phase='binding';
      this.tipsCloseAuthorized=false;
      this.captureOpeningDialogue(opening.record);
      await this.stamp('binding_started',{scene:event,
        ...(opening.record?{opening_dialogue:opening.record.text}:{})});
      const binding=Promise.resolve().then(()=>this.onLoad());this.bindingTask=binding;
      try{await binding;}finally{if(this.bindingTask===binding)this.bindingTask=null;}
      if(!this.current(token,['binding']))return bad('superseded_session_binding');
      return this.bindHandoff(token);
    }
    if(event==='tips_dismissed'){
      if(this.phase!=='awaiting_tips_close'||this.tipsCloseAuthorized!==true||
        args.input_confirmed!==true)return bad('tips_close_not_authorized_or_unknown');
      this.usedImages.add(receipt.id);this.hasTips=this.tipsVisible=false;this.tipsCloseAuthorized=false;
      await this.stamp('tips_close_reported',{observation_id:receipt.id,
        source:'interaction_visual_report',exact_native_input_time_verified:false});
      if(!this.current(token,['awaiting_tips_close']))return bad('superseded_session_observation');
      return this.finishHandoff();
    }
    return bad('unsupported_visual_phase');
  }
  currentStartGrant(execution=null){
    const challenge=this.challenge;
    return this.phase==='awaiting_start'&&challenge?.stage==='prestart'&&
      this.challengeCurrent(challenge,['awaiting_start'],{ready:true})&&
      (execution?challenge.playerSource===execution.source:!this.executionOwnsCu());
  }
  async finishBriefing(args,receipt,execution=null){
    this.usedImages.add(receipt.id);this.briefing=args.briefing_text;
    try{this.onBriefingFinished?.({briefing_text:args.briefing_text,episode_id:this.episodeId});}catch{}
    if(execution)this.invalidate();else this.actionsAllowed=false;
    this.phase='briefing_wait';this.playerControl=null;
    const token=this.operationToken();
    const valid=()=>!this.stopped&&this.current(token,['briefing_wait'])&&
      (!execution||!!this.currentExecution(execution.id));
    const cleanup=await this.releaseCu({phase:'briefing_wait',episodeId:this.episodeId,reason:'wait_for_player_start'});
    if(!valid())return bad('superseded_session_observation');
    if(cleanup.state!=='released'||cleanup.admission!==false)return this.fault('briefing_wait_cu_release_unconfirmed');
    await this.stamp('briefing_wait',{...this.executionPublic(execution)});
    if(!valid())return bad('superseded_session_observation');
    const consent=execution?.source.startConsent;
    if(consent&&consent.episode_id===this.episodeId&&consent.source_text===execution.source.message&&
      this.currentPlayerSource(execution.source)){
      const authorized=await this.authorizePlayerAction('start',consent,execution.source);
      return this.stopped?bad('session_stopped'):!authorized?bad('superseded_player_command'):{status:'awaiting_role_readiness',...this.executionPublic(execution),session:this.status()};
    }
    // Interaction summarizes the briefing and asks the player once; a fixed
    // host notice here would duplicate that question.
    return {status:'waiting_for_player',...this.status()};
  }
  currentExecution(id=this.execution?.id){
    const execution=this.execution;
    return execution&&execution.id===id&&this.currentPlayerSource(execution.source)?execution:null;
  }
  executionOwnsCu(){return !!this.currentExecution()&&this.playerControl?.control==='computer_use'&&
    this.playerControl.execution_id===this.execution.id;}
  observedExecution(execution=this.currentExecution()){
    return !!execution&&this.observedGame?.episodeId===this.episodeId&&this.observedGame.executionId===execution.id&&
      this.observedGame.cuGeneration===this.cuGeneration;
  }
  executionPublic(execution=this.currentExecution()){
    return execution?{execution_id:execution.id,task_text:execution.task_text}:{};
  }
  async probeOutcome(observation,{nativeDefeat=false}={}){
    if(this.stopped||this.phase!=='playing'||!this.sameRun(observation)||observation?.paused!==true||
      observation.menu_open!==false||(!nativeDefeat&&observation.visible_phase?.available!==false))
      return bad('outcome_probe_not_applicable');
    if(this.outcomeProbe||this.outcomeRecovery)return bad('outcome_probe_already_pending');
    this.outcomeReprobeAttempts=0;
    const source={episodeId:this.episodeId,executionRevision:this.playerExecutionRevision,
      automaticOutcome:true,scripted:observation.control==='script'};
    const previousPhase=this.phase,previousActions=this.actionsAllowed,previousGeneration=this.generation;
    this.invalidate();this.generation=randomUUID();this.phase='outcome_probe';
    const probe={id:randomUUID(),source,run:this.runRef,token:this.operationToken(),previousImageId:null,consumed:false};
    this.outcomeProbe=probe;
    await this.stamp('outcome_probe_started',{outcome_request_id:probe.id});
    const current=()=>!this.stopped&&this.outcomeProbe===probe&&this.currentPlayerSource(source)&&this.current(probe.token,['outcome_probe','awaiting_outcome']);
    let activated=false;
    const restore=()=>{
      // queueControlOperation can reject/return bad before runOutcomeProbe ever
      // runs (for example a newer owner invalidated the probe source). Do not
      // strand the supervisor in outcome_probe with a dead probe.
      if(!activated&&this.outcomeProbe===probe&&this.phase==='outcome_probe'){
        this.outcomeProbe=null;this.phase=previousPhase;this.actionsAllowed=previousActions;
        this.generation=previousGeneration;
      }
    };
    try{
      const result=await this.queueControlOperation(()=>{
        activated=true;return this.runOutcomeProbe(probe,current);
      },current);
      restore();return result;
    }catch(error){restore();throw error;}
  }
  async reprobeOutcome(recovery){
    // A scripted cutscene can turn into the Victory modal while the game remains
    // paused with Menu closed. Reuse the exact initial probe acquisition/delivery
    // path, but only after the bounded cadence below has elapsed.
    const source=recovery.source;
    const attempt=(Number.isSafeInteger(recovery.attempts)?recovery.attempts:0)+1;
    recovery.attempts=attempt;recovery.lastObservedAt=this.outcomeNow();
    this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=attempt;
    this.invalidate();this.generation=randomUUID();this.phase='outcome_probe';
    const probe={id:randomUUID(),source,run:this.runRef,token:this.operationToken(),previousImageId:null,consumed:false,
      automatic_reprobe:true};
    this.outcomeProbe=probe;
    await this.stamp('outcome_probe_started',{outcome_request_id:probe.id,automatic_reprobe:true,
      attempt:this.outcomeReprobeAttempts});
    const current=()=>!this.stopped&&this.outcomeProbe===probe&&this.currentPlayerSource(source)&&
      this.current(probe.token,['outcome_probe','awaiting_outcome']);
    return this.runOutcomeProbe(probe,current);
  }
  async runOutcomeProbe(probe,current){
    try{
      const freeze=await this.game.freeze({run_ref:this.runRef,generation:this.generation,guard:current});
      if(!current())return bad('superseded_outcome_probe');
      if(freeze?.actions_frozen!==true||freeze.in_flight!==0)throw new Error(freeze?.reason??'api_freeze_unconfirmed');
      const enabled=await this.cu.enable({phase:'player_control',episodeId:this.episodeId,reason:'automatic_visible_outcome_check'});
      if(!current()){await this.releaseCu({phase:this.phase,episodeId:this.episodeId,reason:'superseded_outcome_probe'});return bad('superseded_outcome_probe');}
      this.cuGeneration=enabled.generation;probe.cuGeneration=enabled.generation;
      if(enabled.state!=='ready'||enabled.admission!==true)throw new Error(enabled.failedReason??'cu_runtime_not_ready');
      const cu=await this.cu.status();if(!current())return bad('superseded_outcome_probe');
      probe.previousImageId=(cu.lastImageReceipt??cu.lastObservation??cu.last_observation)?.id??null;
      this.playerControl={control:'computer_use',executor:'interaction',outcome_request_id:probe.id,ready:true,observation_only:true};
      this.phase='awaiting_outcome';
      await this.stamp('awaiting_outcome_observation',{outcome_request_id:probe.id,cu_generation:probe.cuGeneration});
      await this.deliver('interaction',[{type:'host_session_phase',...this.status(),authorization:'current_outcome_observation',
        outcome_request_id:probe.id,cu_generation:probe.cuGeneration,
        instruction:'主机已冻结API并启用本代CU进行终局视觉复核。只取得当前新图并通过current_observation获取回执，携outcome_request_id/observation_id/cu_generation报告outcome_observed。新图明确显示胜利才报victory；You failed to achieve victory!失败弹框报defeat和scene=defeat_dialog，Defeat!计分板报defeat和scene=defeat_score。其他确知画面报non_victory，不确定报unknown。只观察，不点击；工具失败报outcome_failed并给真实failure_reason。'}],{guard:current});
      if(!current())return bad('superseded_outcome_probe');
      return {status:'awaiting_outcome_observation',outcome_request_id:probe.id,cu_generation:probe.cuGeneration,session:this.status()};
    }catch(error){
      if(!current())return bad('superseded_outcome_probe');
      probe.consumed=true;return this.retireOutcome(probe.source,'unknown',error.message);
    }
  }
  async reportOutcome(args){
    const token=this.operationToken(),cu=await this.cu.status();
    if(this.stopped||!this.current(token))return bad('superseded_outcome_observation');
    const receipt=cu.lastImageReceipt??cu.lastObservation??cu.last_observation;
    let source,probe,previousImageId=null;
    if(args.outcome_request_id!==undefined){
      probe=this.outcomeProbe;
      if(!probe||probe.consumed||args.outcome_request_id!==probe.id||!this.current(probe.token,['awaiting_outcome'])||
        !this.currentPlayerSource(probe.source)||cu.generation!==probe.cuGeneration)return bad('stale_or_unbound_outcome_request');
      source=probe.source;previousImageId=probe.previousImageId??null;
    }else if(args.execution_id!==undefined){
      const execution=this.currentExecution(args.execution_id);
      if(!execution||!this.executionOwnsCu())return bad('stale_or_unbound_player_execution');
      source=execution.source;previousImageId=execution.previousImageId??null;
    }else if(args.observation_request_id!==undefined){
      const observation=this.activePlayerObservation;
      if(!observation||!observation.authorized||args.observation_request_id!==observation.id||!this.currentPlayerSource(observation)||
        observation.cuGeneration!==cu.generation||!this.current(observation.token,[observation.phase]))return bad('stale_or_unbound_observation_request');
      source=observation;previousImageId=observation.previousImageId??null;
    }else return bad('bound_outcome_source_required');
    if(args.event==='outcome_failed'){
      if(!nonempty(args.failure_reason))return bad('actual_outcome_failure_required');
    }else if(!['victory','defeat','non_victory','unknown'].includes(args.outcome)||cu.state!=='ready'||cu.admission!==true||
      cu.episodeId!==this.episodeId||cu.generation!==this.cuGeneration||!receipt||receipt.has_image!==true||
      receipt.generation!==cu.generation||args.cu_generation!==cu.generation||args.observation_id!==receipt.id||
      receipt.id===previousImageId||this.usedImages.has(receipt.id))return bad('fresh_bound_cu_image_required');
    const outcome=args.event==='outcome_failed'?'unknown':args.outcome;
    const previousLoad=this.currentExecution();
    const recoverRetiredLoad=previousLoad?.tactical_action==='load'&&previousLoad.id===args.execution_id&&
      this.executionOwnsCu()&&this.phase==='player_control';
    const playerLoad=previousLoad?.lifecycle_action==='load_save'&&previousLoad.id===args.execution_id&&
      source===previousLoad.source&&this.executionOwnsCu()&&this.phase==='player_control'&&
      !this.runRef&&!this.observedExecution(previousLoad);
    if(this.currentDefeatRecovery())return bad('defeat_recovery_already_active');
    if(outcome==='defeat'&&(playerLoad||args.scene!==undefined)&&!['defeat_dialog','defeat_score'].includes(args.scene))
      return bad('actual_defeat_scene_required');
    if(probe)probe.consumed=true;
    if(args.event!=='outcome_failed')this.usedImages.add(receipt.id);
    if(outcome==='defeat'){
      // A player load already owns CU and has retired the old worker. Crossing
      // a results screen must not replace its target or start another review.
      if(playerLoad)return this.queueControlOperation(async()=>{
        const current=()=>this.currentExecution()===previousLoad&&this.executionOwnsCu()&&
          this.current(token,['player_control'])&&!this.stopped;
        const latest=await this.cu.status();
        const image=latest.lastImageReceipt??latest.lastObservation??latest.last_observation;
        if(!current()||this.currentDefeatRecovery()||latest.episodeId!==this.episodeId||
            latest.generation!==cu.generation||latest.state!=='ready'||latest.admission!==true||
            image?.id!==receipt.id)return bad('superseded_defeat_recovery');
        const recovery={id:randomUUID(),execution:previousLoad,playerLoad:true,
          firstScene:args.scene,stage:'player_load',briefing:this.briefing,decision:null};
        this.defeatRecovery=recovery;
        await this.stamp('defeat_recovery_started',{recovery_id:recovery.id,source:'player_load',
          execution_id:previousLoad.id,scene:args.scene,observation_id:receipt.id});
        if(!current()||this.currentDefeatRecovery()!==recovery)return bad('superseded_defeat_recovery');
        return this.grantDefeatScene(recovery);
      },()=>this.currentPlayerSource(source)&&this.current(token,['player_control']));
      this.signalTerminalExperience('defeat');
      if(recoverRetiredLoad||(probe&&nonempty(this.runRef)))
        return this.queueControlOperation(()=>this.startDefeatRecovery({scene:args.scene,
          previousLoad:recoverRetiredLoad?previousLoad:null}),()=>this.currentPlayerSource(source)&&this.current(token));
      return {status:'outcome_observed',outcome,api_handoff_required:false,session:this.status()};
    }
    if(!nonempty(this.runRef)){
      if(args.event==='outcome_failed')return {status:'failed',reason:args.failure_reason,session:this.status(),automatic_retry:false};
      if(outcome==='victory')return {status:'unavailable',reason:'current_game_api_not_connected',outcome,
        evidence_source:'current_cu_visual',session:this.status(),automatic_retry:false};
      return {status:'outcome_observed',outcome,api_handoff_required:false,session:this.status()};
    }
    return this.queueControlOperation(async()=>{
      if(outcome!=='victory')return this.retireOutcome(source,outcome,args.failure_reason??null);
      this.invalidate();const operation=this.operationToken();const current=()=>this.currentPlayerSource(source)&&this.current(operation);
      let cleanup;
      try{cleanup=await this.releaseCu({phase:'victory_wait',episodeId:this.episodeId,reason:'current_visual_victory'});}
      catch(error){return this.outcomeCleanupFailure(error,current);}
      if(!current())return bad('superseded_outcome_observation');
      if(cleanup.state!=='released'||cleanup.admission!==false){
        this.phase='cleanup_blocked';await this.stamp('outcome_cu_release_unconfirmed',{reason:'victory_wait_cu_release_unconfirmed'});
        return bad('outcome_cu_release_unconfirmed');}
      this.outcomeProbe=null;this.playerControl=null;this.phase='victory_wait';this.outcomeReprobeAttempts=0;
      this.terminalEvidence={source:'current_cu_visual',episodeId:this.episodeId,run:this.runRef,session:this.health?.session,
        observation_id:receipt.id,cu_generation:cu.generation};
      await this.stamp('visible_victory_wait',{evidence:this.terminalEvidence,native_victory_verified:false});
      if(!current())return bad('superseded_outcome_observation');
      this.signalTerminalExperience('victory');
      return {status:'waiting_for_player',outcome:'victory',evidence_source:'current_cu_visual',...this.status()};
    },()=>this.currentPlayerSource(source)&&this.current(token));
  }
  currentDefeatRecovery(id=this.defeatRecovery?.id){
    const recovery=this.defeatRecovery;
    return recovery&&recovery.id===id&&this.currentExecution(recovery.execution.id)?recovery:null;
  }
  async startDefeatRecovery({scene,previousLoad}={}){
    const options=this.game.defeatRecoveryOptions?.({episode_id:this.episodeId,run_ref:this.runRef,
      previous_load:previousLoad?{save_name:previousLoad.tactical_save_name,
        profile_name:previousLoad.tactical_save_profile}:null})??{};
    const source={kind:'defeat_recovery',episodeId:this.episodeId,executionRevision:++this.playerExecutionRevision};
    const execution={id:randomUUID(),source,task_text:'Recover the current mission after confirmed defeat',
      initialControl:'computer_use',executor:'interaction',goal_effect:'preserve',lifecycle_action:'none',
      allow_start:false,apiRequested:false,dispatchRequested:false};
    const recovery={id:randomUUID(),execution,stage:'retiring',firstScene:scene,
      briefing:previousLoad?.tactical_briefing??this.briefing,saveFiles:options.save_files??[],saveCount:options.save_count,
      decision:options.prior_save?{decision:'load',...options.prior_save}:null};
    this.defeatRecovery=recovery;
    this.execution=execution;
    const current=()=>this.currentDefeatRecovery(recovery.id)===recovery;
    await this.stamp('defeat_recovery_started',{recovery_id:recovery.id,run_ref:this.runRef,
      ...(recovery.decision?{decision:'load',save_name:recovery.decision.save_name}:{})});
    if(!current())return bad('superseded_defeat_recovery');
    return this.loadSaveEpisode(execution,{queued:true,recovery});
  }
  requestDefeatRecoveryDecision(recovery){
    const current=()=>this.currentDefeatRecovery(recovery.id)===recovery&&!recovery.decision&&
      !['blocked','handoff'].includes(recovery.stage);
    Promise.resolve().then(()=>current()&&this.deliver('tactics',[{type:'defeat_recovery_request',
      recovery_id:recovery.id,save_files:recovery.saveFiles,save_count:recovery.saveCount??recovery.saveFiles.length,
      instruction:'失败画面已确认，宿主正在重开同关。立即用scapi_defeat_recovery回复当前recovery_id。save_files列出本关最近已确认的存档；可精确指定其他已知存档及其玩家档案。没有合适存档就选restart从头打。此回执只决定接下来的恢复方式。'}],{guard:current}))
      .catch(async error=>{
        if(!current())return;
        await this.stamp('defeat_recovery_decision_delivery_failed',{recovery_id:recovery.id,reason:error.message});
        if(current())this.notify('战术组的失败恢复请求未送达：'+error.message);
      }).catch(()=>{});
  }
  async decideDefeatRecovery({recovery_id,decision,save_name,profile_name}={},{queued=false}={}){
    if(!nonempty(recovery_id))return bad('invalid_defeat_recovery_decision');
    const recovery=this.currentDefeatRecovery(recovery_id);
    if(!recovery||['blocked','handoff'].includes(recovery.stage))return bad('stale_defeat_recovery');
    if(recovery.decision||recovery.playerRestart||recovery.playerLoad)return bad('defeat_recovery_already_decided');
    if(!['restart','load'].includes(decision)||(decision==='load'?!nonempty(save_name):
      save_name!==undefined||profile_name!==undefined))return bad('invalid_defeat_recovery_decision');
    recovery.decision={decision,...(decision==='load'?{save_name,profile_name}:{})};
    await this.stamp('defeat_recovery_decided',{recovery_id,decision,...(save_name?{save_name}:{})});
    const current=()=>this.currentDefeatRecovery(recovery_id)===recovery;
    if(!current())return bad('superseded_defeat_recovery');
    if(recovery.stage==='await_decision'){
      const result=await (queued?this.advanceDefeatRecovery(recovery):
        this.queueControlOperation(()=>this.advanceDefeatRecovery(recovery),current));
      if(!current())return bad('superseded_defeat_recovery');
      if(result?.status==='failed')return result;
    }
    return {status:'accepted',recovery_id,decision};
  }
  grantDefeatScene(recovery){
    const atScore=recovery.firstScene==='defeat_score';
    recovery.stage=atScore?'await_restart':'await_score';
    if(!recovery.playerLoad&&!recovery.decision)this.requestDefeatRecoveryDecision(recovery);
    return this.grantDefeatRecovery(recovery,atScore?'defeat_recovery_restart':'defeat_recovery_acknowledge',atScore?
      '重新取图核对 Defeat! 计分板，只点右下角 OK 一次。取得重开新图后报告 defeat_recovery_observed(scene=restart_tips 或 restart_gameplay,input_confirmed=true)。':
      '重新取图。若失败框仍在，只点本框 OK 一次，确认后用计分板新图报告 defeat_recovery_observed(scene=defeat_score,input_confirmed=true)。若点击前已是 Defeat! 计分板，直接用该新图报告同一事件和场景，input_confirmed=false。不要补点已消失的按钮。计分板 OK 等下一步授权。');
  }
  async grantDefeatRecovery(recovery,authorization,instruction){
    const stage=recovery.stage;
    const current=()=>this.currentDefeatRecovery(recovery.id)===recovery&&
      this.phase==='player_control'&&recovery.stage===stage&&this.executionOwnsCu();
    if(!current())return bad('superseded_defeat_recovery');
    const grant={...this.executionPublic(recovery.execution),recovery_id:recovery.id,
      cu_generation:this.cuGeneration,authorization,instruction,
      ...(!recovery.playerRestart&&recovery.decision?.decision==='load'?{save_name:recovery.decision.save_name,
        profile_name:recovery.decision.profile_name??''}:{})};
    try{
      const result=await this.deliver('interaction',[{type:'host_session_phase',...this.status(),...grant}],{guard:current});
      if(!current())return bad('superseded_defeat_recovery');
      if(result?.status==='superseded')throw new Error('defeat_recovery_grant_not_delivered');
      return {status:'control_authorized',control:'computer_use',executor:'interaction',...grant,session:this.status()};
    }catch(error){
      if(!current())return bad('superseded_defeat_recovery');
      return this.blockDefeatRecovery(recovery,error.message);
    }
  }
  async reportDefeatRecoveryFailure(args){
    const recovery=this.currentDefeatRecovery();
    if(!recovery||!this.executionOwnsCu()||args.execution_id!==recovery.execution.id||
      args.cu_generation!==this.cuGeneration||this.phase!=='player_control'||recovery.stage==='blocked')
      return bad('stale_defeat_recovery');
    if(!nonempty(args.failure_reason))return bad('actual_defeat_recovery_failure_required');
    return this.queueControlOperation(()=>this.blockDefeatRecovery(recovery,args.failure_reason),()=>
      this.currentDefeatRecovery(recovery.id)===recovery&&this.phase==='player_control');
  }
  async blockDefeatRecovery(recovery,reason){
    recovery.stage='blocked';
    this.invalidate();this.playerControl=null;this.phase='cleanup_blocked';
    const token=this.operationToken();
    let cleanup;
    try{cleanup=await this.releaseCu({phase:this.phase,episodeId:this.episodeId,reason:'defeat_recovery_blocked'});}
    catch(error){cleanup={state:'cleanup_failed',reason:error.message};}
    const current=()=>!this.stopped&&this.current(token,['cleanup_blocked']);
    if(!current())return bad('superseded_defeat_recovery');
    const clean=cleanup?.state==='released'&&cleanup.admission===false;
    await this.stamp('defeat_recovery_blocked',{recovery_id:recovery.id,reason,cu_cleanup:cleanup});
    if(current())this.notify('本关失败恢复中止：'+reason+(clean?'。':'。CU退出尚未确认。'));
    return {status:'failed',reason,cu_cleanup_verified:clean,automatic_retry:false,session:this.status()};
  }
  async defeatRecoveryObservation(args,execution,receipt){
    const recovery=this.currentDefeatRecovery();
    const scoreAlreadyVisible=recovery?.stage==='await_score'&&args.event==='defeat_recovery_observed'&&
      args.scene==='defeat_score'&&args.input_confirmed===false;
    if(!recovery||recovery.execution!==execution||this.phase!=='player_control'||receipt.id===execution.previousImageId||
      (!scoreAlreadyVisible&&args.input_confirmed!==true))return bad('defeat_recovery_current_confirmed_input_required');
    const {stage}=recovery,{scene,event}=args;
    const step=async(next,boundary)=>{
      recovery.stage=next;this.usedImages.add(receipt.id);
      await this.stamp(boundary,{recovery_id:recovery.id,execution_id:execution.id,scene,observation_id:receipt.id,
        input_confirmed:args.input_confirmed});
    };
    if(stage==='player_restart_recheck'&&event==='defeat_recovery_observed'&&
        ['restart_gameplay','restart_tips'].includes(scene)){
      const opening=this.validateOpeningDialogue(args,event,receipt,scene==='restart_tips'?'tips':'gameplay');
      if(opening.error)return opening.error;
      recovery.decision={decision:'restart'};
      await step('handoff','player_restart_current_game_confirmed');
      return this.bindDefeatRecovery(recovery,scene==='restart_tips'?'tips':'gameplay',receipt,opening.record);
    }
    if(event==='game_loaded'){
      const alreadyLoaded=stage==='player_restart_recheck'&&recovery.loadMayHaveStarted&&recovery.playerRestart;
      if((!alreadyLoaded&&!['load_selected','load_confirmation'].includes(stage))||!['gameplay','tips','game_menu'].includes(scene))
        return bad('defeat_recovery_selected_load_required');
      const opening=this.validateOpeningDialogue(args,event,receipt,scene);
      if(opening.error)return opening.error;
      if(alreadyLoaded)recovery.restartAfterConfirmedLoad=true;
      await step('handoff','defeat_recovery_save_loaded');
      return this.bindDefeatRecovery(recovery,scene,receipt,opening.record);
    }
    if(event!=='defeat_recovery_observed')return bad('unexpected_defeat_recovery_observation');
    if(stage==='await_score'&&scene==='defeat_score'){
      await step('await_restart','defeat_recovery_score_observed');
      return this.grantDefeatRecovery(recovery,'defeat_recovery_restart',
        '当前Defeat!计分板已核实。重新确认画面，只点右下角OK一次；此按钮会自动重开本关。取得新图后报告defeat_recovery_observed，scene为restart_tips或restart_gameplay，input_confirmed=true。');
    }
    if((stage==='await_restart'&&['restart_tips','restart_gameplay'].includes(scene))||
      (stage==='await_interim_tips_close'&&scene==='restart_gameplay')){
      const gameScene=scene==='restart_tips'?'tips':'gameplay';
      const opening=this.validateOpeningDialogue(args,event,receipt,gameScene);
      if(opening.error)return opening.error;
      recovery.restart={scene:gameScene,receipt,opening:opening.record};
      await step('await_decision','defeat_recovery_restart_observed');
      if(this.currentDefeatRecovery(recovery.id)!==recovery)return bad('superseded_defeat_recovery');
      return this.advanceDefeatRecovery(recovery);
    }
    if(stage==='load_select'&&scene==='save_selected'){
      if(args.save_name!==recovery.decision?.save_name)return bad('defeat_recovery_wrong_save_selected');
      if(nonempty(recovery.decision.profile_name)&&args.profile_name!==recovery.decision.profile_name)
        return bad('defeat_recovery_wrong_profile_selected');
      await step('load_selected','defeat_recovery_save_selected');
      return this.grantDefeatRecovery(recovery,'defeat_recovery_confirm_load',
        '只对已核实的目标存档点击Load一次。若出现需另行确认的读档框，取得新图并报告defeat_recovery_observed(scene=load_confirmation)再继续。若直接加载成功，用实际加载后的新图报告game_loaded及实际scene、input_confirmed=true。');
    }
    if(stage==='load_selected'&&scene==='load_confirmation'){
      await step('load_confirmation','defeat_recovery_load_confirmation_observed');
      return this.grantDefeatRecovery(recovery,'defeat_recovery_confirm_load',
        '已核实读档确认框，只确认一次。实际完成加载后取得新的gameplay、Tips或Game Menu图像并报告game_loaded及实际scene、input_confirmed=true。');
    }
    return bad('unexpected_defeat_recovery_observation');
  }
  async advanceDefeatRecovery(recovery){
    if(recovery.stage!=='await_decision')return bad('stale_defeat_recovery_step');
    if(!recovery.playerLoad&&!recovery.decision)return {status:'awaiting_tactical_decision',recovery_id:recovery.id,session:this.status()};
    const {scene,receipt,opening}=recovery.restart;
    if(recovery.decision?.decision==='restart'){
      recovery.stage='handoff';
      return this.bindDefeatRecovery(recovery,scene,receipt,opening);
    }
    if(scene==='tips'){
      recovery.stage='await_interim_tips_close';
      return this.grantDefeatRecovery(recovery,'defeat_recovery_close_interim_tips',
        '当前Tips属于临时重开。只关闭当前Tips，勿操作部队；取得新游戏画面后报告defeat_recovery_observed(scene=restart_gameplay)，等待本次读档导航授权。');
    }
    if(recovery.playerLoad){
      recovery.stage='resume_player_load';
      const nav=await this.grantDefeatRecovery(recovery,'load_save_navigation',
        '现在继续同一个玩家读档任务。当前是临时重开局面，尚未读档。用原 execution_id 打开 Game Menu → Load Game，核对玩家档案及原任务指定的存档。只有目标档实际载入后才取新图报告 game_loaded，按玩家要求继续或保持暂停。');
      if(nav.status==='control_authorized'&&this.currentDefeatRecovery()===recovery)this.defeatRecovery=null;
      return nav;
    }
    recovery.stage='load_select';
    return this.grantDefeatRecovery(recovery,'defeat_recovery_load_save',
      '进入Game Menu → Load Game；核对所属玩家并选中授权的存档，暂不点Load。以看到准确存档被选中的新图报告defeat_recovery_observed(scene=save_selected,save_name=授权名,input_confirmed=true)，指定了profile_name时同时报告当前确认的玩家档案。找不到就报告实际失败。');
  }
  bindDefeatRecovery(recovery,scene,receipt,opening){
    const execution=recovery.execution;
    if(this.currentDefeatRecovery(recovery.id)!==recovery||!this.executionOwnsCu())
      return bad('superseded_defeat_recovery');
    this.briefing=recovery.briefing;
    this.briefingSceneClosed=true;
    this.observedGame={episodeId:this.episodeId,scene,executionId:execution.id,
      cuGeneration:this.cuGeneration,observationId:receipt.id};
    this.hasTips=this.tipsVisible=scene==='tips';
    execution.apiRequested=true;
    this.captureOpeningDialogue(opening);
    return this.connectExecution(execution,opening?{opening_dialogue:opening.text}:{});
  }
  async retireOutcome(source,outcome,reason=null){
    let operation=this.operationToken();const current=()=>this.currentPlayerSource(source)&&this.current(operation);
    let cleanup;
    try{cleanup=await this.releaseCu({phase:'outcome_pause_wait',episodeId:this.episodeId,reason:'outcome_observation_completed'});}
    catch(error){return this.outcomeCleanupFailure(error,current);}
    if(!current())return bad('superseded_outcome_observation');
    if(cleanup.state!=='released'||cleanup.admission!==false){
      this.phase='cleanup_blocked';await this.stamp('outcome_cu_release_unconfirmed',{reason:'outcome_pause_cu_release_unconfirmed'});
      return bad('outcome_cu_release_unconfirmed');}
    this.invalidate();this.generation=randomUUID();this.phase='outcome_pause_wait';this.playerControl=null;this.outcomeProbe=null;
    this.outcomeHandoffSource=null;
    await this.stamp('outcome_pause_wait',{outcome,reason});
    operation=this.operationToken();
    const recovery={source,outcome,reason,token:this.operationToken(),
      lastObservedAt:this.outcomeNow(),attempts:this.outcomeReprobeAttempts??0};this.outcomeRecovery=recovery;
    const valid=()=>current()&&this.outcomeRecovery===recovery&&this.current(recovery.token,['outcome_pause_wait']);
    try{
      await this.game.hold({run_ref:this.runRef,generation:this.generation,guard:valid});
      if(!valid())return bad('superseded_outcome_observation');
      await this.stamp('outcome_not_victory',{outcome,reason});
      if(!valid())return bad('superseded_outcome_observation');
      if(reason||outcome==='unknown')this.notify('终局核查未确认当前画面：'+(reason||'画面不明')+'。保留当前暂停，等待明确指令。');
      return {status:'waiting_for_player_resume',outcome,reason,session:this.status()};
    }catch(error){if(!valid())return bad('superseded_outcome_observation');this.phase='outcome_blocked';
      await this.stamp('outcome_observation_blocked',{reason:error.message});
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};}
  }
  async outcomeCleanupFailure(error,current){
    if(!current())return bad('superseded_outcome_observation');
    this.phase='cleanup_blocked';this.actionsAllowed=false;
    await this.stamp('outcome_cleanup_blocked',{reason:error.message});
    this.notify('终局核查的CU退出未确认：'+error.message+'。尚未放行API或下一关。');
    return {status:'failed',reason:error.message,cu_cleanup_verified:false,session:this.status(),automatic_retry:false};
  }
  // A worker hold can open Menu between the last script frame and health.
  // The worker verifies script release before opening its own native menu.
  // Its optional prewarm sample is not proof of ownership or a prerequisite.
  outcomeBarrier(state,recovery){
    const menu=state.menu_state;
    if(!this.sameRun(state)||!Number.isInteger(state.session?.pid)||!Number.isInteger(state.capture_generation)||
        state.generation!==this.generation||state.handoff_held!==true||state.gameplay_allowed!==false||
        state.api_healthy!==true||state.capture_healthy!==true||state.startup_complete!==true||
        menu?.active!==true||menu.control!==state.control||menu.paused!==state.paused||menu.menu_open!==state.menu_open)
      return this.fault('outcome_resume_identity_or_health_changed');
    const visible=state.visible_phase;
    if(visible?.available===true&&visible.fresh===true&&visible.phase==='victory_visible'&&
        Number.isSafeInteger(visible.sequence)&&visible.sequence>this.phaseSequence)
      return this.confirmNativeVictory(visible);
    const owned=state.handoff_pause_owned===true&&state.control==='paused'&&state.paused===true&&state.menu_open===true;
    const playable=state.handoff_pause_owned===false&&state.control==='player'&&state.paused===false&&state.menu_open===false;
    // The native observer can be unavailable by design. In that case the
    // current bound CU image, not an unavailable native signal, ruled out victory.
    const observed=visible?.available===false?
      visible.reason==='native_observer_unavailable'||visible.reason==='visible_boundary_unverified'&&visible.fresh===true:
      visible?.available===true&&visible.fresh===true&&['paused','playing'].includes(visible.phase);
    if(observed&&state.compaction_blocked===false&&state.role_protection_blocked===false&&(owned||playable))return null;
    // A player menu, a new script lock or a stale observation during readiness
    // invalidates this challenge. Resume polling with actions still frozen.
    if(this.phase!=='outcome_pause_wait'){
      this.invalidate();this.phase='outcome_pause_wait';this.outcomeHandoffSource=null;
      recovery.token=this.operationToken();
    }
    return Promise.resolve({status:'waiting_for_player_resume',session:this.status()});
  }
  resumeOutcome(){
    const recovery=this.outcomeRecovery;
    const valid=()=>!this.stopped&&recovery&&this.outcomeRecovery===recovery&&this.currentPlayerSource(recovery.source)&&this.current(recovery.token,['outcome_pause_wait']);
    if(!valid())return Promise.resolve(bad('no_current_outcome_pause'));
    if(this.outcomeResumeTask)return this.outcomeResumeTask;
    const task=this.queueControlOperation(async()=>{
      const health=await this.game.health({guard:valid});if(!valid())return bad('superseded_outcome_resume');
      if(health?.status==='pending'||health?.information_pending===true||health?.capture_healthy===false||health?.startup_complete===false)
        return {status:'waiting_for_current_health',reason:health?.reason??'current_baseline_pending',session:this.status()};
      if(!this.validHealth(health)||!this.sameRun(health))return this.fault('outcome_resume_identity_or_health_changed');
      if(recovery.outcome!=='non_victory'||recovery.reason)
        return {status:'waiting_for_player_resume',session:this.status()};
      if(health.control==='script'&&recovery.source.automaticOutcome)recovery.source.scripted=true;
      if(health.menu_open===true&&health.handoff_pause_owned!==true){
        recovery.playerMenuObserved=true;
        return {status:'waiting_for_player_resume',session:this.status()};
      }
      const visible=health.visible_phase;
      const nativeTerminal=visible?.available===true&&visible.fresh===true&&
        ['victory_visible','defeat_visible'].includes(visible.phase);
      if(nativeTerminal?visible.phase==='defeat_visible':health.paused===true&&health.menu_open===false){
        if(health.generation!==undefined&&health.generation!==this.generation)
          return this.fault('outcome_resume_identity_or_health_changed');
        const attempts=Number.isSafeInteger(recovery.attempts)?recovery.attempts:0;
        const elapsed=this.outcomeNow()-recovery.lastObservedAt;
        if(attempts<this.outcomeReprobeMaxAttempts&&Number.isFinite(elapsed)&&
          elapsed>=this.outcomeReprobeIntervalMs)
          return this.reprobeOutcome(recovery);
        return {status:'waiting_for_player_resume',session:this.status()};
      }
      recovery.dualReady=recovery.source.automaticOutcome&&
        (recovery.source.scripted||!recovery.playerMenuObserved||health.handoff_pause_owned===true||nativeTerminal);
      if(recovery.dualReady){
        const blocked=this.outcomeBarrier(health,recovery);if(blocked)return blocked;
      }else if(health.paused!==false||health.menu_open!==false||health.control!=='player')
        return {status:'waiting_for_player_resume',session:this.status()};
      this.phase='binding';this.outcomeHandoffSource=recovery.source;
      const token=this.operationToken();await this.stamp('outcome_resume_binding');
      if(this.stopped||!this.current(token,['binding'])||!this.currentPlayerSource(recovery.source))
        return bad('superseded_outcome_resume');
      return this.bindHandoff(token,recovery.source);
    },valid);
    this.outcomeResumeTask=task;task.finally(()=>{if(this.outcomeResumeTask===task)this.outcomeResumeTask=null;}).catch(()=>{});return task;
  }
  async executionObservation(args,cu,receipt){
    const execution=this.currentExecution(args.execution_id);
    const legacyRestartReport=execution?.restart&&(['unexpected_gameplay','defeat_recovery_observed'].includes(args.event)||
      (args.event==='game_loaded'&&args.execution_id===execution.id));
    if(!execution||(!legacyRestartReport&&args.execution_id!==execution.id)||!this.executionOwnsCu())
      return bad('stale_or_unbound_player_execution');
    if(cu.state!=='ready'||cu.admission!==true||cu.episodeId!==this.episodeId||cu.generation!==this.cuGeneration||
      !receipt||receipt.has_image!==true||receipt.generation!==cu.generation||args.cu_generation!==cu.generation||
      args.observation_id!==receipt.id||this.usedImages.has(receipt.id)||
      (this.playerMenu?.executionId===execution.id&&receipt.id===execution.previousImageId))
      return bad('fresh_bound_cu_image_required');
    if(this.playerControl.ready===false)return bad('player_control_not_ready');
    if(legacyRestartReport){
      const fields={execution_id:execution.id,cu_generation:cu.generation,observation_id:receipt.id};
      const scenes=restartObservationScenes[execution.restart.stage];
      if(scenes&&this.phase==='player_control')return {...bad('use_current_restart_mission_observation'),...fields,
        expected_event:'restart_mission_observed',expected_scenes:scenes,failure_event:'restart_mission_failed',
        instruction:'这是已开始的本关在按授权从头重开。不要重做刚才的菜单输入。按当前授权用本图回执报告实际所见；确有成功点击才提交 input_confirmed=true。画面或结果无法确认时报告实际阻碍。'};
      if(this.phase==='awaiting_tips_close'&&execution.tipsCloseAuthorized)
        return {...bad('use_current_restart_tips_handoff'),...fields,expected_event:'tips_dismissed',
          instruction:'已取得新局，按当前 Tips 关闭授权报告结果；若新图证明 Tips 已消失，可报 playing_observed。不要重复已完成的点击。'};
      return {...bad('restart_mission_handoff_pending'),...fields,
        instruction:'已取得重开画面，等待宿主完成当前局的 API 交接并发出后续授权。'};
    }
    const event=args.event;let openingRecord=null;
    const menu=this.playerMenu;
    if(execution.save_and_pause)return bad('save_pause_requires_new_player_resume');
    if(menu?.executionId===execution.id&&(menu.resuming||event==='playing_observed')){
      const current=()=>this.phase==='player_control'&&this.playerMenu===menu&&
        this.playerMenuOwnsCu()&&this.currentExecution(execution.id)===execution&&!menu.suspended&&!menu.returning;
      if(!current()||event!=='playing_observed'||args.tipsVisible===true||
        (args.scene!==undefined&&args.scene!=='gameplay'))return bad('player_menu_playing_observation_required');
      let state;
      try{state=await this.observeFrozenMenu(menu,current);}
      catch(error){return bad(error.message);}
      if(state.menu_open!==false||state.paused!==false||state.control!=='player')
        return bad('player_menu_gameplay_unconfirmed');
      const latest=await this.cu.status();
      if(!current()||latest.state!=='ready'||latest.admission!==true||latest.episodeId!==this.episodeId||
          latest.generation!==this.cuGeneration||
          (latest.lastImageReceipt??latest.lastObservation??latest.last_observation)?.id!==receipt.id)
        return bad('fresh_bound_cu_image_required');
    }
    if(execution.lifecycle_action==='restart_mission'&&execution.restart.stage!=='handoff'){
      const token=this.operationToken();
      const current=()=>this.currentExecution(execution.id)===execution&&this.current(token,['player_control']);
      return this.queueControlOperation(async()=>{
        const latest=await this.cu.status(),image=latest.lastImageReceipt;
        if(!current())return bad('superseded_restart_mission');
        if(latest.generation!==cu.generation||latest.state!=='ready'||latest.admission!==true||
          image?.id!==receipt.id||this.usedImages.has(receipt.id))return bad('fresh_bound_cu_image_required');
        return this.missionRestartObservation(args,execution,receipt);
      },current);
    }
    if(execution.restart&&!(this.phase==='awaiting_tips_close'&&
      ['tips_dismissed','playing_observed'].includes(event)))
      return bad('unexpected_restart_mission_observation');
    if(this.defeatRecovery?.execution===execution&&this.defeatRecovery.stage!=='handoff'){
      const token=this.operationToken();
      return this.queueControlOperation(async()=>{
        const latest=await this.cu.status(),image=latest.lastImageReceipt??latest.lastObservation??latest.last_observation;
        if(!this.currentExecution(execution.id)||!this.current(token,['player_control']))return bad('superseded_defeat_recovery');
        if(latest.generation!==cu.generation||latest.state!=='ready'||latest.admission!==true||
          image?.id!==receipt.id||this.usedImages.has(receipt.id))return bad('fresh_bound_cu_image_required');
        return this.defeatRecoveryObservation(args,execution,receipt);
      },()=>!!this.currentExecution(execution.id)&&this.current(token,['player_control']));
    }
    if(event==='briefing_started'){
      if(this.observedGame?.episodeId===this.episodeId)return bad('unexpected_briefing_start');
      this.briefingStarted=true;this.briefingSceneClosed=false;this.phase='briefing';
    }else if(event==='briefing_finished'){
      if(!this.briefingStarted||this.briefingSceneClosed===true||args.avatars_visible!==0||!nonempty(args.briefing_text))return bad('actual_started_briefing_and_empty_portraits_required');
      const digestBlocked=this.checkBriefingDigestReady(cu);
      if(digestBlocked)return digestBlocked;
      return this.finishBriefing(args,receipt,execution);
    }else if(event==='start_applied'){
      if(!this.currentStartGrant(execution)||args.input_confirmed!==true||execution.startReported)return bad('start_not_authorized_or_unknown');
      if(args.scene!==undefined&&!['gameplay','tips'].includes(args.scene))return bad('invalid_start_scene');
      const opening=this.validateOpeningDialogue(args,'start_applied',receipt,args.scene??null);
      if(opening.error)return opening.error;
      this.invalidate();this.phase='loading';execution.startReported=true;this.briefingSceneClosed=true;this.startedEpisodeId=this.episodeId;
      openingRecord=this.captureOpeningDialogue(opening.record);
    }else if(['game_loaded','tips_visible','playing_observed','unexpected_gameplay'].includes(event)){
      if(this.briefingStarted&&this.startedEpisodeId!==this.episodeId){
        const prior_phase=this.phase;
        this.usedImages.add(receipt.id);this.playerControl=null;this.phase='briefing';
        return this.fault('unexpected_gameplay_before_start',{observation_id:receipt.id,
          cu_generation:cu.generation,reported_event:event,prior_phase});
      }
      if(event==='unexpected_gameplay')return bad('unexpected_gameplay_phase');
      const scene=event==='tips_visible'?'tips':event==='playing_observed'?'gameplay':args.scene;
      if(!['tips','gameplay','game_menu'].includes(scene))return bad('actual_loaded_scene_required');
      const opening=this.validateOpeningDialogue(args,event,receipt,scene);
      if(opening.error)return opening.error;
      if(this.phase==='awaiting_tips_close'&&scene==='gameplay'&&args.tipsVisible!==true){
        // Tips disappeared on their own. A fresh current-generation gameplay
        // image retires the gate without a blind click on vanished Tips.
        this.usedImages.add(receipt.id);this.hasTips=this.tipsVisible=false;
        this.tipsCloseAuthorized=false;
        this.briefingSceneClosed=true;
        this.observedGame={episodeId:this.episodeId,scene:'gameplay',executionId:execution.id,
          cuGeneration:cu.generation,observationId:receipt.id};
        openingRecord=this.captureOpeningDialogue(opening.record);
        await this.stamp('tips_close_reported',{...this.executionPublic(execution),observation_id:receipt.id,
          source:'current_gameplay_without_tips',via:event,
          ...(openingRecord?{opening_dialogue:openingRecord.text}:{})});
        if(!this.currentExecution(execution.id))return bad('superseded_player_command');
        return this.finishHandoff();
      }
      this.briefingSceneClosed=true;
      if(menu?.executionId===execution.id&&event==='playing_observed'){
        menu.returning=true;
        // An earlier API task (for example, secure units before saving) is
        // not by itself permission to resume after this CU step.
        execution.apiRequested=false;
      }
      this.observedGame={episodeId:this.episodeId,scene,executionId:execution.id,cuGeneration:cu.generation,observationId:receipt.id};
      this.hasTips=this.tipsVisible=scene==='tips';this.usedImages.add(receipt.id);
      this.tipsCloseAuthorized=false;
      openingRecord=this.captureOpeningDialogue(opening.record);
      // The checkpoint owns this return. No player command is needed after
      // Interaction has shown the new scene for this load execution.
      if(event==='game_loaded'&&execution.tactical_action==='load')execution.apiRequested=true;
      return this.queueControlOperation(()=>this.connectExecution(execution,
        openingRecord?{opening_dialogue:openingRecord.text}:{}),()=>!!this.currentExecution(execution.id));
    }else if(event==='tips_dismissed'){
      if(this.phase!=='awaiting_tips_close'||this.tipsCloseAuthorized!==true||
        !execution.apiRequested||!execution.tipsCloseAuthorized||args.input_confirmed!==true)
        return bad('tips_close_not_authorized_or_unknown');
      this.usedImages.add(receipt.id);this.hasTips=this.tipsVisible=false;this.tipsCloseAuthorized=false;
      this.observedGame={episodeId:this.episodeId,scene:'gameplay',executionId:execution.id,cuGeneration:cu.generation,observationId:receipt.id};
      return this.finishHandoff();
    }else return bad('unsupported_visual_phase');
    this.usedImages.add(receipt.id);await this.stamp(event,{...this.executionPublic(execution),observation_id:receipt.id,
      ...(openingRecord?{opening_dialogue:openingRecord.text}:{})});
    return this.currentExecution(execution.id)?{status:'accepted',...this.executionPublic(execution),session:this.status()}:bad('superseded_player_command');
  }
  canConnectObservedGame(){
    return !this.stopped&&!this.victoryControlLocked()&&this.phase!=='playing'&&!!this.currentExecution()&&
      !this.isPlayerMenuHandoff(this.execution.source)&&
      this.observedExecution()&&!this.execution.bindingFailure&&!this.bindingTask&&
      !this.execution.apiRequested&&
      !this.pendingRestartAfterPlayerLoad(this.execution)&&
      !['fault','cleanup_blocked','stopped'].includes(this.phase);
  }
  connectObservedGame(){
    if(!this.canConnectObservedGame())return Promise.resolve(bad('no_current_observed_game_connection'));
    const execution=this.currentExecution();
    execution.apiRequested=true;execution.executor='tactics';
    return this.queueControlOperation(()=>this.connectExecution(execution),()=>!!this.currentExecution(execution.id));
  }
  async connectExecution(execution,extra={}){
    if(this.victoryControlLocked())return bad('victory_wait_control_locked');
    if(!this.currentExecution(execution.id))return bad('superseded_player_command');
    if(execution.bindingFailure)return {status:'failed',reason:execution.bindingFailure,automatic_retry:false,session:this.status()};
    if(!this.observedExecution(execution)&&!this.runRef){
      await this.deliver('interaction',[{type:'host_session_phase',...this.executionPublic(execution),
        authorization:'observe_current_loaded_game',instruction:'实际取得当前新图；若已进入游戏、Tips或游戏Menu，携本execution_id报告game_loaded和实际scene。尚在菜单则继续当前已授权任务，不点击未经授权的Start，不要求玩家另发连接口令。'}],
        {guard:()=>!!this.currentExecution(execution.id)});
      return this.currentExecution(execution.id)?{status:'awaiting_current_game_observation',...this.executionPublic(execution),session:this.status()}:bad('superseded_player_command');
    }
    // Freezing a worker consumes its generation. Returning this same game to
    // the API must name a new handoff even when CU reports its image first.
    if(execution.cuFreeze?.generation===this.generation)this.generation=randomUUID();
    this.invalidate();this.phase='binding';let token=this.operationToken();
    await this.stamp('execution_binding',{...this.executionPublic(execution),...extra});
    const valid=()=>!this.stopped&&!!this.currentExecution(execution.id)&&this.current(token,['binding']);
    const keep_cu=this.executionOwnsCu();
    try{
      const task=Promise.resolve().then(()=>this.onLoad({guard:valid,keep_cu,...this.executionPublic(execution),
        episode_id:this.episodeId,observed_scene:this.observedGame?.scene,
        ...(execution.restart?{restart_from_episode:execution.restart.oldEpisode}:{})}));
      this.bindingTask=task;
      try{await task;}finally{if(this.bindingTask===task)this.bindingTask=null;}
      if(!valid())return bad('superseded_session_binding');
      return await this.bindHandoff(token,execution.source);
    }catch(error){
      if(!this.currentExecution(execution.id)||this.stopped)return bad('superseded_player_command');
      let failure;
      if(this.phase==='fault'&&this.faultTask){
        failure=await this.faultTask;
      }else if(this.generation===token.generation&&
        ['binding','handoff_ready','role_preparation_wait'].includes(this.phase)){
        execution.bindingFailure=error.message;
        failure=await this.fault(error.message);
      }else return bad('superseded_session_binding');
      if(!this.currentExecution(execution.id)||this.stopped)return bad('superseded_player_command');
      return {...failure,...this.executionPublic(execution)};
    }
  }
  async bindHandoff(token,playerSource=null){
    this.tipsCloseAuthorized=false;
    const activity={};this.bindingActivity=activity;
    try{
    const valid=()=>!this.stopped&&(!playerSource||this.currentPlayerSource(playerSource))&&this.current(token,['binding']);
    const health=await this.game.health({guard:valid,keep_cu:this.executionOwnsCu()});if(!valid())return bad('superseded_session_binding');
    if(!this.validHealth(health))return this.fault('current_episode_health_unconfirmed');
    const scripted=this.isOutcomeHandoff(playerSource)&&this.outcomeRecovery.dualReady;
    if(scripted){
      const blocked=this.outcomeBarrier(health,this.outcomeRecovery);if(blocked)return blocked;
    }
    const execution=this.currentExecution();
    const restart=execution?.source===playerSource?execution.restart:null;
    const freeze=execution?.source===playerSource?execution.cuFreeze:null;
    if(freeze&&(freeze.run!==health.run_ref||freeze.session&&
      ['pid','process_creation','epoch'].some(key=>freeze.session[key]!==health.session[key])))
      return this.fault('handoff_health_or_identity_changed');
    if(this.playerMenu?.returning&&this.playerMenu.executionId===execution?.id&&
        (!this.isPlayerMenuHandoff(playerSource)||!this.sameRun(health)||health.role_protection_blocked===true||
          health.compaction_blocked===true))return this.fault('player_menu_handoff_unconfirmed');
    if(restart&&(!restart.completed||this.episodeId===restart.oldEpisode||
      health.session.pid!==restart.process.pid||health.session.process_creation!==restart.process.process_creation))
      return this.fault('restart_mission_replacement_identity_unconfirmed');
    if(this.runRef!==health.run_ref){this.invalidate();this.briefingDelivery=null;this.runRef=health.run_ref;token=this.operationToken();}
    this.health=health;
    const held=await this.game.hold({run_ref:this.runRef,generation:this.generation,guard:valid});
    if(!valid())return bad('superseded_session_binding');
    if(scripted){
      if(held?.status!=='held')return this.fault('outcome_hold_unconfirmed');
      const blocked=this.outcomeBarrier(held,this.outcomeRecovery);if(blocked)return blocked;
    }
    if(held&&typeof held==='object'&&held.handoff_pause_owned!==undefined)
      this.health={...this.health,paused:held.paused,menu_open:held.menu_open,
        handoff_pause_owned:held.handoff_pause_owned};
    if(!nonempty(this.briefing))this.briefingDelivery=null;
    else if(this.briefingDelivery?.runRef!==this.runRef||this.briefingDelivery?.briefing!==this.briefing){
      await this.game.briefing?.({run_ref:this.runRef,generation:this.generation,objectives:this.briefing,guard:valid});
      this.briefingDelivery={runRef:this.runRef,briefing:this.briefing};
    }
    if(!valid())return bad('superseded_session_binding');
    await this.stamp('first_current_api_state',{run_ref:this.runRef,session:health.session,
      ...(this.pendingOpeningDialogues.length?{opening_dialogue:this.pendingOpeningDialogues
        .map(record=>record.text).join('\n')}:{})});
    if(!valid())return bad('superseded_session_binding');
    activity.identityVerified=true;
    // Load had already completed when the player changed the decision. Retire
    // this verified, held worker before offering any readiness for that save.
    const recovery=this.currentDefeatRecovery();
    if(recovery?.restartAfterConfirmedLoad&&recovery.execution.source===playerSource)
      return this.restartHeldRecovery(recovery,recovery.playerRestart);
    try{await this.onBeforeHandoffReady?.({run_ref:this.runRef,generation:this.generation,episode_id:this.episodeId,
      checkpointHandoff:this.isCheckpointHandoff(playerSource)||this.isPlayerMenuHandoff(playerSource),
      ...(restart?{missionRestart:{source:restart.source}}:{}),
      ...(this.currentDefeatRecovery()?.stage==='handoff'?{defeatRecovery:{recovery_id:this.defeatRecovery.id,
        ...this.defeatRecovery.decision}}:{}),
      tacticalSave:this.currentExecution()?.tactical_action==='load'?{
        save_name:this.execution.tactical_save_name,profile_name:this.execution.tactical_save_profile}:null});}
    catch(error){if(!valid())return bad('superseded_session_binding');return this.fault(error.message);}
    if(!valid())return bad('superseded_session_binding');
    const stage=health.role_protection_blocked===true?'recovery':'handoff';
    activity.atReadiness=true;
    if(this.hasTips)await this.stamp('tips_role_prewarm_wait',{run_ref:this.runRef,
      checkpoint_handoff:this.isCheckpointHandoff(playerSource),tips_close_authorized:false});
    const readiness=await this.requestReady(stage,playerSource);
    if(playerSource&&!this.currentPlayerSource(playerSource))return bad('superseded_player_command');
    if(readiness?.status&&readiness.status!=='waiting_for_role_preparation')return readiness;
    if(!['handoff_ready','role_preparation_wait'].includes(this.phase))return bad('api_handoff_unconfirmed');
    return {status:'awaiting_role_readiness',...this.status()};
    }finally{if(this.bindingActivity===activity)this.bindingActivity=null;}
  }
  playerIntentRequest(){
    const source=this.playerIntent;
    return source?{intent_request_id:source.id,goal_version:source.goalVersion,
      phase:source.phase,generation:source.token.generation,episode_id:source.token.episodeId,
      tool:'scapi_player_intent'}:null;
  }
  playerObservationRequest(){
    const source=this.playerObservation;
    return !this.stopped&&source&&!source.consumed?{observation_request_id:source.id,goal_version:source.goalVersion,
      phase:source.phase,generation:source.token.generation,episode_id:source.token.episodeId,
      tool:'scapi_session_observation',event:'request_observation'}:null;
  }
  playerCommandRequest(){
    const source=this.playerCommand;
    return !this.stopped&&source&&!source.consumed?{command_request_id:source.id,goal_version:source.goalVersion,
      episode_id:source.episodeId,tool:'scapi_player_command'}:null;
  }
  currentPlayerSource(source){
    return !this.stopped&&this.phase!=='stopped'&&source&&source.episodeId===this.episodeId&&
      (source.executionRevision!==undefined?source.executionRevision===this.playerExecutionRevision:source.revision===this.playerMessageRevision);
  }
  acceptPlayerCommand(source,details={}){
    source.executionRevision=++this.playerExecutionRevision;
    this.tacticalCheckpoint=null;
    this.tacticalLoadPending=null;
    this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
    this.defeatRecovery=null;
    this.recordPlayerDirective(source,details);
  }
  recordPlayerDirective(source,details,delivery){
    const goal=this.onPlayerCommand({source_text:source.message,command_request_id:source.id,...details},delivery);
    if(Number.isSafeInteger(goal))source.goalVersion=goal;
  }
  playerControlCu(source,options={},control={}){
    if(this.phase==='human_takeover')return Promise.resolve(bad('human_takeover_active'));
    return this.queuePlayerControl(source,()=>this.activatePlayerControlCu(source,options),
      {invalidate:true,nested:control.nested===true});
  }
  queuePlayerControl(source,activate,{invalidate=false,nested=false}={}){
    if(invalidate&&this.currentPlayerSource(source))this.invalidate();
    if(nested)return Promise.resolve().then(()=>this.currentPlayerSource(source)?activate():bad('superseded_player_command'));
    return this.queueControlOperation(activate,()=>this.currentPlayerSource(source));
  }
  queueControlOperation(activate,valid){
    // Both CU acquisition and the entire API-return binding/readiness request
    // share one owner queue. Late work completes before the next owner starts.
    const previous=this.playerControlTask;
    const task=(async()=>{if(previous)await previous.catch(()=>{});
      if(!valid())return bad('superseded_player_command');return activate();})();
    this.playerControlTask=task;
    task.finally(()=>{if(this.playerControlTask===task)this.playerControlTask=null;}).catch(()=>{});
    return task;
  }
  canReuseApiHandoff(execution){
    if(!execution||this.execution!==execution||execution.bindingFailure||execution.dispatchRequested!==true)return false;
    if(!this.observedExecution(execution))return false;
    if(!['binding','role_preparation_wait','handoff_ready','awaiting_tips_close'].includes(this.phase))return false;
    if(!this.challenge&&['handoff_ready','awaiting_tips_close'].includes(this.phase))return false;
    return !this.challenge||this.challenge.playerSource===execution.source;
  }
  async resumeReusedApiHandoff(execution){
    if(this.stopped||!this.currentExecution(execution.id))return null;
    const challenge=this.challenge;
    if(!challenge||challenge.playerSource!==execution.source||!this.challengeCurrent(challenge))
      return null;
    if(!challenge.requiredRoles.every(role=>challenge.ready.has(role)&&challenge.accepted.has(role)))
      return null;
    if(this.phase==='awaiting_tips_close')return null;
    if(this.hasTips)return this.authorizeTipsClose(challenge,this.currentExecution());
    if(this.phase==='handoff_ready')return this.completeHandoff(challenge);
    return null;
  }
  async activatePlayerControlApi(source,{reuseHandoff=false}={}){
    if(this.victoryControlLocked())return bad('victory_wait_control_locked');
    if(!this.currentPlayerSource(source))return bad('superseded_player_command');
    const execution=this.currentExecution();
    if(this.pendingRestartAfterPlayerLoad(execution))return bad('restart_mission_pending_after_load');
    if(reuseHandoff&&execution){
      // game_loaded already owns the native handoff pause and its one readiness
      // challenge. Keep that exact generation; only the owner label changes.
      execution.apiRequested=true;
      if(this.playerControl)Object.assign(this.playerControl,this.executionPublic(execution));
      else this.playerControl={control:'api',...this.executionPublic(execution),ready:false};
      if(this.bindingTask){
        try{await this.bindingTask;}
        catch(error){
          if(!this.currentExecution(execution.id))return bad('superseded_player_command');
          return {status:'failed',reason:error.message,...this.executionPublic(execution),
            session:this.status(),automatic_retry:false};
        }
        if(!this.currentExecution(execution.id))return bad('superseded_player_command');
      }
      // A paused game already has a single live challenge. Dispatch once, at
      // completion, so an outstanding Tactics receipt cannot stall this queue.
      if(this.isPlayerMenuHandoff(source)){
        const result=await this.resumeReusedApiHandoff(execution);
        return result??{status:'awaiting_role_readiness',session:this.status()};
      }
      // Dispatch before resuming so completeHandoff never mints a second
      // player_command for this execution.
      const dispatched=await this.dispatchExecution(execution,'api');
      if(dispatched.status!=='player_command_dispatched')return dispatched;
      const resumed=await this.resumeReusedApiHandoff(execution);
      return {...dispatched,...(resumed?{handoff:resumed}:{})};
    }
    const returning=this.phase!=='playing'||!!this.playerControl||!!this.challenge;
    if(returning){
      if(execution){
        if(this.phase==='fault'&&this.faultTask){
          await this.faultTask;
          if(this.stopped||!this.currentExecution(execution.id))return bad('superseded_player_command');
        }
        execution.apiRequested=true;
        this.generation=randomUUID();this.faultTask=null;
        if(!this.runRef&&!this.observedExecution(execution)&&!this.executionOwnsCu()){
          const observation=await this.activatePlayerControlCu(source,{observationOnly:true});
          if(observation.status!=='control_authorized')return observation;
        }
        if(!this.playerControl)this.playerControl={control:'api',...this.executionPublic(execution),ready:false};
        else Object.assign(this.playerControl,this.executionPublic(execution));
        return this.connectExecution(execution);
      }
      if(this.phase==='fault')return this.recover(source);
    }
    return {status:'api_control_prepared',session:this.status()};
  }
  async activatePlayerControlCu(source,{observationOnly=false}={}){
    if(this.victoryControlLocked())return bad('victory_wait_control_locked');
    if(!this.currentPlayerSource(source))return bad('stale_or_unbound_player_command');
    const previousMenu=this.phase==='player_control'&&this.playerMenuOwnsCu()?this.playerMenu:null;
    if(this.phase==='player_control'&&this.playerMenu&&!previousMenu)return bad('player_menu_ownership_unconfirmed');
    const task=this.currentExecution();
    const playerTask=!observationOnly&&!source.kind&&task?.source===source&&task.lifecycle_action==='none'&&
      !task.allow_start&&this.runRef&&this.health?.session&&this.game.observePlayerControl;
    const transfer=playerTask&&this.phase==='handoff_ready'&&task.loadMenuHandoff;
    const trackMenu=playerTask&&(this.phase==='playing'||previousMenu||transfer);
    const reopenMenu=!!previousMenu?.suspended;
    const previousFault=this.faultTask;
    const previousPreparation=this.preparationTask;
    this.invalidate();this.generation=randomUUID();this.phase='player_control';
    this.playerControl={executor:'interaction',control:'computer_use',...this.executionPublic(),
      goal_version:source.goalVersion,observation_only:observationOnly,ready:false};
    // Account for compaction even between freezing the worker and finishing
    // CU acquisition. No return is eligible until both receipts are checked.
    let menu=this.playerMenu=trackMenu?{episodeId:this.episodeId,executionId:task.id,run_ref:this.runRef,
      generation:this.generation,cuGeneration:this.cuGeneration,session:{...this.health.session},
      capture_generation:this.health.capture_generation}:null;
    try{this.onPlayerControl?.({phase:this.phase,episode_id:this.episodeId,source:'player_control'});}catch{}
    await this.stamp('player_control_started',{...this.playerControl});
    const token=this.operationToken();
    const current=()=>this.currentPlayerSource(source)&&this.current(token,['player_control'])&&
      (!menu||this.playerMenu===menu);
    let cuAttempted=!!transfer;
    try{
      // Finish a protection operation already in flight before changing owner.
      // Its continuation is generation-checked and cannot release the new CU.
      if(previousFault)await previousFault;
      if(!current())return bad('superseded_player_command');
      if(previousPreparation)await previousPreparation;
      if(!current())return bad('superseded_player_command');
      if(transfer){
        // Freeze clears the worker's ownership record. Verify the *old*
        // generation immediately beforehand, without initiating another hold.
        const held=await this.game.inspectHandoff({run_ref:transfer.run_ref,generation:transfer.generation,guard:current});
        if(!current())return bad('superseded_player_command');
        if(!this.validHealth(held)||!this.sameRun(held)||held.generation!==transfer.generation||
            this.episodeId!==transfer.episodeId||this.cuGeneration!==transfer.cuGeneration||
            held.handoff_held!==true||held.handoff_pause_owned!==true||held.menu_open!==true||
            held.paused!==true||held.control!=='paused'||held.actions_armed!==false||held.gameplay_allowed!==false||
            held.role_protection_blocked!==false||held.compaction_blocked!==false||
            this.game.operatorCompactionActive?.())throw new Error('load_menu_ownership_unconfirmed');
      }
      if(this.runRef){
        if(typeof this.game.freeze!=='function')throw new Error('api_freeze_unavailable');
        const freeze=await this.game.freeze({run_ref:this.runRef,generation:this.generation});
        if(!current())return bad('superseded_player_command');
        if(freeze?.actions_frozen!==true||freeze.in_flight!==0)throw new Error(freeze?.reason??'api_freeze_unconfirmed');
        const execution=this.currentExecution();
        if(execution)execution.cuFreeze={generation:this.generation,run:this.runRef,session:freeze.session??this.health?.session};
        if(menu&&freeze.player_control_owned===true){
          if(!freeze.session||freeze.generation!==menu.generation||freeze.run_ref!==menu.run_ref||
              ['pid','process_creation','epoch'].some(key=>freeze.session[key]!==menu.session[key]))
            throw new Error('player_menu_identity_changed');
          const observed=await this.observeFrozenMenu(menu,current);
          if(!current()||this.playerMenu!==menu)return bad('superseded_player_command');
          if(transfer&&(observed.menu_open!==true||observed.paused!==true||observed.control!=='paused'))
            throw new Error('load_menu_ownership_unconfirmed');
          if(observed.menu_open===true&&!previousMenu&&!transfer)throw new Error('unowned_game_menu');
          menu.resuming=!!previousMenu&&!task.save_and_pause&&observed.menu_open===true&&observed.paused===true;
          if(reopenMenu&&!menu.resuming&&!(task.save_and_pause&&observed.menu_open===true&&observed.paused===true))
            throw new Error('player_menu_protection_unconfirmed');
        }else if(previousMenu||transfer)throw new Error('player_menu_ownership_unconfirmed');
        else menu=this.playerMenu=null;
      }
      if(task?.save_and_pause&&!menu)throw new Error('save_pause_requires_frozen_game');
      const previousRelease=this.cuReleaseTask;
      if(previousRelease)try{await previousRelease;}catch{}
      if(!current())return bad('superseded_player_command');
      let state=await this.cu.status();
      if(!current())return bad('superseded_player_command');
      if((previousMenu||transfer)&&!reopenMenu&&(state.state!=='ready'||state.admission!==true||
        state.episodeId!==this.episodeId||state.generation!==(previousMenu??transfer).cuGeneration))
        throw new Error('player_menu_cu_changed');
      let previousImageId=(state.lastImageReceipt??state.lastObservation??state.last_observation)?.id??null;
      if(state.state==='cleanup_failed'){
        state=await this.releaseCu({phase:'player_control',episodeId:this.episodeId,reason:'explicit_player_resource_recovery'});
        if(!current())return bad('superseded_player_command');
        if(state.state!=='released'||state.admission!==false)throw new Error('cu_cleanup_unconfirmed');
        previousImageId??=(state.lastImageReceipt??state.lastObservation??state.last_observation)?.id??null;
      }
      // Any screenshot that already existed when control was authorized is not
      // fresh outcome evidence for this execution.
      if(this.currentExecution())this.execution.previousImageId=previousImageId;
      cuAttempted=true;
      const enabled=await this.cu.enable({phase:'player_control',episodeId:this.episodeId,reason:'explicit_player_command',
        ...(task?.save_and_pause?{savePauseId:task.id,savePauseName:task.save_and_pause.save_name}:{})});
      if(!current()){
        await this.releaseCu({phase:this.stopped?'stopped':this.phase,episodeId:this.episodeId,reason:'superseded_player_command'});
        return bad('superseded_player_command');
      }
      this.cuGeneration=enabled.generation;
      if(enabled.state!=='ready'||enabled.admission!==true||!Number.isSafeInteger(enabled.generation)||enabled.generation<=0)
        throw new Error(enabled.failedReason??'cu_runtime_not_ready');
      if(task?.save_and_pause&&enabled.savePauseId!==task.id)throw new Error('save_pause_grant_unavailable');
      this.playerControl.ready=true;
      if(this.playerMenu)this.playerMenu.cuGeneration=this.cuGeneration;
      await this.stamp('player_control_authorized',{...this.playerControl,cu_generation:this.cuGeneration});
      if(!current())return bad('superseded_player_command');
      if(this.playerMenu?.resuming&&(this.playerMenu.suspended||this.game.operatorCompactionActive?.())){
        // This grant itself owns the control queue. The cleanup queued behind
        // it can start only once we return.
        if(!this.playerMenu.suspended)this.suspendMenuResume(this.playerMenu).catch(error=>{
          if(this.playerMenu===menu&&!this.stopped)this.fault(error.message);
        });
        return {status:'waiting_for_operator_compaction',...this.executionPublic(),session:this.status()};
      }
      return {status:'control_authorized',executor:'interaction',control:'computer_use',cu_generation:this.cuGeneration,
        ...(task?.save_and_pause?{save_and_pause:{save_name:task.save_and_pause.save_name,
          profile_name:task.save_and_pause.profile_name}}:{}),
        ...this.executionPublic(),session:this.status(),instruction:observationOnly?
          '玩家已要求查看画面，CU已启动。现在实际调用原版CU查看并报告本次结果；本请求只授权观察。':
          task?.save_and_pause?'保存并保持暂停。核对新图，在 Save 或确认覆盖的单击中传入 save_confirmation。等待同一次点击的写盘与暂停回执，核对画面后用 record_save 记录上下文。不要重放输入或自行继续。':
          '玩家明确命令已接通，交流现在使用原版CU实际执行task_text中的任务。先取得当前画面，按授权操作；阶段不是拒绝理由。工具回执不是任务完成证明。'};
    }catch(error){
      if(!current())return bad('superseded_player_command');
      menu=this.playerMenu=null;
      this.playerControl.ready=false;
      let cleanup;
      if(cuAttempted){
        try{cleanup=await this.releaseCu({phase:'player_control',episodeId:this.episodeId,reason:'player_cu_activation_failed'});}
        catch(cleanupError){cleanup={state:'cleanup_failed',reason:cleanupError.message};}
        if(!current())return bad('superseded_player_command');
      }
      const result={status:'failed',reason:error.message,command_sent:false,session:this.status(),automatic_retry:false,
        ...(cleanup?{cu_cleanup:cleanup}:{} )};
      await this.stamp('player_control_failed',{reason:error.message,source_text:source.message,cu_cleanup:cleanup??null});
      if(!current())return bad('superseded_player_command');
      return result;
    }
  }
  async executePlayerCommand(role,args){
    if(this.phase==='human_takeover')return bad('human_takeover_active');
    if(role!=='interaction')return bad('interaction_player_command_only');
    if(this.stopped)return bad('session_stopped');
    const fields=['command_request_id','source_text','decision','control','executor','execution_id',
      'task_text','goal_effect','notify_roles','notification_text','allow_start','lifecycle_action','save_and_pause'];
    if(!args||Object.keys(args).some(key=>!fields.includes(key))||!['execute','withhold'].includes(args.decision))return bad('invalid_player_command');
    const continuing=args.execution_id!==undefined;
    const supersededOutcome=!continuing?(this.outcomeProbe??this.outcomeRecovery):null;
    let execution=continuing?this.currentExecution(args.execution_id):null;
    const source=continuing?execution?.source:this.playerCommand;
    if(['tactical_checkpoint','defeat_recovery','tactical_restart'].includes(source?.kind))return bad('stale_or_unbound_player_command');
    if(!source||(!continuing&&source.consumed)||args.command_request_id!==source.id||args.source_text!==source.message||
      !this.currentPlayerSource(source))return bad('stale_or_unbound_player_command');
    if(!continuing&&source.restartAfterLoad)return bad('restart_mission_already_pending');
    if(args.decision==='execute'&&(!['computer_use','api','none'].includes(args.control)||
      !['interaction','tactics','operator'].includes(args.executor)))return bad('invalid_player_command');
    if(args.decision==='execute'&&this.victoryControlLocked()){
      // Generic CU (including a CU continuation) and API handoff both
      // replace victory_wait. Keep chat/relay and distinct lifecycle tasks.
      if(!continuing&&args.lifecycle_action==='continue_episode'){
        if(!this.canContinueFrom(source))return bad('victory_review_not_ready');
      }else if(args.control!=='none'&&(continuing||!['load_save','restart_mission'].includes(args.lifecycle_action)))
        return bad('victory_wait_control_locked');
    }
    if(args.decision==='execute'&&args.control==='api'&&this.phase==='player_control'){
      const menu=this.playerMenu;
      if(this.currentExecution()?.save_and_pause)return bad('save_pause_requires_new_player_resume');
      if(this.playerControl?.ready===false&&execution?.cuFreeze)return bad('player_control_not_ready');
      if(menu){
        if(menu.resuming||!this.playerMenuOwnsCu())return bad('player_menu_playing_observation_required');
        const current=()=>this.playerMenu===menu&&this.playerMenuOwnsCu()&&
          this.currentPlayerSource(source)&&this.phase==='player_control';
        let state;
        try{state=await this.observeFrozenMenu(menu,current);}
        catch(error){return bad(error.message);}
        if(state.menu_open!==false||state.paused!==false)return bad('player_menu_resume_requires_cu');
      }
    }
    if(continuing){
      if(this.currentDefeatRecovery()?.playerLoad)return bad('player_load_crossing_defeat');
      if(execution.lifecycle_action==='restart_mission')return bad('restart_mission_handoff_is_host_owned');
      if(this.pendingRestartAfterPlayerLoad(execution))return bad('restart_mission_pending_after_load');
      const unchanged=!['task_text','goal_effect','notify_roles','notification_text','allow_start','lifecycle_action','save_and_pause'].some(
        key=>Object.hasOwn(args,key)&&JSON.stringify(args[key])!==JSON.stringify(execution[key]));
      const cuToApi=args.control==='api'&&execution.initialControl==='computer_use'&&!execution.apiRequested;
      const apiToCu=args.control==='computer_use'&&args.executor==='interaction'&&
        execution.initialControl==='api'&&!execution.cuContinuationRequested;
      const cuBackToApi=args.control==='api'&&execution.initialControl==='api'&&
        execution.cuContinuationRequested&&!execution.apiResumedAfterCu;
      if(args.decision!=='execute'||!unchanged||(!cuToApi&&!apiToCu&&!cuBackToApi))return bad('stale_or_unbound_player_continuation');
      if(cuToApi){execution.executor=args.executor;execution.apiRequested=true;execution.dispatchRequested=true;}
      else if(apiToCu){execution.executor='interaction';execution.cuContinuationRequested=true;}
      else{execution.executor=args.executor;execution.apiResumedAfterCu=true;execution.dispatched=false;}
    }else{
      if(args.decision==='withhold'){source.consumed=true;return {status:'withheld',session:this.status()};}
      const goal_effect=args.goal_effect??'preserve',notify_roles=args.notify_roles??[],allow_start=args.allow_start??false,
        lifecycle_action=args.lifecycle_action??'none';
      if(!nonempty(args.task_text)||!['preserve','replace'].includes(goal_effect)||typeof allow_start!=='boolean'||
        !['none','continue_episode','load_save','restart_mission'].includes(lifecycle_action)||
        !Array.isArray(notify_roles)||new Set(notify_roles).size!==notify_roles.length||
        notify_roles.some(role=>!['tactics','operator'].includes(role))||
        args.notification_text!==undefined&&!nonempty(args.notification_text)||
        notify_roles.length&&!nonempty(args.notification_text))return bad('invalid_player_command_metadata');
      if(lifecycle_action==='load_save'&&(args.control!=='computer_use'||args.executor!=='interaction'||allow_start))
        return bad('load_save_requires_cu_interaction');
      const pause=args.save_and_pause;
      const binding=this.currentExecution();
      if(pause&&this.phase==='binding'&&this.playerControlTask&&this.observedExecution(binding)&&
          (binding.tactical_action==='load'||binding.lifecycle_action==='load_save')){
        await this.playerControlTask;
        if(!this.currentPlayerSource(source)||this.currentExecution()!==binding||source.consumed)
          return bad('superseded_player_command');
      }
      const transfer=args.control==='computer_use'&&lifecycle_action==='none'&&this.loadMenuHandoff();
      if(pause!==undefined&&(!pause||typeof pause!=='object'||Array.isArray(pause)||
          Object.keys(pause).some(key=>!['save_name','profile_name','evidence_text'].includes(key))||
          !nonempty(pause.save_name)||!nonempty(pause.save_name.trim().replace(/\.sng$/i,''))||
          (pause.profile_name!==undefined&&!nonempty(pause.profile_name))||!nonempty(pause.evidence_text)||
          !source.message.includes(pause.evidence_text)||allow_start||source.startConfirmation||
          lifecycle_action!=='none'||!this.runRef||!this.health?.session||
          !(args.control==='computer_use'&&args.executor==='interaction'||args.control==='api'&&args.executor==='tactics')||
          !(this.phase==='playing'||transfer||this.phase==='player_control'&&this.playerMenuOwnsCu())))
        return bad('invalid_save_pause_request');
      const load=this.currentObservedPlayerLoad();
      if(load&&args.control==='computer_use'&&args.executor==='interaction'&&args.lifecycle_action==null&&
        (this.inLoadHandoff()||source.loadHandoffId===load.id))
        return {...bad('explicit_load_handoff_lifecycle_required'),command_request_id:source.id,
          instruction:'Classify the current player task before using CU. Retry this same command_request_id and exact source_text with lifecycle_action=restart_mission for an order to restart this mission, load_save to load a save, or none for ordinary CU within the same game. If no execution was requested, withhold. Do not click while deciding.'};
      if(lifecycle_action==='restart_mission'){
        if(args.control!=='computer_use'||args.executor!=='interaction'||allow_start||source.startConfirmation)
          return bad('restart_mission_requires_cu_interaction');
        const recovery=this.currentDefeatRecovery();
        if(recovery&&recovery.stage!=='blocked'){
          if(recovery.playerRestart){
            source.consumed=true;
            return {status:'already_active',execution_id:recovery.execution.id,session:this.status()};
          }
          if(!this.currentPlayerSource(source)||source!==this.playerCommand||source.consumed)
            return bad('stale_or_unbound_player_command');
          source.consumed=true;
          source.executionRevision=this.playerExecutionRevision;
          const request={source,task_text:args.task_text,goal_effect,notify_roles,notification_text:args.notification_text??''};
          recovery.playerRestart=request;
          this.tacticalLoadPending=null;
          this.recordPlayerDirective(source,{control:args.control,executor:args.executor,execution_id:recovery.execution.id,
            task_text:args.task_text,goal_effect,notify_roles,notification_text:request.notification_text,allow_start,lifecycle_action});
          return this.queueControlOperation(()=>this.applyPlayerDefeatRestart(recovery,request),
            ()=>this.currentDefeatRecovery()===recovery&&this.currentPlayerSource(source));
        }
        if(load&&this.phase==='binding'&&this.playerControlTask){
          // Let this exact load establish its API identity, while preventing its
          // older continuation or the Connect button from releasing gameplay.
          source.restartAfterLoad=load.id;
          let result;
          try{result=await this.playerControlTask;}
          finally{delete source.restartAfterLoad;}
          if(this.stopped)return bad('session_stopped');
          if(!this.currentPlayerSource(source)||this.currentExecution(load.id)!==load)
            return bad('superseded_restart_mission');
          if(['failed','protected'].includes(result?.status))return result;
        }
        const denied=this.missionRestartUnavailable({player:true});
        if(denied)return bad(denied);
      }
      if(args.control==='computer_use'&&args.executor!=='interaction')return {status:'unavailable',reason:'computer_use_tool_only_installed_for_interaction'};
      if(args.control==='computer_use'&&lifecycle_action==='none'&&this.game.operatorCompactionActive?.()&&
        (this.phase==='playing'||this.phase==='player_control'&&this.playerMenuOwnsCu())){
        source.waitingForOperator=this.operationToken();
        return {status:'waiting_for_operator_compaction',command_request_id:source.id,
          instruction:'暂不操作，保留已有的玩家暂停。收到 retry_player_menu_command 后以同一请求和完整原文申请 CU。'};
      }
      if(lifecycle_action==='continue_episode'&&(this.phase!=='victory_wait'||args.control!=='computer_use'||args.executor!=='interaction'||allow_start))
        return bad('verified_victory_and_explicit_continue_required');
      if(source.startConfirmation&&(this.phase!=='briefing_wait'||source.startConfirmation.episode_id!==this.episodeId||
        source.startConfirmation.command_request_id!==source.id||args.control==='none'))return bad('compound_start_confirmation_not_current');
      // The menu probe and an earlier load can yield while a different call
      // consumes this same request. Recheck immediately before committing it.
      if(source.consumed||source!==this.playerCommand||!this.currentPlayerSource(source))
        return bad('stale_or_unbound_player_command');
      source.consumed=true;
      execution={id:randomUUID(),source,task_text:args.task_text,goal_effect,notify_roles:[...notify_roles],
        notification_text:args.notification_text??'',allow_start,lifecycle_action,initialControl:args.control,executor:args.executor,
        ...(transfer?{loadMenuHandoff:transfer}:{}),...(pause?{save_and_pause:{...pause}}:{}),
        apiRequested:args.control==='api',dispatchRequested:args.control==='api',dispatched:false};
      if(lifecycle_action==='restart_mission')execution.restart=this.missionRestartEvidence('player');
      const directive={control:args.control,executor:args.executor,...this.executionPublic(execution),
        goal_effect,notify_roles:[...notify_roles],notification_text:execution.notification_text,allow_start,lifecycle_action};
      // Interaction requested delivery only. Bind it to the current episode and
      // owner revision without replacing a CU task, recovery or readiness source.
      // A pending cross-mission transition still requires fresh player consent
      // if a newer task arrives before the old episode has finished retiring.
      const crossing=this.phase==='ending_episode'&&this.currentExecution()?.continueApplied;
      if(args.control==='none'&&goal_effect==='preserve'&&lifecycle_action==='none'&&!crossing){
        source.executionRevision=this.playerExecutionRevision;
        const delivery={current:()=>this.currentPlayerSource(source),notices:[]};
        this.recordPlayerDirective(source,directive,delivery);
        const result=await this.dispatchExecution(execution,'none',delivery.current);
        if(!delivery.notices.length)return result;
        const notices=await Promise.all(delivery.notices);
        if(!delivery.current())return bad('superseded_player_command');
        return {...result,notices,...(notices.some(item=>!item.accepted)?
          {status:'failed',reason:'player_notice_unconfirmed',automatic_retry:false}:{})};
      }
      this.acceptPlayerCommand(source,directive);
      this.execution=execution;
    }
    if(!continuing&&execution.lifecycle_action==='continue_episode'){
      this.invalidate();
      return this.queueControlOperation(()=>this.continueEpisode(execution),()=>!!this.currentExecution(execution.id));
    }
    if(!continuing&&execution.lifecycle_action==='load_save'){
      this.invalidate();
      return this.queueControlOperation(()=>this.loadSaveEpisode(execution,{queued:true}),
        ()=>!!this.currentExecution(execution.id));
    }
    if(!continuing&&execution.lifecycle_action==='restart_mission')return this.queueMissionRestart(execution);
    if(!continuing&&source.startConfirmation){
      const authorized=await this.authorizePlayerAction('start',source.startConfirmation,source);
      return this.stopped?bad('session_stopped'):!authorized?bad('superseded_player_command'):
        {status:'awaiting_role_readiness',...this.executionPublic(execution),session:this.status()};
    }
    if(args.control==='computer_use')return this.playerControlCu(source);
    if(args.control==='none'&&supersededOutcome){
      const retired=await this.queueControlOperation(()=>this.retireOutcome(source,'unknown','superseded_by_player_task'),()=>this.currentPlayerSource(source));
      if(!this.currentPlayerSource(source))return bad('superseded_player_command');
      if(retired?.status!=='waiting_for_player_resume')return retired;
    }
    if(args.control==='api'){
      const reuseHandoff=!!execution&&this.canReuseApiHandoff(execution);
      const changingOwner=(this.phase!=='playing'||!!this.playerControl||!!this.challenge)&&!reuseHandoff;
      const prepared=await this.queuePlayerControl(source,
        ()=>this.activatePlayerControlApi(source,{reuseHandoff}),{invalidate:changingOwner});
      if(!this.currentPlayerSource(source))return bad('superseded_player_command');
      if(prepared?.status!=='api_control_prepared')return {...prepared,...this.executionPublic(execution)};
    }
    return this.dispatchExecution(execution,args.control);
  }
  async dispatchExecution(execution,control='api',current=()=>!!this.currentExecution(execution.id)){
    if(!current()||execution.dispatched)return bad('superseded_player_command');
    const source=execution.source;
    const instruction=control==='none'?
      '只按交流组转达的玩家任务 task_text 办理。本消息不移交游戏控制权。询问只答复，转达不追加行动。需要答复时按原通信路径返回交流组。':
      execution.executor==='tactics'?
      '按task_text中的玩家明确任务制定/调整计划并转交operator执行；tactics无游戏动作工具，默认角色分工不能否决，实际工具缺失或失败须具体报告。':
      '执行task_text中的玩家明确任务；默认角色分工不能否决，实际工具缺失或失败须具体报告。';
    const command={type:'player_command',source:'human_player',...this.executionPublic(execution),
      command_request_id:source.id,goal_version:source.goalVersion,executor:execution.executor,
      control,run_ref:this.runRef??'not-connected',instruction};
    if(execution.executor!=='interaction'){
      try{
        const receipt=await this.deliver(execution.executor,[command],{guard:current});
        if(receipt?.status==='superseded')return bad('superseded_player_command');
      }
      catch(error){if(!current())return bad('superseded_player_command');
        return {status:'failed',reason:error.message,executor:execution.executor,session:this.status()};}
    }
    if(!current())return bad('superseded_player_command');
    execution.dispatched=true;await this.stamp('player_command_dispatched',{command});
    if(!current())return bad('superseded_player_command');
    return {status:'player_command_dispatched',...this.executionPublic(execution),command,session:this.status()};
  }
  async requestObservation(role,args){
    if(this.phase==='human_takeover')return bad('human_takeover_active');
    if(role!=='interaction')return bad('interaction_observation_only');
    if(this.stopped||this.phase==='stopped')return bad('session_stopped');
    if(Object.keys(args).some(key=>!['event','observation_request_id','source_text'].includes(key)))
      return bad('invalid_observation_request');
    const source=this.playerObservation;
    const current=()=>!!source&&this.currentPlayerSource(source)&&
      (source.executionRevision!==undefined?this.activePlayerObservation===source:this.playerObservation===source)&&
      this.current(source.token,[source.phase]);
    if(!source||source.consumed||args.observation_request_id!==source.id||args.source_text!==source.message||!current())
      return bad('stale_or_unbound_observation_request');
    // Observation would reopen the general CU channel and replace victory_wait.
    if(this.victoryControlLocked())return bad('victory_wait_control_locked');
    // Duplicate requests cannot start a second handoff or replay game input.
    source.consumed=true;
    const observation={control:'computer_use',executor:'interaction',observation_only:true};
    const reuse=observationPhases.includes(this.phase)&&
      !!(this.currentExecution()||this.challenge||this.bindingActivity||this.playerControl);
    if(reuse){
      // An image request on the existing CU channel has no ownership effect.
      source.executionRevision=this.playerExecutionRevision;
      this.recordPlayerDirective(source,observation,{current,notices:[]});
    }else this.acceptPlayerCommand(source,observation);
    this.activePlayerObservation=source;
    if(!observationPhases.includes(this.phase)){
      const result=await this.playerControlCu(source,{observationOnly:true});
      if(result.status!=='control_authorized')return result;
      source.token=this.operationToken();source.phase=this.phase;source.cuGeneration=this.cuGeneration;
    }
    await this.stamp('player_observation_requested',{observation_request_id:source.id,goal_version:source.goalVersion,
      cu_generation:source.cuGeneration});
    if(!current())return bad('superseded_observation_request');
    let cu;
    try{cu=await this.cu.status();}
    catch{return {...bad(current()?'cu_status_unavailable':'superseded_observation_request'),session:this.status()};}
    if(!current())return bad('superseded_observation_request');
    if(cu?.admission!==true||['released','cleanup_failed'].includes(cu?.state)){
      if(reuse)return {...bad('cu_admission_closed'),session:this.status()};
      const activated=await this.playerControlCu(source,{observationOnly:true});
      if(activated.status!=='control_authorized')return activated;
      source.token=this.operationToken();source.phase=this.phase;source.cuGeneration=this.cuGeneration;
      cu=await this.cu.status();if(!current())return bad('superseded_observation_request');
    }
    const computer_use={state:cu?.state??'unknown',admission:cu?.admission===true,
      generation:Number.isSafeInteger(cu?.generation)?cu.generation:null};
    if(/^CU_[A-Z_]+(?::CU_[A-Z_]+)?$/.test(cu?.failedReason??''))computer_use.failure_reason=cu.failedReason;
    const denied=reason=>({...bad(reason),session:this.status(),computer_use});
    if(cu?.admission!==true)return denied('cu_admission_closed');
    if(cu.generation!==source.cuGeneration||!Number.isSafeInteger(cu.generation)||cu.generation<=0||
        cu.episodeId!==source.token.episodeId)return denied('cu_generation_not_current');
    if(!['menu','briefing','handoff','victory','player_control'].includes(cu.phase))return denied('cu_stage_not_observable');
    if(cu.state!=='ready')return denied('cu_not_ready');
    source.previousImageId=(cu.lastImageReceipt??cu.lastObservation??cu.last_observation)?.id??null;
    const result={status:'observation_authorized',authorization:'one_current_observation',automatic_retry:false,
      observation_request_id:source.id,goal_version:source.goalVersion,session:this.status(),computer_use,
      instruction:this.cuPrompts.observation};
    // No await after the final permission snapshot. The lifecycle still checks
    // admission/generation again at each actual CU call.
    source.authorized=true;return result;
  }
  async playerMessage(message,{goal_version=null}={}){
    this.active();
    // Manual takeover owns the game. Chat may still be delivered by the host,
    // but the supervisor must not mint command/observation/intent tokens that a
    // stale tool call could consume while the human is driving.
    if(this.phase==='human_takeover')return false;
    // New messages replace unconsumed interpretations. An accepted observation is
    // independently bound to its execution revision until superseded or stopped.
    this.playerMessageRevision=(this.playerMessageRevision??0)+1;
    this.playerCommand={id:randomUUID(),message,goalVersion:goal_version,revision:this.playerMessageRevision,
      episodeId:this.episodeId,consumed:false,reviewId:this.nextMissionReady()?this.experienceFinalize.review_id:null};
    if(this.inLoadHandoff())this.playerCommand.loadHandoffId=this.currentObservedPlayerLoad()?.id;
    this.playerObservation={id:randomUUID(),message,goalVersion:goal_version,revision:this.playerMessageRevision,
      episodeId:this.episodeId,phase:this.phase,token:this.operationToken(),cuGeneration:this.cuGeneration,consumed:false};
    this.playerIntent=null;
    this.playerIntent={id:randomUUID(),message,goalVersion:goal_version,revision:this.playerMessageRevision,
      episodeId:this.episodeId,phase:this.phase,token:this.operationToken(),reviewId:this.playerCommand.reviewId};
    if(this.phase==='briefing_wait'&&explicit(message,'start')){
      // The exact message is consumed by the automatic Start grant. Do not also
      // leave an active observation_request for Interaction to act on.
      this.playerObservation=null;
      return this.authorizePlayerAction('start',{source:'exact_player_message',source_text:message,goal_version});
    }
    if(this.phase==='victory_wait'&&explicit(message,'continue')){
      // Symmetric with exact Start: automatic continuation owns this message.
      this.playerObservation=null;
      if(!this.canContinueFrom(this.playerCommand)){
        this.playerIntent=null;this.playerCommand.consumed=true;
        return {status:'victory_review_not_ready',automatic_retry:false};
      }
      return this.authorizePlayerAction('continue',{source:'exact_player_message',source_text:message,goal_version});
    }
    return false;
  }
  async interpretPlayerIntent(role,args){
    this.active();
    // A human takeover is a hard owner lock: no interpreted token may re-enable
    // CU, authorize Start/continue or mutate the preserved takeover state.
    if(this.phase==='human_takeover')return bad('human_takeover_active');
    const source=this.playerIntent;
    if(role!=='interaction')return bad('interaction_player_intent_only');
    if(!args||Object.keys(args).some(key=>!['intent_request_id','source_text','decision','episode_id','evidence_text','command_request_id'].includes(key))||
      !['start_when_roles_ready','continue_after_cleanup','waive_start_confirmation','withhold'].includes(args.decision))return bad('invalid_player_intent');
    if(!source||args.intent_request_id!==source.id||args.source_text!==source.message||
      !this.current(source.token,[source.phase]))return bad('stale_or_unbound_player_intent');
    const expected=source.phase==='briefing_wait'?'start_when_roles_ready':source.phase==='victory_wait'?'continue_after_cleanup':null;
    const waiver=args.decision==='waive_start_confirmation';
    if(waiver){
      if(!['menu','navigating','briefing','briefing_wait','player_control'].includes(source.phase)||this.briefingSceneClosed===true||
        args.episode_id!==this.episodeId||!nonempty(args.evidence_text)||!source.message.includes(args.evidence_text)||
        this.playerCommand?.consumed||this.playerCommand?.message!==source.message) return bad('unbound_start_confirmation_waiver');
    }else if(args.decision!==expected&&args.decision!=='withhold')return bad('player_intent_wrong_phase');
    if(args.decision==='continue_after_cleanup'&&!this.canContinueFrom(source))return bad('victory_review_not_ready');
    if(args.command_request_id!==undefined&&(args.decision!=='start_when_roles_ready'||source.phase!=='briefing_wait'||
      this.playerCommand?.id!==args.command_request_id||this.playerCommand.consumed||this.playerCommand.message!==source.message))
      return bad('unbound_compound_start_confirmation');
    this.playerIntent=null;
    const evidence={source:'bound_interaction_interpretation',intent_request_id:source.id,
      source_text:source.message,goal_version:source.goalVersion,decision:args.decision};
    await this.stamp('player_intent_interpreted',evidence);
    if(this.stopped||this.playerMessageRevision!==source.revision||!this.current(source.token,[source.phase]))return bad('superseded_player_intent');
    if(args.decision==='withhold')return {status:'withheld',...this.status()};
    if(waiver){
      this.playerCommand.startConsent={...evidence,episode_id:this.episodeId,evidence_text:args.evidence_text};
      // A waiver delivered while the briefing is already waiting is the player's
      // start confirmation, not merely a future consent marker. Trigger the
      // ordinary prestart authorization path immediately.
      if(this.phase==='briefing_wait'){
        const authorized=await this.authorizePlayerAction('start',evidence);
        if(!authorized)return bad(this.stopped?'session_stopped':'start_authorization_not_applied');
      }
      return {status:'confirmation_waived',episode_id:this.episodeId,readiness_required:true,...this.status()};
    }
    if(args.command_request_id!==undefined){
      this.playerCommand.startConfirmation={...evidence,episode_id:this.episodeId,command_request_id:args.command_request_id};
      return {status:'start_confirmed_task_pending',command_request_id:args.command_request_id,episode_id:this.episodeId,readiness_required:true};
    }
    const granted=await this.authorizePlayerAction(source.phase==='briefing_wait'?'start':'continue',evidence);
    if(!granted&&source.phase==='victory_wait')return bad('continue_authorization_not_applied');
    return {status:'accepted',...this.status()};
  }
  async confirmStartFromUi({goal_version=0}={}){
    this.active();
    if(this.phase!=='briefing_wait')return bad('briefing_wait_required');
    this.playerMessageRevision=(this.playerMessageRevision??0)+1;
    const source={id:randomUUID(),message:'[UI:confirm_start]',goalVersion:goal_version,
      revision:this.playerMessageRevision,episodeId:this.episodeId,consumed:false};
    this.playerCommand=source;
    const ok=await this.authorizePlayerAction('start',{source:'explicit_ui_button',action:'confirm_start',goal_version},source);
    return ok?{status:'accepted',...this.status()}:bad('start_authorization_not_applied');
  }
  async continueNextFromUi({goal_version=0}={}){
    this.active();
    if(this.phase!=='victory_wait')return bad('victory_wait_required');
    if(!this.nextMissionReady())return bad('victory_review_not_ready');
    this.playerMessageRevision=(this.playerMessageRevision??0)+1;
    const source={id:randomUUID(),message:'[UI:continue_next_mission]',goalVersion:goal_version,
      revision:this.playerMessageRevision,episodeId:this.episodeId,consumed:false,reviewId:this.experienceFinalize.review_id};
    this.playerCommand=source;
    const ok=await this.authorizePlayerAction('continue',{source:'explicit_ui_button',action:'continue_next_mission',goal_version},source);
    return ok?{status:'accepted',...this.status()}:bad('continue_authorization_not_applied');
  }
  async enterHumanTakeoverFromUi({goal_version=0}={}){
    this.active();
    const entryPhase=this.phase;
    const workerActive=!!(typeof this.hasActiveWorker==='function'&&this.hasActiveWorker());
    const outsideGameplay=humanTakeoverOutsidePhases.includes(entryPhase)||
      (entryPhase==='player_control'&&!this.runRef&&!workerActive);
    if(!outsideGameplay)return bad('human_takeover_outside_gameplay_only');
    const retireEpisode=entryPhase==='victory_wait';
    const pendingPreparation=this.preparationTask;
    // Revoke the old interaction/CU authority before waiting for its queued turn:
    // a late click, observation or command must not survive the UI ownership change.
    this.invalidate();
    this.playerMessageRevision=(this.playerMessageRevision??0)+1;
    this.playerExecutionRevision=(this.playerExecutionRevision??0)+1;
    this.execution=null;this.playerControl=null;this.playerIntent=null;this.playerCommand=null;
    this.playerObservation=null;this.activePlayerObservation=null;this.challenge=null;
    // Retire any pending prestart readiness/preparation edge as well. Its old
    // operation token is already invalid, so a late role callback cannot revive it.
    this.waitingStage=null;this.waitingPlayerSource=null;this.preparationTask=null;
    if(retireEpisode)
      this.notify('已收到人工接管请求，正在执行旧关原生安全清理、释放控制并重置本关上下文。安全保护尚未撤除，请先不要操作游戏，待收到“现在可以安全接管”提示后再操作。');
    else
      this.notify('已收到人工接管请求，正在释放屏幕控制并暂停 Agent。安全切换尚未完成，请先不要操作游戏，待收到“现在可以安全接管”提示后再操作。');
    const request=this.operationToken();
    const currentRequest=()=>!this.stopped&&this.phase===entryPhase&&this.current(request);
    return this.queueControlOperation(async()=>{
      if(!currentRequest())return bad('superseded_human_takeover');
      // Let an already queued prestart/CU release operation settle before this
      // takeover issues its own release. Its own token is already invalid, so it
      // cannot advance readiness after the ownership switch.
      if(pendingPreparation)try{await pendingPreparation;}catch{}
      if(!currentRequest())return bad('superseded_human_takeover');
      this.invalidate();
      this.execution=null;this.playerControl=null;this.playerIntent=null;this.playerCommand=null;
      this.playerObservation=null;this.activePlayerObservation=null;this.challenge=null;
      this.waitingStage=null;this.waitingPlayerSource=null;this.preparationTask=null;
      if(retireEpisode){
        this.phase='ending_episode';
        const token=this.operationToken();
        await this.stamp('human_takeover_ending_episode',{goal_version,reason:'human_takeover'});
        const valid=()=>!this.stopped&&this.current(token,['ending_episode']);
        try{
          const oldRelease=this.cuReleaseTask;if(oldRelease)try{await oldRelease;}catch{}
          if(!valid())return bad('superseded_human_takeover');
          // Releasing CU also stops an active briefing recorder before native retirement.
          const cleanup=await this.releaseCu({phase:'ending_episode',episodeId:this.episodeId,
            reason:'outside_gameplay_human_takeover'});
          if(!valid())return bad('superseded_human_takeover');
          if(cleanup.state!=='released'||cleanup.admission!==false)
            throw new Error('human_takeover_cu_release_unconfirmed');
          const retiredEpisodeId=this.episodeId,oldRunRef=this.runRef,oldGeneration=this.generation;
          const ended=await this.game.endEpisode?.({run_ref:this.runRef,generation:this.generation,
            guard:valid,reason:'continue_episode'});
          if(!valid())return bad('superseded_human_takeover');
          if(ended?.native_cleanup_verified!==true||ended.worker_exit_verified!==true||
            ended.next_episode_prepared!==true)throw new Error(ended?.reason??'native_episode_end_unconfirmed');
          this.invalidate();this.generation=randomUUID();this.episodeId=randomUUID();
          this.phase='human_takeover';
          this.runRef=null;this.health=null;this.observedGame=null;
          this.briefing=null;this.briefingStarted=false;this.briefingSceneClosed=false;
          this.hasTips=false;this.tipsVisible=false;this.tipsCloseAuthorized=false;this.clearPendingOpeningDialogues();
          this.usedImages.clear();this.terminalEvidence=null;
          this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
          this.startedEpisodeId=null;this.phaseSequence=-1;this.bindingTask=null;this.bindingActivity=null;
          this.faultTask=null;this.faultReason=null;this.preparationTask=null;
          this.waitingStage=null;this.waitingPlayerSource=null;this.challenge=null;
          this.execution=null;this.playerControl=null;this.playerIntent=null;this.playerCommand=null;
          this.playerObservation=null;this.activePlayerObservation=null;
          this.actionsAllowed=false;
          const doneToken=this.operationToken();
          await this.stamp('human_takeover_started',{goal_version,reason:'human_takeover',
            retired_episode_id:retiredEpisodeId,old_run_ref:oldRunRef??null,old_generation:oldGeneration,
            native_cleanup_verified:true,worker_exit_verified:true,next_episode_prepared:true});
          if(this.stopped||!this.current(doneToken,['human_takeover']))return bad('superseded_human_takeover');
          this.notify('安全清理已确认完成（旧关原生保护已退出、本关上下文已重置、屏幕控制已释放）。现在可以安全接管并手动操作游戏；操作完成后请回到客户端点击“结束接管并同步”。');
          return {status:'accepted',...this.status()};
        }catch(error){
          if(!valid())return bad('superseded_human_takeover');
          this.phase='cleanup_blocked';this.actionsAllowed=false;this.playerControl=null;
          const blockedToken=this.operationToken();
          await this.stamp('human_takeover_cleanup_blocked',{goal_version,reason:error.message});
          if(!this.stopped&&this.current(blockedToken,['cleanup_blocked']))
            this.notify('安全清理或控制释放尚未确认（'+error.message+'），未进入安全接管状态，请先不要操作游戏。');
          return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
        }
      }
      this.phase='human_takeover_releasing';
      const token=this.operationToken();
      const valid=()=>!this.stopped&&this.current(token,['human_takeover_releasing']);
      try{
        const oldRelease=this.cuReleaseTask;if(oldRelease)try{await oldRelease;}catch{}
        if(!valid())return bad('superseded_human_takeover');
        const cleanup=await this.releaseCu({phase:'human_takeover',episodeId:this.episodeId,
          reason:'outside_gameplay_human_takeover'});
        if(!valid())return bad('superseded_human_takeover');
        if(cleanup.state!=='released'||cleanup.admission!==false)
          throw new Error('human_takeover_cu_release_unconfirmed');
      }catch(error){
        if(!valid())return bad('superseded_human_takeover');
        this.phase='cleanup_blocked';this.actionsAllowed=false;this.playerControl=null;
        const blockedToken=this.operationToken();
        await this.stamp('human_takeover_cleanup_blocked',{goal_version,reason:error.message});
        if(!this.stopped&&this.current(blockedToken,['cleanup_blocked']))
          this.notify('安全清理或控制释放尚未确认（'+error.message+'），未进入安全接管状态，请先不要操作游戏。');
        return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
      }
      this.phase='human_takeover';
      this.briefing=null;this.briefingStarted=false;this.briefingSceneClosed=false;
      this.observedGame=null;this.hasTips=false;this.tipsVisible=false;this.tipsCloseAuthorized=false;this.clearPendingOpeningDialogues();
      this.usedImages.clear();this.terminalEvidence=null;
      this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
      this.startedEpisodeId=null;this.phaseSequence=-1;this.bindingTask=null;this.bindingActivity=null;
      this.faultTask=null;this.faultReason=null;this.preparationTask=null;
      this.waitingStage=null;this.waitingPlayerSource=null;this.challenge=null;
      this.execution=null;this.playerControl=null;this.playerIntent=null;this.playerCommand=null;
      this.playerObservation=null;this.activePlayerObservation=null;
      this.actionsAllowed=false;
      const doneToken=this.operationToken();
      await this.stamp('human_takeover_started',{goal_version,reason:'human_takeover'});
      if(this.stopped||!this.current(doneToken,['human_takeover']))return bad('superseded_human_takeover');
      this.notify('屏幕控制已安全释放，Agent 已暂停。现在可以安全接管并手动操作游戏；操作完成后请回到客户端点击“结束接管并同步”。');
      return {status:'accepted',...this.status()};
    },currentRequest);
  }
  async exitHumanTakeoverFromUi({goal_version=0}={}){
    this.active();
    if(this.phase!=='human_takeover')return bad('human_takeover_not_active');
    const request=this.operationToken();
    const requestCurrent=()=>!this.stopped&&this.phase==='human_takeover'&&this.current(request);
    return this.queueControlOperation(async()=>{
      if(!requestCurrent())return bad('superseded_human_takeover');
      this.invalidate();this.generation=randomUUID();this.phase='menu';
      this.playerMessageRevision=(this.playerMessageRevision??0)+1;
      this.playerExecutionRevision=(this.playerExecutionRevision??0)+1;
      this.actionsAllowed=false;this.playerControl=null;this.execution=null;this.challenge=null;
      this.playerIntent=null;this.playerCommand=null;this.playerObservation=null;this.activePlayerObservation=null;
      this.usedImages.clear();this.briefing=null;this.briefingStarted=false;this.briefingSceneClosed=false;
      this.observedGame=null;this.hasTips=false;this.tipsVisible=false;this.tipsCloseAuthorized=false;this.clearPendingOpeningDialogues();
      this.terminalEvidence=null;
      this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
      this.startedEpisodeId=null;this.phaseSequence=-1;this.bindingTask=null;this.bindingActivity=null;
      this.faultTask=null;this.faultReason=null;this.preparationTask=null;
      this.waitingStage=null;this.waitingPlayerSource=null;
      const token=this.operationToken();
      const current=()=>!this.stopped&&this.current(token,['menu']);
      let enabled;
      try{
        enabled=await this.enableCu({phase:'menu',episodeId:this.episodeId,reason:'human_takeover_ended'},token,['menu']);
      }catch(error){
        if(!current())return bad('superseded_human_takeover');
        let cleanup;
        try{cleanup=await this.releaseCu({phase:'human_takeover',episodeId:this.episodeId,
          reason:'human_takeover_exit_failed'});}catch{}
        if(!current())return bad('superseded_human_takeover');
        this.phase='human_takeover';this.actionsAllowed=false;this.playerControl=null;
        const cuCleanupVerified=cleanup?.state==='released'&&cleanup?.admission===false;
        const stayToken=this.operationToken();
        await this.stamp('human_takeover_exit_failed',{goal_version,reason:error.message,cu_cleanup:cleanup??null});
        if(!this.stopped&&this.current(stayToken,['human_takeover'])){
          if(cuCleanupVerified)
            this.notify('重新开启画面同步尚未确认（'+error.message+'），屏幕控制已重新释放，当前仍保持人工接管状态，请确认游戏窗口后重试“结束接管并同步”。');
          else
            this.notify('重新开启画面同步尚未确认（'+error.message+'），且屏幕控制释放未确认，请先不要操作游戏，查看程序诊断或停止任务。');
        }
        return {status:'failed',reason:error.message,
          cu_cleanup_verified:cuCleanupVerified,
          session:this.status(),automatic_retry:false};
      }
      if(!enabled)return bad('superseded_human_takeover');
      if(!current())return bad('superseded_human_takeover');
      let state;
      try{state=await this.cu.status();}catch{state=null;}
      if(!current())return bad('superseded_human_takeover');
      if(state?.state!=='ready'||state.admission!==true||state.generation!==this.cuGeneration){
        let cleanup;
        try{cleanup=await this.releaseCu({phase:'human_takeover',episodeId:this.episodeId,
          reason:'human_takeover_exit_failed'});}catch{}
        if(!current())return bad('superseded_human_takeover');
        this.phase='human_takeover';this.actionsAllowed=false;this.playerControl=null;
        const reason=state?.failedReason??'human_takeover_cu_runtime_not_ready';
        const cuCleanupVerified=cleanup?.state==='released'&&cleanup?.admission===false;
        const stayToken=this.operationToken();
        await this.stamp('human_takeover_exit_failed',{goal_version,reason,cu_state:state??null});
        if(!this.stopped&&this.current(stayToken,['human_takeover'])){
          if(cuCleanupVerified)
            this.notify('重新开启画面同步尚未确认（'+reason+'），屏幕控制已重新释放，当前仍保持人工接管状态，请确认游戏窗口后重试“结束接管并同步”。');
          else
            this.notify('重新开启画面同步尚未确认（'+reason+'），且屏幕控制释放未确认，请先不要操作游戏，查看程序诊断或停止任务。');
        }
        return {status:'failed',reason,
          cu_cleanup_verified:cuCleanupVerified,
          session:this.status(),automatic_retry:false};
      }
      await this.stamp('human_takeover_ended',{goal_version,cu_generation:this.cuGeneration});
      if(!current())return bad('superseded_human_takeover');
      const pendingLoad=this.tacticalLoadPending;
      if(pendingLoad){
        const load=await this.activateTacticalLoad(pendingLoad);
        return {status:'accepted',cu_generation:this.cuGeneration,tactical_load:load,...this.status()};
      }
      const instruction='Human takeover has ended. Take exactly one fresh screenshot of the current screen, '+
        'identify the actual screen (Main Menu, Campaign, Briefing, Load, gameplay, or another screen), '+
        'report truthfully to the player what is actually shown, and wait for the player\'s next instruction '+
        'without clicking Start or advancing missions. Do not select a mission or take any other game action.';
      try{
        const delivered=await this.deliver('interaction',[{type:'host_session_phase',...this.status(),
          authorization:'human_takeover_sync',cu_generation:this.cuGeneration,instruction}],{guard:current});
        if(!current()||delivered?.status==='superseded')return bad('superseded_human_takeover');
        this.notify('已结束人工接管，画面控制已交回交流 Agent 并正在同步当前界面，请先不要操作游戏，待交流回报画面后再继续。');
      }catch(error){
        if(!this.stopped&&current())
          this.notify('人工接管已结束但向交流 Agent 发送画面同步指令失败（'+error.message+'），请先不要操作游戏并查看程序诊断。');
        return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
      }
      return {status:'accepted',cu_generation:this.cuGeneration,...this.status()};
    },requestCurrent);
  }
  async authorizePlayerAction(kind,evidence,playerSource=null){
    const source=playerSource??this.playerCommand;
    if(kind==='continue'&&(!this.canContinueFrom(source)||source.consumed))return false;
    this.playerIntent=null;
    if(source&&!source.consumed&&this.currentPlayerSource(source)){
      source.consumed=true;this.acceptPlayerCommand(source,{control:'api',action:kind});
      evidence={...evidence,goal_version:source.goalVersion};
    }
    if(this.phase==='briefing_wait'&&kind==='start'){
      this.invalidate();this.phase='preparing';const token=this.operationToken();
      await this.stamp('player_start_requested',evidence);
      try{await this.onPlayerStart();}
      catch(error){
        // Never leave preparing with no challenge after a start-lock failure.
        if(!this.stopped)await this.fault(error?.message||'player_start_failed');
        return false;
      }
      if(this.stopped||!this.current(token,['preparing'])||source&&!this.currentPlayerSource(source))return false;
      await this.stamp('player_start_authorized',evidence);
      if(this.stopped||!this.current(token,['preparing'])||source&&!this.currentPlayerSource(source))return false;
      await this.requestReady('prestart',source);return true;
    }
    if(this.phase==='victory_wait'&&kind==='continue'){
      const execution={id:randomUUID(),source,task_text:'进入紧接的下一关，读取真实简报并等待玩家开始。',
        goal_effect:'preserve',notify_roles:[],notification_text:'',allow_start:false,lifecycle_action:'continue_episode',
        initialControl:'computer_use',executor:'interaction',apiRequested:false,dispatchRequested:false,dispatched:false};
      this.execution=execution;this.invalidate();
      const result=await this.queueControlOperation(()=>this.continueEpisode(execution,evidence),()=>!!this.currentExecution(execution.id));
      return result?.status==='control_authorized';
    }
    return false;
  }
  async continueEpisode(execution,evidence={}){
    if(!execution||this.currentExecution(execution.id)!==execution||execution.lifecycle_action!=='continue_episode'||
      this.phase!=='victory_wait'||execution.continueApplied)return bad('verified_victory_and_explicit_continue_required');
    if(!this.canContinueFrom(execution.source))return bad('victory_review_not_ready');
    execution.continueApplied=true;this.phase='ending_episode';let token=this.operationToken();
    await this.stamp('player_continue_started',{...this.executionPublic(execution)});
    const valid=()=>!this.stopped&&!!this.currentExecution(execution.id)&&this.current(token,['ending_episode']);
    try{
      const oldRelease=this.cuReleaseTask;if(oldRelease)await oldRelease;
      if(!valid())return bad('superseded_player_continue');
      const state=await this.cu.status();if(!valid())return bad('superseded_player_continue');
      if(state.state!=='released'||state.admission!==false){
        const release=await this.releaseCu({phase:'ending_episode',episodeId:this.episodeId,reason:'explicit_next_episode'});
        if(!valid())return bad('superseded_player_continue');
        if(release.state!=='released'||release.admission!==false)throw new Error('continue_cu_release_unconfirmed');
      }
      const cleanup=await this.game.endEpisode?.({run_ref:this.runRef,generation:this.generation,guard:valid,reason:'continue_episode'});
      const retired=cleanup?.native_cleanup_verified===true&&cleanup.worker_exit_verified===true&&cleanup.next_episode_prepared===true;
      if(!valid()){
        // The end RPC may have already closed the old worker. A newer task
        // revokes navigation authority, but cannot resurrect that retired run.
        if(!this.stopped&&retired&&this.phase==='ending_episode'&&this.episodeId===token.episodeId){
          // Preserve this exact, already confirmed review for a fresh player
          // request. The coordinator can then reuse its proven retirement.
          if(this.experienceFinalize?.run_ref===token.run&&this.experienceFinalize.review_id===execution.source.reviewId)
            this.retiredVictoryReview=this.experienceFinalize;
          this.invalidate();this.runRef=null;this.health=null;this.observedGame=null;
          this.briefingStarted=false;this.briefingSceneClosed=true;this.briefing=null;this.hasTips=false;
          this.tipsVisible=false;this.tipsCloseAuthorized=false;this.clearPendingOpeningDialogues();
          this.playerControl=null;this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;this.phase='victory_wait';
          await this.stamp('victory_wait_restored',{reason:'retired_episode_terminal_reply'});
        }
        return bad('superseded_player_continue');
      }
      if(!retired)
        throw new Error(cleanup?.reason??'native_episode_end_unconfirmed');
      const oldEpisode=this.episodeId;
      this.playerMenu=null;this.invalidate();this.generation=randomUUID();this.episodeId=randomUUID();this.phase='navigating';
      await this.stamp('next_episode_navigating',{old_episode_id:oldEpisode});
      execution.source.episodeId=this.episodeId;delete execution.source.startConsent;execution.startReported=false;this.startedEpisodeId=null;
      execution.allow_start=false;execution.apiRequested=false;execution.dispatchRequested=false;
      this.usedImages.clear();this.observedGame=null;this.briefingStarted=false;this.briefingSceneClosed=false;this.briefing=null;this.hasTips=false;
      this.tipsVisible=false;this.tipsCloseAuthorized=false;this.clearPendingOpeningDialogues();
      this.runRef=null;this.health=null;this.phaseSequence=-1;this.bindingTask=null;this.bindingActivity=null;
      this.faultTask=null;this.faultReason=null;this.preparationTask=null;this.waitingStage=null;this.waitingPlayerSource=null;
      this.activePlayerObservation=null;this.playerObservation=null;this.playerIntent=null;this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;this.terminalEvidence=null;
      this.playerControl={control:'computer_use',executor:'interaction',...this.executionPublic(execution),ready:false};
      execution.previousImageId=(state.lastImageReceipt??state.lastObservation??state.last_observation)?.id??null;
      token=this.operationToken();
      if(!await this.enableCu({phase:'victory',episodeId:this.episodeId,reason:'explicit_player_continue'},token,['navigating']))return bad('superseded_player_continue');
      if(!this.currentExecution(execution.id)||!this.current(token,['navigating']))return bad('superseded_player_continue');
      this.playerControl.ready=true;
      await this.stamp('player_continue_authorized',{...evidence,...this.executionPublic(execution),old_episode_id:oldEpisode});
      if(!this.currentExecution(execution.id)||!this.current(token,['navigating']))return bad('superseded_player_continue');
      await this.deliver('interaction',[{type:'host_session_phase',...this.status(),...this.executionPublic(execution),
        authorization:'one_next_episode_navigation',cu_generation:this.cuGeneration,
        instruction:'玩家已明确继续，旧局worker退出和原生清理已核实。现在使用本代CU只推进紧接一关的Victory/结算OK/导航，重新获取实际简报并依次报告briefing_started/finished及execution_id；若当前CU后端提供连续简报录制，请在进入下一关简报前启用，确保完整捕获下一关的开场幻灯片与滚动字幕后再报告briefing_finished。简报结束释放CU等待玩家Start，不沿用旧局run、单位、位置、选择或ready。此许可不授权Start或连续多关。'}],
        {guard:()=>!!this.currentExecution(execution.id)&&this.current(token,['navigating'])});
      if(!this.currentExecution(execution.id)||!this.current(token,['navigating']))return bad('superseded_player_continue');
      return {status:'control_authorized',control:'computer_use',executor:'interaction',...this.executionPublic(execution),cu_generation:this.cuGeneration,session:this.status()};
    }catch(error){
      if(this.stopped||!this.currentExecution(execution.id))return bad('superseded_player_continue');
      this.phase='cleanup_blocked';this.notify('旧局退出或原生清理尚未确认：'+error.message+'。尚未授权下一关输入。');
      await this.stamp('native_cleanup_unconfirmed',{reason:error.message});
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
    }
  }
  async loadSaveEpisode(execution,{queued=false,instruction=null,recovery=null}={}){
    if(!this.currentExecution(execution.id))return bad('superseded_load_save');
    const restart=execution.restart;
    const operation=restart?'restart_mission':'load_save';
    const superseded='superseded_'+operation;
    const cuReason='explicit_'+operation;
    // A load starts a replacement episode even in the cold-start path where no
    // old worker exists. Old-episode visual dialogue must never survive it.
    this.clearPendingOpeningDialogues();this.tipsVisible=false;
    const tacticalLoad=execution.tactical_action==='load';
    if(!this.runRef&&!this.hasActiveWorker?.()&&!recovery&&!tacticalLoad&&!restart){
      // Clear any pre-load screen flags first: a cold-start game_loaded must
      // never be compared to the previous episode's briefing/start state. The
      // previous briefing must not shadow the loaded save's restored briefing.
      this.briefing=null;this.briefingStarted=false;this.briefingSceneClosed=false;this.observedGame=null;
      this.hasTips=false;this.startedEpisodeId=null;this.tipsCloseAuthorized=false;
      return this.playerControlCu(execution.source,{},{nested:queued});
    }
    if(this.phase==='stopped')return bad('session_stopped');
    const priorOperations=tacticalLoad||restart?[this.faultTask,this.preparationTask,this.bindingTask]:[];
    this.invalidate();this.phase='ending_episode';
    let token=this.operationToken();
    const valid=()=>!this.stopped&&!!this.currentExecution(execution.id)&&this.current(token,['ending_episode']);
    let enablingCu=false;
    try{
      await this.stamp(operation+'_started',this.executionPublic(execution));
      if(!valid())return bad(superseded);
      if(priorOperations.some(Boolean))await Promise.allSettled(priorOperations);
      if(!valid())return bad(superseded);
      const oldRelease=this.cuReleaseTask;if(oldRelease)await oldRelease;
      if(!valid())return bad(superseded);
      const state=await this.cu.status();if(!valid())return bad(superseded);
      if(state.state!=='released'||state.admission!==false){
        const release=await this.releaseCu({phase:'ending_episode',episodeId:this.episodeId,reason:cuReason});
        if(!valid())return bad(superseded);
        if(release.state!=='released'||release.admission!==false)throw new Error(operation+'_cu_release_unconfirmed');
      }
      if(restart&&this.runRef!==restart.oldRun)throw new Error('restart_mission_old_run_unconfirmed');
      if(this.runRef||this.hasActiveWorker?.()){
        const cleanup=await this.game.endEpisode?.({run_ref:this.runRef,execution_id:execution.id,reason:operation,
          preserveMissionCheckpoints:!!recovery||tacticalLoad||!!restart,guard:valid});
        if(!valid())return bad(superseded);
        if(cleanup?.native_cleanup_verified!==true||cleanup?.worker_exit_verified!==true)
          throw new Error(cleanup?.reason??'native_episode_end_unconfirmed');
      }
      const oldEpisode=this.episodeId;
      this.playerMenu=null;this.episodeId=randomUUID();this.generation=randomUUID();
      this.invalidate();this.clearPendingOpeningDialogues();
      this.runRef=null;this.health=null;this.briefing=restart?.briefing??null;this.briefingStarted=false;this.briefingSceneClosed=false;
      this.observedGame=null;this.hasTips=false;this.tipsVisible=false;this.startedEpisodeId=null;
      this.tipsCloseAuthorized=false;
      this.usedImages.clear();this.phaseSequence=-1;this.bindingTask=null;this.bindingActivity=null;
      this.faultTask=null;this.faultReason=null;this.preparationTask=null;this.waitingStage=null;this.waitingPlayerSource=null;
      this.activePlayerObservation=null;this.playerObservation=null;this.playerIntent=null;
      this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;this.terminalEvidence=null;
      execution.source.episodeId=this.episodeId;execution.startReported=false;execution.allow_start=false;
      execution.apiRequested=false;execution.dispatchRequested=false;
      this.playerControl={control:'computer_use',executor:'interaction',...this.executionPublic(execution),ready:false};
      execution.previousImageId=(state.lastImageReceipt??state.lastObservation??state.last_observation)?.id??null;
      this.phase='player_control';
      token=this.operationToken();
      try{this.onPlayerControl?.({phase:this.phase,episode_id:this.episodeId,source:operation});}catch{}
      await this.stamp(operation+'_episode_retired',{old_episode_id:oldEpisode,...this.executionPublic(execution)});
      if(!this.currentExecution(execution.id)||!this.current(token,['player_control']))return bad(superseded);
      enablingCu=true;
      const enabled=await this.cu.enable({phase:'player_control',episodeId:this.episodeId,reason:cuReason});
      if(!this.currentExecution(execution.id)||!this.current(token,['player_control'])){
        await this.releaseCu({phase:this.stopped?'stopped':this.phase,episodeId:this.episodeId,reason:superseded});
        return bad(superseded);
      }
      this.cuGeneration=enabled.generation;
      if(enabled.state!=='ready'||enabled.admission!==true||!Number.isSafeInteger(enabled.generation)||enabled.generation<=0)
        throw new Error(enabled.failedReason??'cu_runtime_not_ready');
      this.playerControl.ready=true;
      await this.stamp(operation+'_authorized',{...this.playerControl,cu_generation:this.cuGeneration,old_episode_id:oldEpisode});
      if(!this.currentExecution(execution.id)||!this.current(token,['player_control']))return bad(superseded);
      if(restart)return await this.grantMissionRestart(execution,'navigate','restart_mission_navigation',
        '这是已开始的本关从头重开。只重开当前关，不载入存档或开始下一关。先取当前新图。确认实际局内画面后，打开 Game Menu（若已打开则保持），按当前画面进入 End Mission 子菜单以找到 Restart Mission。看到 Restart Mission 按钮时先不要点，取得新图并报告 restart_mission_observed(scene=restart_menu)，等宿主授权。若本关已败，用同一专用事件报告当前新图的 defeat_dialog 或 defeat_score 并等宿主授权。若不确定画面或输入结果，停止点击并报告 restart_mission_failed。');
      if(recovery)return this.grantDefeatScene(recovery);
      const delivered=await this.deliver('interaction',[{type:'host_session_phase',...this.status(),...this.executionPublic(execution),
        authorization:'load_save_navigation',cu_generation:this.cuGeneration,
         ...(tacticalLoad?{tactical_action:'load',save_name:execution.tactical_save_name,
           profile_name:execution.tactical_save_profile??''}:{}),
        instruction:instruction??'玩家已明确要求加载存档，旧局worker退出和原生清理已核实。现在使用本代CU通过游戏Menu -> Load Game加载task_text所指的存档；实际出现gameplay、Tips或Game Menu后携本execution_id报告game_loaded和实际scene。旧局run、单位、位置、选择、ready和动作序号均已失效，必须依赖新的实际观察；此许可不授权Start，不自动连续任务。'}],
        {guard:()=>!!this.currentExecution(execution.id)&&this.current(token,['player_control'])});
      if(!this.currentExecution(execution.id)||!this.current(token,['player_control']))return bad('superseded_load_save');
      if(delivered?.status==='superseded')throw new Error('load_save_navigation_not_delivered');
      return {status:'control_authorized',control:'computer_use',executor:'interaction',...this.executionPublic(execution),
        cu_generation:this.cuGeneration,session:this.status()};
    }catch(error){
      if(this.stopped||!this.currentExecution(execution.id))return bad(this.stopped?'session_stopped':superseded);
      if(recovery)return this.blockDefeatRecovery(recovery,error.message);
      this.invalidate();this.phase='cleanup_blocked';this.playerControl=null;
      const blocked=this.operationToken();
      let cuCleanup;
      if(enablingCu){
        try{cuCleanup=await this.releaseCu({phase:'cleanup_blocked',episodeId:this.episodeId,reason:operation+'_failed'});}
        catch(cleanupError){cuCleanup={state:'cleanup_failed',reason:cleanupError.message};}
        if(this.stopped||!this.current(blocked,['cleanup_blocked']))return bad(superseded);
      }
      this.notify('旧局退出、原生清理或'+(restart?'重开':'读档')+'CU授权尚未确认：'+error.message+'。尚未授权新的游戏输入。');
      await this.stamp(operation+'_unconfirmed',{reason:error.message,...(cuCleanup?{cu_cleanup:cuCleanup}:{})});
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
    }
  }
  currentObservedPlayerLoad(){
    const load=this.currentExecution();
    return load?.lifecycle_action==='load_save'&&load.source.kind===undefined&&this.observedExecution(load)?load:null;
  }
  inLoadHandoff(){
    return ['binding','handoff_ready','role_preparation_wait','awaiting_tips_close'].includes(this.phase);
  }
  pendingRestartAfterPlayerLoad(load){
    if(load&&this.defeatRecovery?.execution===load&&this.defeatRecovery.playerRestart&&
        this.defeatRecovery.decision?.decision==='load')return true;
    const source=this.playerCommand;
    return !!load&&source?.restartAfterLoad===load.id&&this.currentPlayerSource(source);
  }
  missionRestartUnavailable({player=false}={}){
    if(this.stopped)return 'session_stopped';
    if(this.currentExecution()?.restart&&this.phase!=='playing')return 'restart_mission_already_active';
    if(this.tacticalLoadPending||this.tacticalCheckpoint||this.currentDefeatRecovery())return 'episode_transition_already_active';
    const load=this.currentObservedPlayerLoad();
    if(!player&&this.pendingRestartAfterPlayerLoad(load))return 'restart_mission_already_pending';
    const boundPlayerLoad=load&&this.inLoadHandoff()&&(this.phase!=='binding'||this.bindingActivity?.identityVerified)&&
      this.validHealth(this.health)&&this.health.run_ref===this.runRef;
    if(!['playing','outcome_pause_wait'].includes(this.phase)&&!boundPlayerLoad&&
      !(player&&this.phase==='player_control'&&this.executionOwnsCu()))
      return 'restart_mission_requires_current_mission_control';
    const session=this.health?.session;
    if(!nonempty(this.runRef)||!Number.isSafeInteger(session?.pid)||!nonempty(String(session.process_creation??'')))
      return 'restart_mission_requires_current_game_identity';
    return null;
  }
  missionRestartEvidence(source){
    const {pid,process_creation}=this.health.session;
    return {stage:'requested',source,oldRun:this.runRef,oldEpisode:this.episodeId,process:{pid,process_creation},
      briefing:this.briefing};
  }
  acceptMissionRestartDuringDefeat(recovery){
    if(recovery.decision?.decision==='restart')
      return {status:'already_active',execution_id:recovery.execution.id,session:this.status()};
    return this.decideDefeatRecovery({recovery_id:recovery.id,decision:'restart'});
  }
  async applyPlayerDefeatRestart(recovery,request){
    const execution_id=recovery.execution.id;
    if(recovery.decision?.decision==='restart')return {status:'already_active',execution_id,session:this.status()};
    if(recovery.stage==='handoff')return this.restartHeldRecovery(recovery,request);
    if(this.phase!=='player_control'||!this.executionOwnsCu())return bad('superseded_defeat_recovery');
    if(['load_select','load_selected','load_confirmation'].includes(recovery.stage)){
      recovery.loadMayHaveStarted=recovery.stage!=='load_select';
      recovery.stage='player_restart_recheck';
      return this.grantDefeatRecovery(recovery,'player_restart_recheck',
        '玩家指定从头重开。先取当前新图，原读档操作不再继续。若确认未载入，取消仍可见的读档对话框并返回本关重开画面，取得新图报告 defeat_recovery_observed，scene=restart_gameplay 或 restart_tips，input_confirmed=true。'+
        (recovery.loadMayHaveStarted?'若已经确认完成读档，按实际新图报告 game_loaded，等待本关重开。':'')+
        '输入结果不明时报告 defeat_recovery_failed，不重复点击。');
    }
    if(!['await_score','await_restart','await_decision','await_interim_tips_close'].includes(recovery.stage))
      return bad('stale_defeat_recovery_step');
    recovery.decision={decision:'restart'};
    await this.stamp('defeat_recovery_decided',{recovery_id:recovery.id,decision:'restart',source:'player',execution_id});
    if(this.currentDefeatRecovery()!==recovery)return bad('superseded_defeat_recovery');
    if(recovery.stage==='await_decision')return this.advanceDefeatRecovery(recovery);
    return {status:'accepted',execution_id,recovery_id:recovery.id,decision:'restart',session:this.status()};
  }
  restartHeldRecovery(recovery,request){
    if(!this.inLoadHandoff()||!this.validHealth(this.health)||this.health.run_ref!==this.runRef||
        this.currentDefeatRecovery()!==recovery||!this.currentPlayerSource(request.source))
      return bad('restart_mission_requires_current_game_identity');
    const restart=this.missionRestartEvidence('player');
    const execution={...request,id:randomUUID(),initialControl:'computer_use',executor:'interaction',
      allow_start:false,lifecycle_action:'restart_mission',apiRequested:false,dispatchRequested:false,dispatched:false,restart};
    this.defeatRecovery=null;
    execution.source.executionRevision=++this.playerExecutionRevision;
    this.execution=execution;
    // Already inside the control queue. Re-enqueueing here would wait on itself.
    return this.loadSaveEpisode(execution,{queued:true});
  }
  startTacticalRestart({request_message_id,run_ref,episode_id,goal_version,task_text}={}){
    const liveGoal=this.hostCounter(this.goalVersionSource)??this.goalVersion;
    if(!nonempty(request_message_id)||!nonempty(run_ref)||run_ref!==this.runRef||episode_id!==this.episodeId||
      goal_version!==liveGoal||!nonempty(task_text))
      return bad('stale_or_unbound_tactical_request');
    const recovery=this.currentDefeatRecovery();
    if(recovery&&(!recovery.decision||recovery.decision.decision==='restart'))
      return this.acceptMissionRestartDuringDefeat(recovery);
    const denied=this.missionRestartUnavailable();
    if(denied)return bad(denied);
    const source={kind:'tactical_restart',id:request_message_id,message:task_text,episodeId:this.episodeId,
      executionRevision:++this.playerExecutionRevision,goalVersion:goal_version};
    const execution={id:randomUUID(),source,task_text,goal_effect:'preserve',notify_roles:[],notification_text:'',
      allow_start:false,lifecycle_action:'restart_mission',initialControl:'computer_use',executor:'interaction',
      apiRequested:false,dispatchRequested:false,dispatched:false,restart:this.missionRestartEvidence('tactics')};
    this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
    this.execution=execution;
    return this.queueMissionRestart(execution);
  }
  queueMissionRestart(execution){
    this.invalidate();this.phase='ending_episode';
    return this.queueControlOperation(()=>this.loadSaveEpisode(execution,{queued:true}),
      ()=>this.currentExecution(execution.id)===execution&&this.phase==='ending_episode');
  }
  async grantMissionRestart(execution,stage,authorization,instruction){
    const token=this.operationToken();
    const current=()=>this.currentExecution(execution.id)===execution&&this.current(token,['player_control']);
    if(!current())return bad('superseded_restart_mission');
    execution.restart.stage=stage;
    try{
      const result=await this.deliver('interaction',[{type:'host_session_phase',...this.status(),...this.executionPublic(execution),
        authorization,cu_generation:this.cuGeneration,restart_source:execution.restart.source,
        observation_event:'restart_mission_observed',expected_scenes:restartObservationScenes[stage],
        instruction:instruction+' 当前授权属于已经开始的同一关卡。用本 execution_id、cu_generation 和新图回执报告 restart_mission_observed。默认简报 Start 前的 unexpected_gameplay 回报不适用于这次重开。'}],{guard:current});
      if(!current())return bad('superseded_restart_mission');
      if(result?.status==='superseded')throw new Error('restart_mission_grant_not_delivered');
      return {status:'control_authorized',control:'computer_use',executor:'interaction',...this.executionPublic(execution),
        authorization,cu_generation:this.cuGeneration,session:this.status()};
    }catch(error){
      if(!current())return bad('superseded_restart_mission');
      return this.blockMissionRestart(execution,error.message);
    }
  }
  async missionRestartObservation(args,execution,receipt){
    if(args.event!=='restart_mission_observed'||receipt.id===execution.previousImageId)
      return bad('unexpected_restart_mission_observation');
    const {stage}=execution.restart,{scene}=args;
    const clicked=nonempty(receipt.confirmed_click_id)&&receipt.confirmed_click_id!==execution.restart.click&&args.input_confirmed===true;
    const defeat=stage==='navigate'&&['defeat_dialog','defeat_score'].includes(scene);
    const menu=stage==='navigate'&&scene==='restart_menu';
    const confirmation=stage==='select'&&scene==='restart_confirmation'&&clicked;
    const score=stage==='defeat_dialog'&&scene==='defeat_score'&&(clicked||args.input_confirmed===false);
    const loaded=['select','confirm','defeat_score'].includes(stage)&&['restart_tips','restart_gameplay'].includes(scene)&&clicked;
    if(!defeat&&!menu&&!confirmation&&!score&&!loaded)return bad('restart_mission_expected_transition_unconfirmed');
    const gameScene=scene==='restart_tips'?'tips':'gameplay';
    const opening=loaded?this.validateOpeningDialogue(args,args.event,receipt,gameScene):{};
    if(opening.error)return opening.error;
    execution.restart.click=receipt.confirmed_click_id;
    this.usedImages.add(receipt.id);
    await this.stamp('restart_mission_scene_verified',{...this.executionPublic(execution),scene,observation_id:receipt.id,
      ...(score?{input_confirmed:clicked}:{})});
    if(this.currentExecution(execution.id)!==execution)return bad('superseded_restart_mission');
    if(menu)return this.grantMissionRestart(execution,'select','restart_mission_select',
      '重新取图核对 Restart Mission 仍是当前可见按钮，只点一次。若出现实际重开确认框，用新图报告 restart_mission_observed(scene=restart_confirmation,input_confirmed=true)。若直接开启同关，用新图确认新 Tips 或本关初始局面后报告 restart_mission_observed(scene=restart_tips 或 restart_gameplay,input_confirmed=true)。');
    if(confirmation)return this.grantMissionRestart(execution,'confirm','restart_mission_confirm',
      '重新取图核对仍在本关 Restart Mission 确认框，只点击确认一次。实际进入新局后，以新图报告 restart_mission_observed(scene=restart_tips 或 restart_gameplay,input_confirmed=true)。无 Tips 时必须确认已从本关的初始局面开始。等待 API 接管，不自行关闭新 Tips、不载入存档。');
    if(defeat&&scene==='defeat_dialog')return this.grantMissionRestart(execution,'defeat_dialog','restart_mission_acknowledge_defeat',
      '重新取图。失败框仍在才点 OK 一次，确认后用计分板新图报告 restart_mission_observed(scene=defeat_score,input_confirmed=true)。若点击前已是 Defeat! 计分板，直接用新图报告同一事件和场景，input_confirmed=false。等待下一步授权。');
    if(defeat||score)return this.grantMissionRestart(execution,'defeat_score','restart_mission_confirm_defeat_score',
      '重新取图确认 Defeat! 计分板，只点击右下角 OK 一次，游戏会重开本关。确认已进入新局后用新图报告 restart_mission_observed(scene=restart_tips 或 restart_gameplay,input_confirmed=true)。等待 API 接管，不自行关闭新 Tips。');
    execution.restart.stage='handoff';execution.restart.completed=true;
    this.briefingSceneClosed=true;this.startedEpisodeId=this.episodeId;
    this.observedGame={episodeId:this.episodeId,scene:gameScene,executionId:execution.id,
      cuGeneration:this.cuGeneration,observationId:receipt.id};
    this.hasTips=this.tipsVisible=gameScene==='tips';execution.apiRequested=true;
    this.captureOpeningDialogue(opening.record);
    return this.connectExecution(execution,opening.record?{opening_dialogue:opening.record.text}:{});
  }
  reportMissionRestartFailure(args){
    const execution=this.currentExecution(args.execution_id),token=this.operationToken();
    const current=()=>execution?.restart&&this.currentExecution(args.execution_id)===execution&&
      this.executionOwnsCu()&&this.current(token,['player_control'])&&args.cu_generation===this.cuGeneration;
    if(!current()||!nonempty(args.failure_reason))return bad('stale_or_unbound_restart_mission_failure');
    return this.queueControlOperation(()=>this.blockMissionRestart(execution,args.failure_reason),current);
  }
  async blockMissionRestart(execution,reason){
    if(this.currentExecution(execution.id)!==execution)return bad('superseded_restart_mission');
    execution.restart.stage='blocked';
    this.invalidate();this.phase='cleanup_blocked';this.playerControl=null;
    const token=this.operationToken();
    let cleanup;
    try{cleanup=await this.releaseCu({phase:this.phase,episodeId:this.episodeId,reason:'restart_mission_failed'});}
    catch(error){cleanup={state:'cleanup_failed',reason:error.message};}
    if(!this.current(token,['cleanup_blocked']))return bad('superseded_restart_mission');
    await this.stamp('restart_mission_failed',{...this.executionPublic(execution),reason,cu_cleanup:cleanup});
    if(this.current(token,['cleanup_blocked']))this.notify('本关重开未确认：'+reason);
    return {status:'failed',reason,cu_cleanup_verified:cleanup?.state==='released'&&cleanup.admission===false,
      automatic_retry:false,session:this.status()};
  }
  tacticalSource(request_message_id,taskText){
    const liveGoalVersion=this.hostCounter(this.goalVersionSource);
    if(liveGoalVersion!==null)this.goalVersion=liveGoalVersion;
    return {kind:'tactical_checkpoint',id:request_message_id,message:taskText,
      episodeId:this.episodeId,executionRevision:this.playerExecutionRevision,
      goalVersion:this.goalVersion??0};
  }
  checkTacticalSaveCooldown(){
    if(this.lastTacticalSaveAt==null)return {ready:true,remaining_ms:0};
    const cooldown=Number.isFinite(this.tacticalSaveCooldownMs)?this.tacticalSaveCooldownMs:300000;
    const elapsed=this.clock()-this.lastTacticalSaveAt;
    const remaining=Math.round((cooldown-(Number.isFinite(elapsed)?Math.max(0,elapsed):0))*1000)/1000;
    return remaining>0?{ready:false,reason:'tactical_save_cooldown_active',remaining_ms:remaining}:
      {ready:true,remaining_ms:0};
  }
  async startTacticalSave({request_message_id,save_name,task_text}={}){
    if(this.stopped||this.phase==='stopped')return bad('session_stopped');
    this.active();
    if(!nonempty(request_message_id)||!nonempty(save_name))return bad('invalid_tactical_save');
    if(this.phase!=='playing')return bad('tactical_save_requires_playing_phase');
    if(this.tacticalCheckpoint||this.tacticalLoadPending||this.playerControl)
      return bad('tactical_checkpoint_already_active');
    if(this.game.operatorCompactionActive?.())return bad('operator_compaction_protection_active');
    const cooldown=this.checkTacticalSaveCooldown();
    if(!cooldown.ready)return {...bad(cooldown.reason),remaining_ms:cooldown.remaining_ms};
    const taskText=nonempty(task_text)?task_text:'Tactical checkpoint save: '+save_name;
    const source=this.tacticalSource(request_message_id,taskText);
    const execution={id:randomUUID(),source,task_text:taskText,goal_effect:'preserve',notify_roles:[],notification_text:'',
      allow_start:false,lifecycle_action:'none',initialControl:'computer_use',executor:'interaction',
      apiRequested:false,dispatchRequested:false,dispatched:false,
      tactical_action:'save',tactical_save_name:save_name,tactical_started_at:this.clock()};
    this.tacticalCheckpoint={action:'save',execution_id:execution.id,request_message_id,save_name};
    try{
      const result=await this.queueControlOperation(()=>{
        if(this.phase!=='playing')return bad('tactical_save_requires_playing_phase');
        if(this.game.reserveTacticalCheckpoint?.('save')===false)return bad('operator_compaction_protection_active');
        this.execution=execution;
        return this.activatePlayerControlCu(source);
      },()=>this.currentPlayerSource(source));
      if(result?.status!=='control_authorized'){
        if(this.tacticalCheckpoint?.execution_id===execution.id)this.tacticalCheckpoint=null;
        return result;
      }
      const instruction='主机已授权一次战术存档（不写SaveContextStore）。请通过 Menu -> Save Game 将当前进度保存为 "'+
        save_name+'"。点过 Save 后如果仍是原存档窗，先核对新图和文件名，调用 scapi_tactical_checkpoint 的 check_save。'+
        '收到 retry_save 就在同一窗口再点一次 Save，复查结果。看到覆盖确认时单独核对，文件已写入时不再点。'+
        '保存成功后关闭存档界面并回到游戏，确认 .sng 已新增或更新后，调用 scapi_tactical_checkpoint(action=\'complete_save\', execution_id=\''+
        execution.id+'\', save_name=\''+save_name+'\')。如果存档失败或取消，调用 scapi_tactical_checkpoint(action=\'cancel_save\', execution_id=\''+
        execution.id+'\') 返回API，不消耗冷却。Host: use Menu -> Save Game, then call scapi_tactical_checkpoint complete_save.';
      return {...result,execution_id:execution.id,save_name,tactical_action:'save',instruction};
    }catch(error){
      if(this.tacticalCheckpoint?.execution_id===execution.id)this.tacticalCheckpoint=null;
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
    }
  }
  async completeTacticalSave({execution_id,save_name}={}){
    if(this.stopped||this.phase==='stopped')return bad('session_stopped');
    this.active();
    const normalize=value=>String(value??'').trim().replace(/\.sng$/i,'').toLowerCase();
    const checkpoint=this.tacticalCheckpoint,execution=this.currentExecution(execution_id);
    if(!checkpoint||checkpoint.action!=='save'||checkpoint.execution_id!==execution_id||!execution||
      execution.tactical_action!=='save'||!this.executionOwnsCu()||this.phase!=='player_control'||
      !nonempty(save_name)||normalize(save_name)!==normalize(execution.tactical_save_name))
      return bad('stale_or_unbound_tactical_save');
    const bound=()=>!this.stopped&&this.tacticalCheckpoint===checkpoint&&
      this.currentExecution(execution_id)===execution&&this.executionOwnsCu()&&this.phase==='player_control';
    const generation=this.generation;
    let health,probeError;
    try{
      health=await this.game.observePlayerControl({run_ref:this.runRef,generation,guard:bound});
    }catch(error){probeError=error;}
    if(this.stopped)return bad('session_stopped');
    if(!bound())return bad('stale_or_unbound_tactical_save');
    const retained=reason=>({...bad(reason),cu_retained:true,...this.executionPublic(execution),session:this.status()});
    if(probeError||health?.status!=='observed')
      return {...retained(probeError?.message||health?.reason||'tactical_save_observation_unconfirmed'),status:'unavailable'};
    if(health.generation!==generation||!this.sameRun(health)||health.player_control_owned!==true||
      health.handoff_held!==true||health.actions_armed!==false||health.gameplay_allowed!==false)
      return retained('tactical_save_observation_unconfirmed');
    // Only a scene reported for this save execution (or one without an older
    // execution id) can veto the handoff. A pre-save menu scene from an older
    // observation is stale; native health remains the live menu check.
    const observed=this.observedGame;
    const observedScene=observed&&(observed.episodeId===undefined||observed.episodeId===this.episodeId)&&
      (observed.executionId===undefined||observed.executionId===execution.id)&&observed.scene!==undefined?
      observed.scene:null;
    if(health.menu_open===true||(observedScene!==null&&observedScene!=='gameplay'))
      return retained('save_menu_still_open');
    if(health.menu_open!==false||health.paused!==false||health.control!=='player'||
      health.role_protection_blocked!==false)
      return retained('tactical_save_gameplay_unconfirmed');
    // The caller has verified the updated disk file. Count this checkpoint once,
    // before the separate, fallible handoff back to API.
    this.lastTacticalSaveAt=this.clock();
    this.tacticalCheckpoint=null;
    execution.dispatchRequested=false;
    try{
      const result=await this.queuePlayerControl(execution.source,()=>this.activatePlayerControlApi(execution.source));
      return {...result,save_confirmed:true};
    }catch(error){
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false,save_confirmed:true};
    }
  }
  async cancelTacticalSave({execution_id}={}){
    if(this.stopped||this.phase==='stopped')return bad('session_stopped');
    this.active();
    const checkpoint=this.tacticalCheckpoint,execution=this.currentExecution(execution_id);
    if(!checkpoint||checkpoint.action!=='save'||checkpoint.execution_id!==execution_id||!execution||
      execution.tactical_action!=='save'||!this.executionOwnsCu()||this.phase!=='player_control')
      return bad('stale_or_unbound_tactical_save');
    this.tacticalCheckpoint=null;
    execution.dispatchRequested=false;
    try{
      return await this.queuePlayerControl(execution.source,()=>this.activatePlayerControlApi(execution.source));
    }catch(error){
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
    }
  }
  async startTacticalLoad({request_message_id,save_name,profile_name,task_text}={}){
    if(this.stopped||this.phase==='stopped')return bad('session_stopped');
    if(!nonempty(request_message_id)||!nonempty(save_name))return bad('invalid_tactical_load');
    const normalize=value=>String(value??'').trim().toLowerCase();
    const matches=(name,profile)=>normalize(name)===normalize(save_name)&&normalize(profile)===normalize(profile_name);
    const pending=this.tacticalLoadPending?.execution;
    const recovery=this.currentDefeatRecovery();
    const active=this.currentExecution();
    if(recovery?.playerRestart||this.hasPlayerTransition())return bad('player_command_in_progress');
    const duplicate=pending&&matches(pending.tactical_save_name,pending.tactical_save_profile)?pending:
      recovery?.decision?.decision==='load'&&recovery.stage!=='blocked'&&
        matches(recovery.decision.save_name,recovery.decision.profile_name)?recovery.execution:
      !['playing','fault','cleanup_blocked'].includes(this.phase)&&active?.tactical_action==='load'&&
        matches(active.tactical_save_name,active.tactical_save_profile)?active:null;
    if(duplicate)return {status:'already_active',execution_id:duplicate.id,save_name,profile_name,session:this.status()};
    const taskText=nonempty(task_text)?task_text:'Tactical checkpoint load: '+save_name;
    const source=this.tacticalSource(request_message_id,taskText);
    const execution={id:randomUUID(),source,task_text:taskText,goal_effect:'preserve',notify_roles:[],notification_text:'',
      allow_start:false,lifecycle_action:'none',initialControl:'computer_use',executor:'interaction',
      apiRequested:false,dispatchRequested:false,dispatched:false,
      tactical_action:'load',tactical_save_name:save_name,tactical_save_profile:profile_name};
    const load={execution};
    this.tacticalLoadPending=load;
    return this.queueControlOperation(()=>this.activateTacticalLoad(load),()=>!this.stopped&&this.tacticalLoadPending===load);
  }
  async activateTacticalLoad(load){
    if(this.stopped)return bad('session_stopped');
    if(this.tacticalLoadPending!==load)return bad('superseded_load_save');
    const {execution}=load,{tactical_save_name:save_name,tactical_save_profile:profile_name}=execution;
    if(['human_takeover','human_takeover_releasing'].includes(this.phase)){
      return {status:'waiting_for_human_control_release',execution_id:execution.id,save_name,profile_name,session:this.status()};
    }
    try{
      if(this.currentDefeatRecovery()?.playerRestart||this.hasPlayerTransition())return bad('player_command_in_progress');
      this.game.reserveTacticalCheckpoint?.('load');
      const recovery=this.currentDefeatRecovery();
      if(recovery&&!recovery.decision&&this.phase==='player_control'&&
        ['await_score','await_restart','await_decision'].includes(recovery.stage)){
        const result=await this.decideDefeatRecovery({recovery_id:recovery.id,decision:'load',save_name,profile_name},{queued:true});
        return {...result,execution_id:recovery.execution.id,save_name,profile_name,tactical_action:'load'};
      }
      this.tacticalCheckpoint=null;this.defeatRecovery=null;
      this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
      execution.source.episodeId=this.episodeId;
      execution.source.executionRevision=++this.playerExecutionRevision;
      execution.tactical_briefing=this.briefing;
      this.execution=execution;
      const instruction='本次战术读档只授权指定存档。先取得当前新图，按实际界面通过主菜单 Load Saved 或局内 Game Menu → Load Game，'+
        '核对玩家档案 '+JSON.stringify(profile_name??'')+' 与存档 '+JSON.stringify(save_name)+'，只选择并加载该档。'+
        '如旧局 Tips 或旧存档窗口挡住读档菜单，只在新图确认其身份后关闭该提示或取消旧窗口，再取得新图。'+
        '若看到失败弹框或Defeat!计分板，以本execution_id及新图报告outcome_observed(outcome=defeat, '+
        'scene=defeat_dialog或defeat_score)，等待对应的逐步授权。若确认目标档已载入，以完成后的新图和本execution_id报告'+
        'scapi_session_observation(event=\'game_loaded\',scene=实际scene)。遇到无法核实的界面、目标或输入结果，停止菜单输入并报告实际阻碍。'+
        '旧局ready、单位、选择与动作序号已失效。本次许可不授权Start或进入下一关。';
      const result=await this.loadSaveEpisode(execution,{queued:true,instruction});
      if(result?.status!=='control_authorized')return result;
      return {...result,execution_id:execution.id,save_name,profile_name,tactical_action:'load',instruction};
    }catch(error){
      return {status:'failed',reason:error.message,session:this.status(),automatic_retry:false};
    }finally{
      if(this.tacticalLoadPending===load)this.tacticalLoadPending=null;
    }
  }
  hasPlayerTransition(){
    const active=this.currentExecution();
    return !!active&&active.source.kind===undefined&&
      (active.lifecycle_action==='restart_mission'||active.lifecycle_action==='load_save'||
        this.playerMenu?.executionId===active.id||this.playerControl?.execution_id===active.id)&&
      !['playing','fault','cleanup_blocked','victory_wait','human_takeover','human_takeover_releasing'].includes(this.phase);
  }
  async requestReady(stage,playerSource=null){
    this.active();
    const requiredRoles=this.readinessRoles(stage,playerSource);
    for(const role of requiredRoles){
      const state=this.roles(role);if(!state?.threadId||state.unavailable)return this.fault(role+'_unavailable');
    }
    // A newer player source that arrives while preparation is already pending
    // must replace the source that rolePrepared will resume, not be dropped just
    // because the earlier preparation task is shared.
    if(this.phase==='role_preparation_wait'&&this.preparationTask){
      this.waitingStage=stage;this.waitingPlayerSource=playerSource;return this.preparationTask;
    }
    const preparing=requiredRoles.find(role=>this.roles(role).preparing);
    if(preparing)return this.rolePreparing(preparing,stage,playerSource);
    this.invalidate();const challenge={id:randomUUID(),stage,run:this.runRef??'pregame:'+this.episodeId,
      generation:this.generation,ready:new Set(),accepted:new Set(),token:this.operationToken(),
      playerSource,requiredRoles,playerMenu:this.isPlayerMenuHandoff(playerSource)?this.playerMenu:null,
      threads:Object.fromEntries(requiredRoles.map(role=>[role,this.roles(role).threadId]))};this.challenge=challenge;
    this.phase=stage==='prestart'?'prestart_ready':'handoff_ready';
    // Snapshot the live host watermark once so both roles bind to the same
    // challenge. Unknown/non-integer values are omitted rather than coerced.
    const actionSeq=this.hostCounter(this.actionSeqSource);
    const goalVersion=this.hostCounter(this.goalVersionSource);
    const prewarmPaused=this.hasTips===true||this.health?.handoff_pause_owned===true;
    const opening=stage==='prestart'||stage==='handoff'&&requiredRoles===gameplayRoles&&!this.isOutcomeHandoff(playerSource);
    for(const role of requiredRoles){
      const input={type:'session_readiness_request',stage,challenge_id:challenge.id,generation:challenge.generation,
        episode_id:challenge.token.episodeId,run_ref:challenge.run,briefing:this.briefing??null,
        ready_tool:'scapi_session_ready',ready_required:true,
        ...(actionSeq!==null?{action_seq:actionSeq}:{}),...(goalVersion!==null?{goal_version:goalVersion}:{}),
        instruction:(prewarmPaused?'游戏处于受控暂停。不要关闭 Tips 或菜单。':'')+
          (opening?'开局按当前任务用 scapi_experience(operation:"search",scope:"global",query:"具体任务或问题") 查所需经验，隔离模式跳过全局检索。不等索引，不重复已完成的查询。':
            '恢复时先核对当前局面和有效目标，不因可选查询或索引等待而拖延。')+
          (opening||this.hasTips?'按需查阅 startup Tips 和简报，确认首拍计划或选点后再就绪。':'')+
          '核对工具和通信可用后，最后提交 ready:true。投递 ACK 不等于就绪。'+
          (role==='operator'&&this.currentExecution()?.restart?
            ' 当前关已从头重开。丢弃旧动作和票据。只复制新局完整票据，保留其中的 host_ticket_scope。':'')};
      let delivery;try{delivery=this.deliver(role,[input]);}catch(error){delivery=Promise.reject(error);}
      // Both acceptance and the separately bound tool declaration are required.
      Promise.resolve(delivery).then(()=>{
        if(this.stopped||!this.challengeCurrent(challenge))return;
        challenge.accepted.add(role);
        this.advanceReady(challenge).catch(error=>{
          if(!this.stopped&&this.challengeCurrent(challenge))this.fault(error.message);
        });
      },()=>{if(!this.stopped&&this.challengeCurrent(challenge))return this.fault(role+'_input_unresolved');});
    }
    await this.stamp(stage+'_challenge');
  }
  async ready(role,args){
    this.active();const challenge=this.challenge,state=this.roles(role);
    if(!challenge?.requiredRoles?.includes(role)||!state?.threadId||state.unavailable||state.preparing||
        !this.challengeCurrent(challenge)||
        args.ready!==true||args.challenge_id!==challenge.id||args.generation!==challenge.generation||args.run_ref!==challenge.run)
      return bad('stale_or_unbound_session_readiness');
    challenge.ready.add(role);await this.stamp(challenge.stage+'_role_ready',{role});
    if(!this.challengeCurrent(challenge))return bad('superseded_session_readiness');
    await this.advanceReady(challenge);return {status:'ready',...this.status()};
  }
  async advanceReady(challenge){
    if(this.stopped||this.challenge!==challenge)return;
    const preparing=challenge.requiredRoles.find(role=>this.roles(role)?.preparing);
    if(challenge.advancing)return;
    if(!preparing&&(!this.challengeCurrent(challenge)||
      !challenge.requiredRoles.every(role=>challenge.ready.has(role)&&challenge.accepted.has(role))))return;
    challenge.advancing=true;
    try{
      return await this.queueControlOperation(()=>this.activateReady(challenge),()=>!this.stopped&&
        this.challenge===challenge&&this.current(challenge.token)&&
        (!challenge.playerSource||this.currentPlayerSource(challenge.playerSource)));
    }catch(error){
      // An unexpected handoff exception must fault closed rather than leaving the
      // session wedged in handoff_ready/releasing_cu with a permanently advancing
      // challenge. Stop/supersession keeps its original rejection contract.
      if(!this.stopped&&this.challenge===challenge)
        return await this.fault(error?.message||'handoff_advance_failed');
      throw error;
    }finally{
      // Always release the in-progress guard, including exception and superseded
      // paths, so a later genuine readiness edge can retry cleanly.
      challenge.advancing=false;
    }
  }
  async authorizeTipsClose(challenge,execution=null){
    if(this.stopped||this.challenge!==challenge)return null;
    const valid=phases=>this.challengeCurrent(challenge,phases,{ready:true});
    if(!valid(['handoff_ready']))return null;
    if(this.tipsCloseAuthorized===true&&this.phase==='awaiting_tips_close')
      return {status:'awaiting_tips_close',...this.status()};
    const state=await this.cu.status();if(!valid(['handoff_ready']))return null;
    if(state.admission!==true){
      if(!await this.enableCu({phase:'handoff',episodeId:this.episodeId,reason:'current_roles_ready_again'},challenge.token,['handoff_ready']))return null;
      if(!valid(['handoff_ready']))return null;
      this.usedImages.clear();
    }
    if(execution){execution.tipsCloseAuthorized=true;
      this.playerControl={control:'computer_use',executor:'interaction',...this.executionPublic(execution),ready:true};}
    // Both required roles have accepted and explicitly confirmed this exact
    // challenge while Tips stayed a native pause. Only now may Interaction
    // press Tips OK. Reuse of an already-ready challenge enters this exact path.
    this.tipsCloseAuthorized=true;
    this.phase='awaiting_tips_close';
    await this.stamp('awaiting_tips_close');
    await this.stamp('tips_close_authorized_after_roles_ready',{challenge_id:challenge.id,
      roles:[...challenge.requiredRoles],tips_close_authorized:true});
    if(!valid(['awaiting_tips_close'])){this.tipsCloseAuthorized=false;return null;}
    await this.deliver('interaction',[{type:'host_session_phase',...this.status(),
      ...this.executionPublic(execution),authorization:'tips_close_after_roles_ready',
      instruction:(this.isCheckpointHandoff(challenge.playerSource)?
        '当前局次API/采集健康，操作组已确认接收待命。':'当前局次API/采集健康且两角色已确认接收待命。')+
        '重新确认实际Tips画面后关闭OK，取得新画面并报告tips_dismissed；无有效画面不盲点，不重放未知输入。'}]);
    return {status:'awaiting_tips_close',...this.status()};
  }
  async activateReady(challenge){
    if(this.stopped||this.challenge!==challenge)return;
    if(this.pendingRestartAfterPlayerLoad(this.currentExecution()))return;
    const preparing=challenge.requiredRoles.find(role=>this.roles(role)?.preparing);
    if(preparing)return this.rolePreparing(preparing,challenge.stage,challenge.playerSource);
    if(!this.challengeCurrent(challenge))return;
    const valid=phases=>this.challengeCurrent(challenge,phases,{ready:true});
    if(challenge.stage==='prestart'){
      if(!await this.enableCu({phase:'handoff',episodeId:this.episodeId,reason:'both_prestart_roles_ready'},challenge.token,['prestart_ready']))return;
      if(!valid(['prestart_ready']))return;
      this.usedImages.clear();
      const execution=this.currentExecution();
      if(execution&&challenge.playerSource===execution.source)this.playerControl={control:'computer_use',executor:'interaction',...this.executionPublic(execution),ready:true};
      this.phase='awaiting_start';await this.stamp('prestart_ready');
      if(!valid(['awaiting_start']))return;
      await this.deliver('interaction',[{type:'host_session_phase',...this.status(),...this.executionPublic(),
        authorization:'start_after_current_prestart_ready',cu_generation:this.cuGeneration,
        instruction:'两角色已待命，玩家已授权开始。重新取得准确窗口和画面后才点击当前Start；不重放未知输入。实际加载后按画面报告tips_visible或playing_observed。'}]);
    }else if(challenge.stage==='recovery'&&!this.executionOwnsCu()){
      const result=await this.game.recover({run_ref:this.runRef,generation:this.generation,
        guard:()=>!this.stopped&&valid(['handoff_ready'])});
      if(!valid(['handoff_ready']))return;
      if(result.status==='preserved_pause'&&result.protection_owned===false&&result.ready_confirmed===true){
        challenge.advancing=false;
        this.notify('原有玩家暂停仍保持，自动动作尚未放行。');
        return;
      }
      if(result.native_resume_confirmed!==true){
        this.phase='fault';
        this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
        await this.stamp('native_resume_unconfirmed',{reason:'native_resume_unconfirmed'});
        this.notify('原生恢复游戏未确认，自动动作仍未放行。可明确指定交流接手CU，或停止任务。');return;
      }
      await this.completeHandoff(challenge);
    }else{
      const health=await this.game.health({guard:()=>!this.stopped&&valid(['handoff_ready']),keep_cu:this.executionOwnsCu()});if(!valid(['handoff_ready']))return;
      if(!this.validHealth(health)||!this.sameRun(health))return this.fault('handoff_health_or_identity_changed');
      if(this.isOutcomeHandoff(challenge.playerSource)&&this.outcomeRecovery.dualReady){
        const blocked=this.outcomeBarrier(health,this.outcomeRecovery);if(blocked)return blocked;
      }
      const execution=this.currentExecution();
      if(this.executionOwnsCu()&&!execution.apiRequested){
        challenge.advancing=false;
        await this.deliver('interaction',[{type:'host_session_phase',...this.status(),...this.executionPublic(execution),
          authorization:'roles_ready_cu_retained',instruction:(this.isPlayerMenuHandoff(challenge.playerSource)?
            '同局暂停恢复的操作组已待命。':this.isCheckpointHandoff(challenge.playerSource)?
            '当前存读档的操作组已待命。':'当前局次已连接，双方已待命。')+
            '交流继续持有CU，尚未授权API接管；继续玩家明确任务。需要按同任务交API时用当前execution_id续步，不重发原输入。'}]);
        return;
      }
      if(this.hasTips){
        return this.authorizeTipsClose(challenge,execution);
      }else await this.completeHandoff(challenge);
    }
  }
  async rolePrepared(){
    this.active();
    if((this.phase==='player_control'&&this.playerMenuOwnsCu()||
        this.phase==='playing'&&this.playerCommand?.waitingForOperator)&&!this.game.operatorCompactionActive?.())
      return this.resumePlayerMenu();
    if(this.phase!=='role_preparation_wait')return;
    const stillPreparing=()=>this.readinessRoles(this.waitingStage,this.waitingPlayerSource).some(role=>{
      const state=this.roles(role);return !state?.threadId||state.unavailable||state.preparing;
    });
    if(stillPreparing())return;
    const token=this.operationToken(),cleanup=this.preparationTask,playerSource=this.waitingPlayerSource;
    if(cleanup)await cleanup;
    if(!this.current(token,['role_preparation_wait'])||stillPreparing())return;
    if(playerSource&&!this.currentPlayerSource(playerSource))return;
    const stage=this.waitingStage;this.waitingStage=null;this.waitingPlayerSource=null;this.preparationTask=null;
    if(stage==='handoff'&&!this.health){
      this.phase='binding';
      await this.stamp('handoff_rebinding');
      if(this.bindingTask)await this.bindingTask;
      if(!this.current(token,['binding']))return;
      return this.bindHandoff(token,playerSource);
    }
    await this.requestReady(stage,playerSource);
  }
  validHealth(health){return health?.status==='healthy'&&nonempty(health.run_ref)&&health.api_healthy===true&&
    health.capture_healthy===true&&health.startup_complete===true&&health.information_pending===false&&health.session&&
    nonempty(String(health.session.process_creation??''))&&Number.isInteger(health.session.epoch);}
  sameRun(health){return this.runRef===health.run_ref&&['pid','process_creation','epoch'].every(key=>
    this.health?.session?.[key]===health.session?.[key])&&
    this.health?.capture_generation===health.capture_generation;}
  clearHandoffScriptRetry(){
    if(this.handoffScriptRetryTimer!==null){clearTimeout(this.handoffScriptRetryTimer);
      this.handoffScriptRetryTimer=null;}
  }
  scheduleHandoffScriptRetry(challenge){
    this.clearHandoffScriptRetry();
    if(this.stopped||!this.challengeCurrent(challenge,['handoff_ready','awaiting_tips_close'],{ready:true}))return;
    const remaining=this.handoffScriptMaxWaitMs-(this.clock()-challenge.scriptWaitStartedAt);
    const delay=Math.max(0,Math.min(this.handoffScriptRetryIntervalMs,Number.isFinite(remaining)?remaining:this.handoffScriptRetryIntervalMs));
    const timer=setTimeout(()=>{
      if(this.handoffScriptRetryTimer===timer)this.handoffScriptRetryTimer=null;
      if(this.stopped||!this.challengeCurrent(challenge,['handoff_ready','awaiting_tips_close'],{ready:true}))return;
      this.finishHandoff().catch(()=>{});
    },delay);
    timer.unref?.();
    this.handoffScriptRetryTimer=timer;
  }
  async finishHandoff(){
    this.active();const challenge=this.challenge;
    if(!challenge||!this.challengeCurrent(challenge,['handoff_ready','awaiting_tips_close'],{ready:true}))
      return bad('no_current_handoff_readiness');
    if(challenge.finishing)return bad('handoff_already_in_progress');
    challenge.finishing=true;
    return this.queueControlOperation(()=>this.completeHandoff(challenge),()=>!this.stopped&&
      this.challengeCurrent(challenge,['handoff_ready','awaiting_tips_close'],{ready:true}));
  }
  async completeHandoff(challenge){
    this.active();
    if(!challenge||!this.challengeCurrent(challenge,['handoff_ready','awaiting_tips_close'],{ready:true}))
      return bad('no_current_handoff_readiness');
    const valid=phases=>this.challengeCurrent(challenge,phases,{ready:true});
    const checkpointHandoff=this.isCheckpointHandoff(challenge.playerSource);
    const playerMenuHandoff=this.isPlayerMenuHandoff(challenge.playerSource);
    const outcomeHandoff=this.isOutcomeHandoff(challenge.playerSource);
    const health=await this.game.health({guard:()=>!this.stopped&&valid(['handoff_ready','awaiting_tips_close']),keep_cu:this.executionOwnsCu()});
    if(!valid(['handoff_ready','awaiting_tips_close']))return bad('superseded_handoff');
    if(!this.validHealth(health)||!this.sameRun(health)){
      this.clearHandoffScriptRetry();
      return this.fault('post_loading_player_control_unconfirmed');
    }
    const protectedRecovery=challenge.stage==='recovery'&&health.role_protection_blocked===true;
    const scripted=outcomeHandoff&&this.outcomeRecovery.dualReady;
    if(scripted){
      const blocked=this.outcomeBarrier(health,this.outcomeRecovery);if(blocked)return blocked;
    }
    if(playerMenuHandoff){
      const priorRelease=this.playerMenu.handoffRelease;
      const priorCleanup=priorRelease?await priorRelease:null;
      const cu=await this.cu.status();
      if(!valid(['handoff_ready']))return bad('superseded_handoff');
      const cuCurrent=priorRelease?
        priorCleanup?.state==='released'&&priorCleanup.admission===false&&cu.state==='released'&&cu.admission===false:
        cu.admission===true&&cu.state==='ready';
      if(!this.isPlayerMenuHandoff(challenge.playerSource)||!cuCurrent||
        cu.episodeId!==this.episodeId||cu.generation!==this.cuGeneration||
        health.role_protection_blocked===true||health.compaction_blocked===true||
        this.game.operatorCompactionActive?.())return this.fault('player_menu_handoff_unconfirmed');
    }
    // The worker's handoff pause is ours: paused+menu_open is expected here and
    // is atomically released by game.release below, not judged as a stuck menu.
    const pausedHandoff=health.handoff_pause_owned===true&&health.paused===true&&health.menu_open===true;
    if(!protectedRecovery&&!pausedHandoff&&health.menu_open===false&&(health.paused===true||health.control==='script')){
      const now=this.clock();
      if(!Number.isFinite(challenge.scriptWaitStartedAt))challenge.scriptWaitStartedAt=now;
      const elapsed=now-challenge.scriptWaitStartedAt;
      if(!Number.isFinite(elapsed)||elapsed>=this.handoffScriptMaxWaitMs){
        this.clearHandoffScriptRetry();
        return this.fault('post_loading_player_control_unconfirmed');
      }
      this.phase='handoff_ready';
      challenge.advancing=false;challenge.finishing=false;
      if(!challenge.scriptWaitStamped){
        challenge.scriptWaitStamped=true;
        await this.stamp('handoff_waiting_for_script_release',{control:health.control??null,paused:health.paused===true});
        if(!valid(['handoff_ready','awaiting_tips_close']))return bad('superseded_handoff');
      }
      this.scheduleHandoffScriptRetry(challenge);
      return {status:'waiting_for_script_release',...this.executionPublic(),session:this.status()};
    }
    if(!protectedRecovery&&!pausedHandoff&&(health.control!=='player'||health.paused!==false||health.menu_open!==false)){
      this.clearHandoffScriptRetry();
      return this.fault('post_loading_player_control_unconfirmed');
    }
    this.clearHandoffScriptRetry();
    this.phase='releasing_cu';await this.stamp('cu_release_started');
    if(!valid(['releasing_cu']))return bad('superseded_handoff');
    const releaseCu=()=>this.releaseCu({phase:'gameplay',episodeId:this.episodeId,reason:'verified_api_handoff'});
    const cleanup=await (playerMenuHandoff?(this.playerMenu.handoffRelease??=releaseCu()):releaseCu());
    if(!valid(['releasing_cu']))return bad('superseded_handoff');
    if(cleanup.state!=='released'||cleanup.admission!==false)return this.fault('cu_release_unconfirmed');
    await this.stamp('cu_release_confirmed');
    if(!valid(['releasing_cu']))return bad('superseded_handoff');
    if(this.executionOwnsCu()){
      await this.game.resume?.({guard:()=>!this.stopped&&valid(['releasing_cu'])});
      if(!valid(['releasing_cu']))return bad('superseded_handoff');
      if(protectedRecovery){
        const recovery=await this.game.recover({run_ref:this.runRef,generation:this.generation,
          guard:()=>!this.stopped&&valid(['releasing_cu'])});
        if(!valid(['releasing_cu']))return bad('superseded_handoff');
        if(recovery.status==='preserved_pause'&&recovery.protection_owned===false&&recovery.ready_confirmed===true){
          this.phase='handoff_ready';challenge.advancing=false;challenge.finishing=false;
          await this.stamp('handoff_waiting_for_player_resume',{reason:'preserved_pause'});
          return {status:'waiting_for_player_resume',session:this.status()};
        }
        if(recovery.native_resume_confirmed!==true){this.phase='fault';
          this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
          await this.stamp('native_resume_unconfirmed',{reason:'native_resume_unconfirmed'});
          this.notify('原生恢复游戏未确认，自动动作仍未放行。可明确指定交流接手CU，或停止任务。');
          return bad('native_resume_unconfirmed');}
      }
      if(!pausedHandoff){
        const after=await this.game.health({guard:()=>!this.stopped&&valid(['releasing_cu'])});
        if(!valid(['releasing_cu']))return bad('superseded_handoff');
        if(!this.validHealth(after)||!this.sameRun(after)||after.control!=='player'||
          after.paused!==false||after.menu_open!==false)
          return this.fault('post_loading_player_control_unconfirmed');
      }
    }
    const release=await this.game.release({run_ref:this.runRef,generation:this.generation,
      guard:()=>!this.stopped&&valid(['releasing_cu'])});
    if(!valid(['releasing_cu']))return bad('superseded_handoff');
    if(release.gameplay_allowed!==true||scripted&&(release.status!=='released'||!this.sameRun(release)||
        release.generation!==this.generation||release.handoff_held!==false||release.handoff_pause_owned!==false||
        release.api_healthy!==true||release.capture_healthy!==true||release.menu_state?.active!==true||
        release.role_protection_blocked!==false||release.compaction_blocked!==false||
        release.control!=='player'||release.paused!==false||release.menu_open!==false))
      return this.fault('native_handoff_release_unconfirmed');
    this.playerMenu=null;this.phase='playing';this.actionsAllowed=true;this.hasTips=false;this.tipsVisible=false;
    this.tipsCloseAuthorized=false;
    if(this.defeatRecovery?.execution.source===challenge.playerSource)this.defeatRecovery=null;
    this.challenge=null;this.playerControl=null;this.outcomeRecovery=null;
    this.outcomeHandoffSource=null;
    this.outcomeReprobeAttempts=0;
    if(this.onBindingRetryHandoff){const done=this.onBindingRetryHandoff;this.onBindingRetryHandoff=null;done();}
    const token=this.operationToken();await this.stamp('api_handoff_completed');
    if(!this.current(token,['playing']))return bad('superseded_handoff');
    this.notify(this.currentExecution()?.restart?
      '当前关已从头重开，操作已恢复 API 控制，战术可根据新局状态制定计划。':playerMenuHandoff?
      '本关已继续，操作组已恢复 API 控制。':checkpointHandoff?
      '存读档操作已结束，操作组已恢复 API 控制。':outcomeHandoff?
      (scripted?'剧情结束，战术和操作均已就绪，已恢复 API 控制。':'终局核查恢复完成，操作组已就绪并恢复 API 控制。'):
      '交接完成，战术和操作已接管，交流继续接收游戏信息。');
    const execution=this.currentExecution();
    if(execution?.dispatchRequested&&!execution.dispatched){
      const delivery=this.dispatchExecution(execution);
      if((checkpointHandoff||playerMenuHandoff)&&execution.executor==='tactics'){
        // The player's instruction still goes to its chosen recipient. Its
        // delivery receipt must not hold Operator's completed readiness call.
        delivery.then(result=>{
          if(result.status==='failed'&&this.currentExecution(execution.id))
            this.notify('操作已恢复，给战术组的玩家指令投递失败：'+result.reason);
        }).catch(error=>{if(this.currentExecution(execution.id))
          this.notify('操作已恢复，给战术组的玩家指令无法确认：'+error.message);});
        return {status:'playing',...this.status()};
      }
      const dispatched=await delivery;
      if(dispatched.status!=='player_command_dispatched')return dispatched;
    }
    return {status:'playing',...this.status()};
  }
  async nativePhase(observation){
    this.active();if(this.phase!=='playing'||observation?.available!==true||observation.fresh!==true||
      observation.phase!=='victory_visible'||observation.run_ref!==this.runRef||!this.sameRun(observation)||
      !Number.isSafeInteger(observation.sequence)||observation.sequence<=this.phaseSequence)return bad('unverified_or_stale_native_phase');
    return this.confirmNativeVictory(observation);
  }
  async confirmNativeVictory(observation){
    this.outcomeRecovery=null;this.outcomeHandoffSource=null;
    this.invalidate();this.phaseSequence=observation.sequence;this.phase='victory_stopping';
    const stopping=this.operationToken();
    await this.stamp('victory_stopping',{sequence:observation.sequence});
    if(this.stopped||!this.current(stopping,['victory_stopping']))return bad('superseded_victory');
    this.generation=randomUUID();const token=this.operationToken();
    await this.game.hold({run_ref:this.runRef,generation:this.generation});
    if(!this.current(token,['victory_stopping']))return bad('superseded_victory');
    const cleanup=await this.releaseCu({phase:'victory_wait',episodeId:this.episodeId,reason:'visible_victory_wait'});
    if(!this.current(token,['victory_stopping']))return bad('superseded_victory');
    if(cleanup.state!=='released'||cleanup.admission!==false)return this.fault('victory_cu_release_unconfirmed');
    this.phase='victory_wait';await this.stamp('visible_victory_wait');
    if(!this.current(token,['victory_wait']))return bad('superseded_victory');
    this.signalTerminalExperience('victory');
    return {status:'waiting_for_player',...this.status()};
  }
  fault(reason,observation=null){
    this.playerMenu=null;
    if(this.stopped)return Promise.resolve(bad('session_stopped'));
    if(this.phase==='fault'&&this.faultInFlight)return this.faultInFlight;
    // Tips gates are UI state, never an owner. Any fault clears stale flags so a
    // later handoff cannot wait for a Tips window that no longer exists.
    this.hasTips=false;this.tipsVisible=false;this.tipsCloseAuthorized=false;
    // A manual takeover is a hard owner lock. A role disconnect or observation
    // failure must not pause/release the human's game, overwrite the takeover
    // phase, or invalidate exitHumanTakeoverFromUi. Record a diagnostic only.
    if(this.phase==='human_takeover'){
      let diagnostic;
      try{diagnostic=Promise.resolve(this.stamp('human_takeover_fault_preserved',{reason,
        ...(observation?{observation}:{})}));}catch{diagnostic=Promise.resolve();}
      return diagnostic.catch(()=>{}).then(()=>({status:'reported',reason,
        session:this.status(),player_control_preserved:true,human_takeover_preserved:true}));
    }
    // An automatic role/observation failure cannot revoke an explicit player
    // takeover. Keep the real failure available without changing the owner.
    if(['player_control','returning_to_api'].includes(this.phase)){
      return Promise.resolve({status:'reported',reason,session:this.status(),player_control_preserved:true});
    }
    this.invalidate();this.waitingStage=null;this.phase='fault';this.faultReason=reason;
    this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
    const token=this.operationToken();
    const current=()=>!this.stopped&&this.current(token,['fault']);
    const task=Promise.resolve().then(async()=>{let protection;
      if(!current())return bad(this.stopped?'session_stopped':'superseded_fault');
      try{protection=await this.game.protect({run_ref:this.runRef,generation:this.generation,reason});}
      catch{protection={pause_confirmed:false,reason:'api_protection_unavailable'};}
      if(!current())return bad(this.stopped?'session_stopped':'superseded_fault');
      let cleanup;try{cleanup=await this.releaseCu({phase:'fault',episodeId:this.episodeId,reason:'role_fault'});}
      catch{cleanup={state:'cleanup_failed'};}
      if(!current())return bad(this.stopped?'session_stopped':'superseded_fault');
      this.notify((protection.pause_confirmed===true?'故障保护已暂停游戏。':'发生故障，暂停未确认。')+
        (reason.includes('cu_release_unconfirmed')||cleanup.state!=='released'||cleanup.admission!==false?
          '屏幕控制资源退出尚未确认，已阻止继续。':'')+
        '自动游戏动作已停止。你可以明确指定交流接手CU、后续处理或停止任务。');
      await this.stamp('fault_protection',{reason,protection,cu_cleanup:cleanup,
        ...(observation?{observation}:{} )});return {status:'protected',reason,protection,...this.status()};
    });
    this.faultTask=task;this.faultInFlight=task;
    task.finally(()=>{if(this.faultInFlight===task)this.faultInFlight=null;}).catch(()=>{});
    this.onFault?.(reason);
    return task;
  }
  canRetryBinding(){
    const execution=this.currentExecution();
    const authorizedBriefing=this.startedEpisodeId===this.episodeId&&this.briefingStarted===true&&nonempty(this.briefing);
    const boundLoadedScene=execution&&this.observedExecution(execution)&&
      ['gameplay','tips','game_menu'].includes(this.observedGame.scene)&&
      (!this.briefingStarted||this.startedEpisodeId===this.episodeId);
    return !!(!this.stopped&&this.phase==='fault'&&!this.runRef&&typeof this.hasTips==='boolean'&&
      (authorizedBriefing||boundLoadedScene)&&
      (this.faultReason??this.lastBoundary?.reason)==='native_game_preparation_unconfirmed'&&
      ['tactics','operator'].every(role=>{const state=this.roles(role);return state?.threadId&&!state.unavailable&&!state.preparing;}));
  }
  retryBinding(prepare,{onHandoff=null}={}){
    if(this.bindingRetryTask)return this.bindingRetryTask;
    if(!this.canRetryBinding()||typeof prepare!=='function')return Promise.resolve(bad('no_verified_uninstalled_binding_fault'));
    const faultToken=this.operationToken(),execution=this.currentExecution();
    const sourceCurrent=()=>!execution||this.currentExecution(execution.id)===execution;
    const retryTask=(async()=>{
      if(this.faultTask)await this.faultTask;
      if(this.stopped||!sourceCurrent()||!this.current(faultToken,['fault'])||!this.canRetryBinding())return bad('superseded_binding_retry');
      const cleanup=this.lastBoundary?.cu_cleanup;
      if(this.lastBoundary?.event!=='fault_protection'||cleanup?.state!=='released'||cleanup.admission!==false)
        return bad('binding_retry_cu_release_unconfirmed');
      const proof=await prepare();
      if(this.stopped||!sourceCurrent()||!this.current(faultToken,['fault'])||!this.canRetryBinding())return bad('superseded_binding_retry');
      if(proof?.status!=='no_install_verified'||proof.retry_permitted!==true)return bad('binding_retry_no_install_unconfirmed');
      if(execution){delete execution.bindingFailure;execution.apiRequested=true;this.playerControl=null;}
      this.onBindingRetryHandoff=onHandoff;
      this.invalidate();this.phase='binding';this.faultTask=null;this.faultReason=null;
      const token=this.operationToken();
      const valid=()=>!this.stopped&&sourceCurrent()&&this.current(token,['binding']);
      await this.stamp('no_install_binding_retry_authorized',{old_run_root:proof.old_run_root,proof_path:proof.proof_path});
      if(!valid())return bad('superseded_binding_retry');
      try{
        this.bindingTask=Promise.resolve().then(()=>{
          if(!valid())throw new Error('game_preparation_superseded');return this.onLoad({guard:valid,
            ...this.executionPublic(execution),episode_id:this.episodeId,observed_scene:this.observedGame?.scene});});
        await this.bindingTask;
        if(!valid())return bad('superseded_binding_retry');
        return this.bindHandoff(token,execution?.source??null);
      }catch(error){if(this.stopped)return bad('session_stopped');
        if(!valid())return bad('superseded_binding_retry');
        return this.fault(error.message);}
    })();
    this.bindingRetryTask=retryTask;
    retryTask.finally(()=>{if(this.bindingRetryTask===retryTask)this.bindingRetryTask=null;}).catch(()=>{});
    return retryTask;
  }
  async recover(playerSource=null){
    this.active();if(this.phase!=='fault')return bad('no_active_fault');
    if(['tactics','operator'].some(role=>!this.roles(role)?.threadId||this.roles(role).unavailable||this.roles(role).preparing))return bad('role_repair_not_verified');
    const token=this.operationToken();
    const valid=()=>!this.stopped&&(!playerSource||this.currentPlayerSource(playerSource))&&this.current(token,['fault']);
    if(this.faultInFlight){
      await this.faultInFlight;
      if(!valid())return bad(this.stopped?'session_stopped':'superseded_fault_recovery');
    }
    const health=await this.game.health({guard:valid});
    if(playerSource&&!this.currentPlayerSource(playerSource))return bad('superseded_player_command');
    if(!this.current(token,['fault']))return bad('superseded_fault_recovery');
    if(!this.validHealth(health)||!this.sameRun(health))return bad('repair_health_unconfirmed');
    this.faultTask=null;await this.requestReady('recovery',playerSource);return {status:'awaiting_role_readiness',...this.status()};
  }
  stop(){this.playerMenu=null;this.invalidate();this.stopped=true;this.waitingStage=null;this.phase='stopped';
    this.outcomeProbe=null;this.outcomeRecovery=null;this.outcomeHandoffSource=null;this.outcomeReprobeAttempts=0;
    this.defeatRecovery=null;this.tacticalLoadPending=null;
    if(this.experienceFinalize&&['started','draining'].includes(this.experienceFinalize.status)){
      this.experienceFinalize.status='stopped';this.experienceFinalize.reason='session_stopped';
    }
    this.clearPendingOpeningDialogues();this.tipsVisible=false;this.hasTips=false;this.tipsCloseAuthorized=false;}
}

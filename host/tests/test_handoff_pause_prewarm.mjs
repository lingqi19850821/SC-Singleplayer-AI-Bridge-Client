import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionSupervisor} from '../session_supervisor.mjs';

const settle=async(turns=4)=>{for(let index=0;index<turns;index++)await new Promise(resolve=>setImmediate(resolve));};

function makeHarness({tips=false}={}){
  const runRef='run:handoff-fixture';
  const session={pid:123,process_creation:'123456789012345678',epoch:1};
  const captureGeneration=7;
  const trace=[],boundaries=[],deliveries={interaction:[],tactics:[],operator:[]},deliveryMoments=[];
  let paused=tips,menuOpen=false,handoffPauseOwned=false;
  let cuImage=0;
  const health=()=>({status:'healthy',run_ref:runRef,session:{...session},
    capture_generation:captureGeneration,control:paused?'paused':'player',paused,menu_open:menuOpen,
    handoff_pause_owned:handoffPauseOwned,api_healthy:true,capture_healthy:true,
    startup_complete:true,information_pending:false,role_protection_blocked:false});
  const game={
    async health(){return health();},
    async hold({generation}={}){
      trace.push(['hold',generation,paused,menuOpen,handoffPauseOwned]);
      if(!paused&&!menuOpen){
        paused=true;menuOpen=true;handoffPauseOwned=true;
      }
      return {status:'held',paused,menu_open:menuOpen,handoff_pause_owned:handoffPauseOwned};
    },
    async release({generation}={}){
      trace.push(['release',generation,paused,menuOpen,handoffPauseOwned]);
      if(handoffPauseOwned){paused=false;menuOpen=false;handoffPauseOwned=false;}
      return {status:'released',gameplay_allowed:true,paused,menu_open:menuOpen,
        handoff_pause_owned:handoffPauseOwned};
    },
    async observePlayerControl({generation}={}){
      trace.push(['observe_player_control',generation,paused,menuOpen]);
      return {...health(),status:'observed',generation,player_control_owned:true,
        handoff_held:true,actions_armed:false,gameplay_allowed:false};
    },
    async briefing(){trace.push(['briefing']);},
    async resume(){trace.push(['resume']);},
    async recover(){throw new Error('recover must not run in this fixture');},
    async protect(){trace.push(['protect']);return {pause_confirmed:false};},
  };
  const cu={
    generation:0,episodeId:null,state:'released',admission:false,lastImageReceipt:null,
    async enable({episodeId,phase}){
      this.episodeId=episodeId;this.phase=phase;this.generation+=1;
      this.state='ready';this.admission=true;this.lastImageReceipt=null;
      trace.push(['cu_enable',phase,this.generation]);
      return this.status();
    },
    async release({reason}={}){
      trace.push(['cu_release',reason]);
      this.state='released';this.admission=false;
      return this.status();
    },
    async status(){
      return {generation:this.generation,episodeId:this.episodeId,phase:this.phase,
        state:this.state,admission:this.admission,lastImageReceipt:this.lastImageReceipt};
    },
  };
  const supervisor=new SessionSupervisor({
    cu,game,clock:()=>1000,
    onLoad:async()=>{trace.push(['on_load']);},
    deliver:async(role,messages,{guard}={})=>{
      if(guard&&!guard())return {status:'superseded'};
      const rows=structuredClone(messages);
      for(const row of rows){
        deliveries[role].push(row);
        deliveryMoments.push({role,type:row.type,authorization:row.authorization??null,
          paused,menu_open:menuOpen,handoff_pause_owned:handoffPauseOwned});
      }
      return {status:'accepted'};
    },
    notify(){},record:async(type,data)=>{boundaries.push({type,data});},
    roles:role=>({threadId:'thread:'+role,unavailable:false,preparing:false}),
  });
  function armCu(){
    cu.generation=1;cu.episodeId=supervisor.episodeId;cu.state='ready';cu.admission=true;
    supervisor.cuGeneration=cu.generation;
  }
  function freshReceipt(label){
    cu.lastImageReceipt={id:label+'-'+(++cuImage),generation:cu.generation,has_image:true};
    return cu.lastImageReceipt;
  }
  function readiness(role){
    return deliveries[role].filter(row=>row.type==='session_readiness_request');
  }
  function readyArgs(challenge){
    return {challenge_id:challenge.id,generation:challenge.generation,
      run_ref:challenge.run,ready:true};
  }
  return {supervisor,game,cu,runRef,health,armCu,freshReceipt,readiness,readyArgs,
    trace,boundaries,deliveries,deliveryMoments,
    get paused(){return paused;},set paused(value){paused=value;},
    get menuOpen(){return menuOpen;},set menuOpen(value){menuOpen=value;},
    get handoffPauseOwned(){return handoffPauseOwned;}};
}

function loadExecution(supervisor,id='exec-load'){
  const source={kind:'load_save',id:'cmd-'+id,message:'load the fixture save',
    episodeId:supervisor.episodeId,executionRevision:supervisor.playerExecutionRevision,goalVersion:0,
    consumed:false};
  return {id,source,task_text:'load the fixture save',goal_effect:'preserve',notify_roles:[],
    notification_text:'',allow_start:false,lifecycle_action:'load_save',initialControl:'computer_use',
    executor:'interaction',apiRequested:false,dispatchRequested:false,dispatched:false};
}

async function loadGame(h){
  const s=h.supervisor;
  h.armCu();
  const execution=loadExecution(s);
  s.execution=execution;
  s.phase='player_control';
  s.runRef=h.runRef;
  s.health=h.health();
  s.playerControl={control:'computer_use',executor:'interaction',execution_id:execution.id,ready:true};
  s.observedGame={episodeId:s.episodeId,scene:'gameplay',executionId:execution.id,
    cuGeneration:h.cu.generation,observationId:'loaded-image'};
  s.cuGeneration=h.cu.generation;
  const receipt=h.freshReceipt('loaded');
  const observed=await s.observation('interaction',{event:'game_loaded',execution_id:execution.id,
    scene:'gameplay',observation_id:receipt.id,cu_generation:receipt.generation,input_confirmed:true});
  await settle();
  assert.equal(observed.status,'awaiting_role_readiness',JSON.stringify(observed));
  assert.equal(h.trace.filter(row=>row[0]==='on_load').length,1,'game_loaded starts onLoad immediately');
  assert.equal(h.trace.filter(row=>row[0]==='hold').length,1,'game_loaded immediately holds the native pause');
  assert.equal(h.paused,true);
  assert.equal(h.handoffPauseOwned,true);
  assert.equal(h.readiness('operator').length,1,'the only readiness challenge is issued now');
  assert.equal(h.readiness('tactics').length,0,'checkpoint load prepares Operator only');
  assert.deepEqual(s.challenge.requiredRoles,['operator']);
  assert.equal(execution.apiRequested,false);
  return {execution,observed};
}

test('load game_loaded immediately holds pause; Operator ready before control=api reuses one challenge',async()=>{
  const h=makeHarness();
  const s=h.supervisor;
  const {execution}=await loadGame(h);
  const challenge=s.challenge;

  const early=await s.ready('operator',h.readyArgs(challenge));
  assert.equal(early.status,'ready',JSON.stringify(early));
  assert.equal(s.phase,'handoff_ready');
  assert.equal(h.deliveries.interaction.some(row=>row.authorization==='roles_ready_cu_retained'),true);
  assert.equal(h.trace.filter(row=>row[0]==='release').length,0,'CU is retained before API takeover');
  assert.equal(h.readiness('operator').length,1);

  const continued=await s.executePlayerCommand('interaction',{
    command_request_id:execution.source.id,source_text:execution.source.message,decision:'execute',
    control:'api',executor:'tactics',execution_id:execution.id});
  await settle();
  assert.equal(continued.status,'player_command_dispatched',JSON.stringify(continued));
  assert.equal(s.phase,'playing');
  assert.equal(h.readiness('operator').length,1,'control=api must not mint a second challenge');
  assert.equal(h.trace.filter(row=>row[0]==='hold').length,1,'the same generation binds once');
  assert.equal(h.trace.filter(row=>row[0]==='release').length,1);
  assert.equal(h.deliveries.tactics.filter(row=>row.type==='player_command').length,1);
  assert.equal(h.handoffPauseOwned,false);
  assert.equal(h.paused,false);
  assert.equal(h.menuOpen,false);
});

test('load control=api before Operator ready reuses challenge and still dispatches once',async()=>{
  const h=makeHarness();
  const s=h.supervisor;
  const {execution}=await loadGame(h);
  const challenge=s.challenge;

  const continued=await s.executePlayerCommand('interaction',{
    command_request_id:execution.source.id,source_text:execution.source.message,decision:'execute',
    control:'api',executor:'tactics',execution_id:execution.id});
  await settle();
  assert.equal(continued.status,'player_command_dispatched',JSON.stringify(continued));
  assert.equal(s.phase,'handoff_ready','still waits for the same Operator challenge');
  assert.equal(h.paused,true,'the owned pause stays held through readiness');
  assert.equal(h.readiness('operator').length,1);
  assert.equal(h.trace.filter(row=>row[0]==='hold').length,1);
  assert.equal(h.deliveries.tactics.filter(row=>row.type==='player_command').length,1);

  const readyResult=await s.ready('operator',h.readyArgs(challenge));
  assert.equal(readyResult.status,'ready',JSON.stringify(readyResult));
  assert.equal(s.phase,'playing');
  assert.equal(h.trace.filter(row=>row[0]==='release').length,1);
  assert.equal(h.readiness('operator').length,1,'the challenge is reused, never reissued');
  assert.equal(h.deliveries.tactics.filter(row=>row.type==='player_command').length,1,
    'the player command is dispatched exactly once');
  assert.equal(h.handoffPauseOwned,false);
  assert.equal(h.paused,false);
});

test('tactical save completion returns to a paused API handoff before operator readiness',async()=>{
  const h=makeHarness();
  const s=h.supervisor;
  h.armCu();
  const source={kind:'tactical_checkpoint',id:'req-save',message:'save checkpoint',
    episodeId:s.episodeId,executionRevision:s.playerExecutionRevision,goalVersion:0};
  const execution={id:'exec-save',source,task_text:'save checkpoint',goal_effect:'preserve',
    notify_roles:[],notification_text:'',allow_start:false,lifecycle_action:'none',
    initialControl:'computer_use',executor:'interaction',apiRequested:false,dispatchRequested:false,
    dispatched:false,tactical_action:'save',tactical_save_name:'slot-one'};
  s.execution=execution;
  s.phase='player_control';
  s.runRef=h.runRef;
  s.health=h.health();
  s.playerControl={control:'computer_use',executor:'interaction',execution_id:execution.id,ready:true};
  s.observedGame={episodeId:s.episodeId,executionId:execution.id,scene:'gameplay'};
  s.tacticalCheckpoint={action:'save',execution_id:execution.id,
    request_message_id:source.id,save_name:'slot-one'};

  const completed=await s.completeTacticalSave({execution_id:execution.id,save_name:'slot-one.sng'});
  await settle();
  assert.equal(completed.save_confirmed,true,JSON.stringify(completed));
  assert.equal(completed.status,'awaiting_role_readiness',JSON.stringify(completed));
  assert.ok(h.trace.some(row=>row[0]==='observe_player_control'));
  assert.ok(h.trace.some(row=>row[0]==='hold'),'the API return must acquire the pause');
  const moment=h.deliveryMoments.find(row=>row.type==='session_readiness_request'&&row.role==='operator');
  assert.ok(moment,'Operator readiness was requested');
  assert.equal(moment.paused,true,'Operator never waits while the game runs');
  assert.equal(moment.menu_open,true);
  assert.equal(moment.handoff_pause_owned,true);
  assert.equal(h.paused,true);

  const challenge=s.challenge;
  assert.deepEqual(challenge.requiredRoles,['operator']);
  const readyResult=await s.ready('operator',h.readyArgs(challenge));
  assert.equal(readyResult.status,'ready',JSON.stringify(readyResult));
  assert.equal(s.phase,'playing');
  assert.equal(h.trace.filter(row=>row[0]==='release').length,1);
  assert.equal(h.paused,false);
  assert.equal(h.handoffPauseOwned,false);
});

test('an unpaused opening script retains the ready challenge and releases once control returns',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=makeHarness();
  const supervisor=h.supervisor;
  let scriptRunning=true;
  h.game.health=async()=>({...h.health(),control:scriptRunning?'script':'player'});
  h.game.hold=async()=>({status:'held',paused:false,menu_open:false,handoff_pause_owned:false});
  h.armCu();
  supervisor.phase='binding';
  await supervisor.bindHandoff(supervisor.operationToken());
  const challenge=supervisor.challenge;
  for(const role of challenge.requiredRoles){
    assert.equal((await supervisor.ready(role,h.readyArgs(challenge))).status,'ready');
  }
  assert.equal(supervisor.phase,'handoff_ready');
  assert.equal(supervisor.actionsAllowed,false);
  assert.equal(h.trace.some(row=>row[0]==='release'),false);
  assert.ok(supervisor.handoffScriptRetryTimer);
  scriptRunning=false;
  t.mock.timers.tick(supervisor.handoffScriptRetryIntervalMs);
  await settle();
  assert.equal(supervisor.phase,'playing');
  assert.equal(supervisor.actionsAllowed,true);
  assert.equal(h.trace.filter(row=>row[0]==='release').length,1);
  assert.equal(h.readiness('operator').length,1);
});

test('startup Tips stays paused until both roles prewarm and ready',async()=>{
  const h=makeHarness({tips:true});
  const s=h.supervisor;
  h.armCu();
  s.phase='binding';
  s.hasTips=true;
  s.tipsVisible=true;

  const bound=await s.bindHandoff(s.operationToken());
  await settle();
  assert.equal(bound.status,'awaiting_role_readiness',JSON.stringify(bound));
  assert.equal(s.phase,'handoff_ready');
  assert.equal(s.tipsCloseAuthorized,false,'Tips close must stay unauthorized');
  assert.equal(h.deliveries.interaction.some(row=>row.authorization==='tips_close_after_roles_ready'),false);
  assert.equal(h.trace.some(row=>row[0]==='hold'),true);
  assert.equal(h.paused,true,'Tips remains the native pause');
  assert.equal(h.menuOpen,false,'the host must not open or close a Menu over Tips');
  assert.equal(h.readiness('tactics').length,1);
  assert.equal(h.readiness('operator').length,1);
  assert.equal(h.deliveryMoments.find(row=>row.type==='session_readiness_request')?.paused,true);

  const tacticsChallenge=s.challenge;
  const tacticsReady=await s.ready('tactics',h.readyArgs(tacticsChallenge));
  assert.equal(tacticsReady.status,'ready');
  assert.equal(s.tipsCloseAuthorized,false,'one role alone cannot authorize Tips OK');
  assert.equal(h.deliveries.interaction.some(row=>row.authorization==='tips_close_after_roles_ready'),false);

  const operatorReady=await s.ready('operator',h.readyArgs(tacticsChallenge));
  assert.equal(operatorReady.status,'ready',JSON.stringify(operatorReady));
  assert.equal(s.phase,'awaiting_tips_close');
  assert.equal(s.tipsCloseAuthorized,true);
  const authorization=h.deliveries.interaction.find(row=>row.authorization==='tips_close_after_roles_ready');
  assert.ok(authorization,'Tips OK is authorized only after both roles ready');
  assert.equal(h.deliveryMoments.find(row=>row.authorization==='tips_close_after_roles_ready')?.paused,true);
  assert.equal(h.trace.some(row=>row[0]==='release'),false,'Tips is not dismissed by the host');

  h.paused=false;h.menuOpen=false;
  const receipt=h.freshReceipt('tips-dismissed');
  const dismissed=await s.observation('interaction',{event:'tips_dismissed',
    observation_id:receipt.id,cu_generation:receipt.generation,input_confirmed:true});
  assert.equal(dismissed.status,'playing',JSON.stringify(dismissed));
  assert.equal(s.phase,'playing');
  assert.equal(s.actionsAllowed,true);
  assert.equal(s.tipsCloseAuthorized,false);
  assert.equal(h.trace.filter(row=>row[0]==='release').length,1);
  assert.equal(h.paused,false);
});

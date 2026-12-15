import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SessionSupervisor} from '../session_supervisor.mjs';

function deferred(){
  let resolve;
  const promise=new Promise(done=>{resolve=done;});
  return {promise,resolve};
}

function fixture({phase='playing',runRef='run:old',activeWorker=false,compaction=false,
  endEpisode,releaseHook,enableHook,deliverHook}={}){
  const trace=[];
  const grants=[];
  let cuState={state:'ready',admission:true,generation:1};
  const supervisor=new SessionSupervisor({
    cu:{
      status:async()=>cuState,
      release:async args=>{
        trace.push(['cu_release',args]);
        await releaseHook?.(args);
        cuState={...cuState,state:'released',admission:false};
        return cuState;
      },
      enable:async args=>{
        trace.push(['cu_enable',args]);
        await enableHook?.(args);
        cuState={...cuState,state:'ready',admission:true,generation:cuState.generation+1,episodeId:args.episodeId};
        return cuState;
      },
    },
    game:{
      operatorCompactionActive:()=>compaction,
      reserveTacticalCheckpoint:action=>{
        trace.push(['reserve',action]);
        return action==='load'||!compaction;
      },
      endEpisode:async args=>{
        trace.push(['end_episode',args]);
        return endEpisode?endEpisode(args):{native_cleanup_verified:true,worker_exit_verified:true};
      },
    },
    hasActiveWorker:()=>activeWorker,
    record:async (type,row)=>trace.push([type,row]),
    notify:()=>{},
    roles:()=>({threadId:'test-thread'}),
    deliver:async (role,rows,{guard}={})=>{
      assert.equal(guard?.(),true);
      for(const row of rows){
        trace.push(['grant',row.authorization]);
        grants.push({role,row});
      }
      return deliverHook?.(role,rows)??{status:'accepted'};
    },
  });
  Object.assign(supervisor,{phase,runRef,cuGeneration:1,actionsAllowed:phase==='playing'});
  cuState.episodeId=supervisor.episodeId;
  const request=(name='slot-one',id='tactical-request')=>supervisor.startTacticalLoad({
    request_message_id:id,save_name:name,profile_name:'Nova',
  });
  const events=()=>trace.filter(([type])=>type!=='session_boundary').map(([type])=>type);
  return {supervisor,trace,grants,request,events,cuState:()=>cuState};
}

test('cold and mid-briefing tactical loads open a fresh, exact Interaction menu grant',async()=>{
  for(const phase of ['menu','briefing','briefing_wait','prestart_ready','awaiting_start','loading']){
    const h=fixture({phase,runRef:null});
    const previousEpisode=h.supervisor.episodeId;
    h.supervisor.briefingStarted=true;
    h.supervisor.tipsVisible=true;
    const result=await h.request();
    assert.equal(result.status,'control_authorized',phase);
    assert.notEqual(h.supervisor.episodeId,previousEpisode,phase);
    assert.equal(h.supervisor.briefingStarted,false,phase);
    assert.equal(h.supervisor.tipsVisible,false,phase);
    assert.equal(h.supervisor.actionsAllowed,false,phase);
    assert.deepEqual(h.events(),['reserve','cu_release','cu_enable','grant'],phase);
    const [{role,row}]=h.grants;
    assert.equal(role,'interaction',phase);
    assert.equal(row.authorization,'load_save_navigation',phase);
    assert.equal(row.cu_generation,2,phase);
    assert.equal(row.save_name,'slot-one',phase);
    assert.equal(row.profile_name,'Nova',phase);
    assert.equal(row.execution_id,result.execution_id,phase);
    assert.match(row.instruction,/Load Saved/);
    assert.match(row.instruction,/Game Menu/);
  }
});

test('live phases can load while Operator compacts and after an explicit Interaction pause',async()=>{
  for(const phase of ['playing','outcome_probe','awaiting_outcome','outcome_pause_wait','victory_wait','fault',
    'cleanup_blocked','binding','awaiting_tips_close','releasing_cu','returning_to_api','player_control']){
    const h=fixture({phase,compaction:true});
    const old=h.supervisor.tacticalSource('old-execution','pause');
    h.supervisor.execution={id:'old-execution',source:old};
    h.supervisor.playerControl={execution_id:'old-execution',control:'computer_use',ready:true};
    h.supervisor.tacticalCheckpoint={action:'save',execution_id:'old-execution'};
    const result=await h.request();
    assert.equal(result.status,'control_authorized',phase);
    assert.equal(h.supervisor.currentExecution('old-execution'),null,phase);
    assert.equal(h.supervisor.tacticalCheckpoint,null,phase);
    assert.equal(h.supervisor.lastTacticalSaveAt,null,phase);
    assert.deepEqual(h.events(),['reserve','cu_release','end_episode','cu_enable','grant'],phase);
    assert.equal(h.trace.find(([type])=>type==='end_episode')[1].preserveMissionCheckpoints,true,phase);
  }
});

test('a worker with missing cleanup proof never grants CU, including from cleanup_blocked',async()=>{
  const h=fixture({phase:'cleanup_blocked',runRef:null,activeWorker:true,endEpisode:()=>({
    native_cleanup_verified:false,worker_exit_verified:true,reason:'original_cleanup_unconfirmed',
  })});
  const previousEpisode=h.supervisor.episodeId;
  const result=await h.request();
  assert.equal(result.status,'failed');
  assert.equal(result.reason,'original_cleanup_unconfirmed');
  assert.equal(h.supervisor.phase,'cleanup_blocked');
  assert.equal(h.supervisor.episodeId,previousEpisode);
  assert.deepEqual(h.events(),['reserve','cu_release','end_episode']);
  assert.equal(h.cuState().admission,false);
});

test('a failed authorization delivery closes the new CU generation',async()=>{
  const h=fixture({deliverHook:()=>({status:'superseded'})});
  const result=await h.request();
  assert.equal(result.status,'failed');
  assert.equal(result.reason,'load_save_navigation_not_delivered');
  assert.equal(h.supervisor.phase,'cleanup_blocked');
  assert.equal(h.cuState().admission,false);
  assert.deepEqual(h.events(),['reserve','cu_release','end_episode','cu_enable','grant','cu_release']);
});

test('physical human ownership queues the load until the human gives control back',async()=>{
  const h=fixture({phase:'human_takeover',runRef:null});
  const waiting=await h.request();
  assert.equal(waiting.status,'waiting_for_human_control_release');
  assert.equal(h.supervisor.phase,'human_takeover');
  assert.deepEqual(h.events(),[]);
  const exit=await h.supervisor.exitHumanTakeoverFromUi();
  assert.equal(exit.status,'accepted');
  assert.equal(exit.tactical_load.execution_id,waiting.execution_id);
  assert.equal(exit.tactical_load.status,'control_authorized');
  assert.deepEqual(h.grants.map(({row})=>row.authorization),['load_save_navigation']);
});

test('a repeated target only receives one CU grant',async()=>{
  const cleanup=deferred();
  const h=fixture({endEpisode:()=>cleanup.promise});
  const first=h.request();
  const duplicate=await h.request('SLOT-ONE','second-request');
  assert.equal(duplicate.status,'already_active');
  cleanup.resolve({native_cleanup_verified:true,worker_exit_verified:true});
  const result=await first;
  const after=await h.request('slot-one','third-request');
  assert.equal(after.status,'already_active');
  assert.equal(duplicate.execution_id,result.execution_id);
  assert.equal(after.execution_id,result.execution_id);
  assert.equal(h.grants.length,1);
});

test('Stop cancels a load before a delayed cleanup can authorize CU',async()=>{
  const cleanup=deferred();
  const entered=deferred();
  const h=fixture({endEpisode:()=>{entered.resolve();return cleanup.promise;}});
  const pending=h.request();
  await entered.promise;
  h.supervisor.stop();
  cleanup.resolve({native_cleanup_verified:true,worker_exit_verified:true});
  const result=await pending;
  assert.equal(result.status,'rejected');
  assert.equal(h.supervisor.phase,'stopped');
  assert.equal((await h.request()).reason,'session_stopped');
  assert.deepEqual(h.events(),['reserve','cu_release','end_episode']);
});

test('Stop revokes a late CU enable without delivering its menu grant',async()=>{
  const enabled=deferred();
  const entered=deferred();
  const h=fixture({enableHook:()=>{entered.resolve();return enabled.promise;}});
  const pending=h.request();
  await entered.promise;
  h.supervisor.stop();
  enabled.resolve();
  const result=await pending;
  assert.equal(result.status,'rejected');
  assert.equal(h.supervisor.phase,'stopped');
  assert.equal(h.cuState().admission,false);
  assert.equal(h.grants.length,0);
  assert.deepEqual(h.events(),['reserve','cu_release','end_episode','cu_enable','cu_release']);
});

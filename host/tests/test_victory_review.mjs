import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionSupervisor} from '../session_supervisor.mjs';
import {ThreeRoleClient} from '../coordinator.mjs';

const roles=['interaction','operator','tactics'];
const released={state:'released',admission:false};
const retired={native_cleanup_verified:true,worker_exit_verified:true,next_episode_prepared:true};

async function victory({client,cleanup=retired}={}){
  const notices=[],ended=[],enabled=[],messages=[];
  let signal;
  const session=new SessionSupervisor({
    cu:{async status(){return released;},async release(){return released;},
      async enable(args){enabled.push(args);return {state:'ready',admission:true,generation:4};}},
    game:{async hold(){},async endEpisode(args){assert.ok(args.guard());ended.push(args.reason);return cleanup;}},
    notify:message=>notices.push(message),roles:()=>({}),
    async deliver(role,[message],{guard}){assert.ok(guard());messages.push({role,message});},
    onExperienceFinalize:request=>{signal=request;client?.startExperienceFinalize(request);},
  });
  session.phase='playing';session.runRef='campaign-run';
  if(client){client.session=session;client.runRef=session.runRef;}
  session.health={run_ref:session.runRef,capture_generation:23,session:{pid:33,process_creation:'36000',epoch:1}};
  const result=await session.nativePhase({...session.health,available:true,fresh:true,phase:'victory_visible',sequence:42});
  assert.equal(result.status,'waiting_for_player');
  assert.equal(result.next_mission_ready,false);
  assert.deepEqual(notices,[],'only the coordinator announces victory and review progress');
  function receipt(){
    return {...signal,status:'completed',timed_out:false,partial:false,all_completed:true,pending_writes:0,
      roles:Object.fromEntries(roles.map(role=>[role,{status:'completed',done:true,turn_status:'completed',
        written:role==='operator'?1:0,failed_writes:0,unknown_writes:0}]))};
  }
  return {session,ended,enabled,messages,receipt,complete:()=>session.setExperienceFinalizeCompleted(receipt())};
}

function command(s,overrides={}){
  return {command_request_id:s.playerCommandRequest().command_request_id,source_text:s.playerCommand.message,
    decision:'execute',control:'computer_use',executor:'interaction',task_text:'进入下一关',lifecycle_action:'continue_episode',...overrides};
}
function intent(s){
  return {intent_request_id:s.playerIntentRequest().intent_request_id,source_text:s.playerIntent.message,
    decision:'continue_after_cleanup'};
}

test('no role threads can fail synchronously during the victory signal without a second navigation prompt',async()=>{
  const client=new ThreeRoleClient({rpc:{},store:{async append(){}}});
  const notices=[];
  client.publishPlayerNotice=(source,text)=>notices.push({source,text});
  const {session}=await victory({client});
  const review=await client.experienceFinalize.done;
  assert.equal(review.all_completed,false);
  assert.equal(session.status().next_mission_ready,false);
  assert.equal(notices.filter(n=>n.source==='experience_finalize_started').length,1);
  assert.equal(notices.filter(n=>n.source==='experience_finalize_completed').length,1);
  assert.ok(!notices.some(n=>/可以继续进入|可以?进入下一关|明确继续下一关/.test(n.text)));
});

test('only current victory receipts with three confirmed turns and no failed or unknown writes unlock navigation',async()=>{
  const {session:s,receipt,complete,ended}=await victory();
  for(const change of [{episode_id:'old'},{run_ref:'old'},{review_id:'old'},{outcome:'defeat'},
    {all_completed:false},{partial:true},{status:undefined},{status:'draining'},{pending_writes:1},
    {pending_writes:undefined},{timed_out:true},{timed_out_roles:['interaction']},{unavailable_roles:['operator']},{roles:{}}]){
    s.setExperienceFinalizeCompleted({...receipt(),...change});
    assert.equal(s.status().next_mission_ready,false);
    assert.equal((await s.continueNextFromUi()).reason,'victory_review_not_ready');
  }
  for(const role of roles)for(const change of [{status:'failed'},{turn_status:'interrupted'},{done:false},{unknown_writes:1},{failed_writes:1}]){
    const result=receipt();Object.assign(result.roles[role],change);s.setExperienceFinalizeCompleted(result);
    assert.equal(s.status().next_mission_ready,false);
  }
  complete();
  assert.equal(s.status().next_mission_ready,true);
  assert.deepEqual(ended,[]);
  s.runRef='new';
  assert.equal(s.status().next_mission_ready,false);
  s.stop();complete();
  assert.equal(s.status().next_mission_ready,false);
});

test('early consent cannot be replayed after completion through chat, a delayed intent or an execution',async()=>{
  const {session:s,ended,enabled,complete}=await victory();
  assert.equal((await s.playerMessage('继续！')).status,'victory_review_not_ready');
  assert.equal(s.playerCommandRequest(),null);
  assert.equal(s.playerIntentRequest(),null);
  await s.playerMessage('我想接着玩下一关，请处理。');
  const action=command(s),decision=intent(s);
  assert.equal((await s.executePlayerCommand('interaction',action)).reason,'victory_review_not_ready');
  assert.equal((await s.interpretPlayerIntent('interaction',decision)).reason,'victory_review_not_ready');
  complete();
  assert.equal((await s.executePlayerCommand('interaction',action)).reason,'victory_review_not_ready');
  assert.equal((await s.interpretPlayerIntent('interaction',decision)).reason,'victory_review_not_ready');
  assert.equal(await s.authorizePlayerAction('continue',{}),false);
  s.execution={id:'old',source:s.playerCommand,lifecycle_action:'continue_episode'};
  assert.equal((await s.continueEpisode(s.execution)).reason,'victory_review_not_ready');
  assert.deepEqual(ended,[]);assert.deepEqual(enabled,[]);
});

test('ordinary CU, observation and API handoff cannot replace victory wait; chat, withhold and relay still work',async()=>{
  const {session:s,ended,enabled,messages,complete}=await victory();
  for(const ready of [false,true]){
    if(ready)complete();
    assert.equal(await s.playerMessage('下一关的计划是什么？'),false);
    const observation=s.playerObservationRequest();
    assert.equal((await s.requestObservation('interaction',{event:observation.event,source_text:s.playerCommand.message,
      observation_request_id:observation.observation_request_id})).reason,'victory_wait_control_locked');
    for(const control of ['computer_use','api'])
      assert.equal((await s.executePlayerCommand('interaction',command(s,{control,lifecycle_action:'none'}))).reason,'victory_wait_control_locked');
    assert.equal((await s.interpretPlayerIntent('interaction',{...intent(s),decision:'withhold'})).status,'withheld');
    assert.equal((await s.executePlayerCommand('interaction',command(s,{decision:'withhold'}))).status,'withheld');
    await s.playerMessage('请把这个问题转达给战术组');
    const relay=command(s,{control:'none',executor:'tactics',task_text:'转达问题',lifecycle_action:'none'});
    assert.equal((await s.executePlayerCommand('interaction',relay)).status,'player_command_dispatched');
    assert.equal(messages.at(-1).role,'tactics');
    assert.equal(s.status().next_mission_ready,ready);
    assert.equal(s.phase,'victory_wait');
  }
  assert.deepEqual(ended,[]);assert.deepEqual(enabled,[]);
});

for(const entry of ['exact','ui','intent','command'])test('fresh '+entry+' consent grants just one navigation after cleanup',async()=>{
  const {session:s,ended,enabled,messages,complete}=await victory();
  const old=s.episodeId;
  complete();
  if(entry==='exact')assert.equal(await s.playerMessage('继续'),true);
  else if(entry==='ui')assert.equal((await s.continueNextFromUi()).status,'accepted');
  else{
    await s.playerMessage('请现在前往下一关，先阅读简报。');
    if(entry==='intent')assert.equal((await s.interpretPlayerIntent('interaction',intent(s))).status,'accepted');
    else assert.equal((await s.executePlayerCommand('interaction',command(s))).status,'control_authorized');
  }
  assert.deepEqual(ended,['continue_episode']);assert.deepEqual(enabled.map(item=>item.phase),['victory']);
  assert.notEqual(old,s.episodeId);assert.equal(s.phase,'navigating');assert.equal(s.runRef,null);
  assert.equal(messages[0].message.authorization,'one_next_episode_navigation');
  assert.equal(s.execution.allow_start,false);
  complete();
  assert.equal(s.status().next_mission_ready,false);
  assert.equal((await s.continueNextFromUi()).status,'rejected');
});

test('an independent load and human takeover still retire the old episode without a review grant',async()=>{
  for(const load of [false,true]){
    const {session:s,ended,enabled,complete}=await victory();
    if(load){
      await s.playerMessage('读取上一个存档');
      await s.executePlayerCommand('interaction',command(s,{lifecycle_action:'load_save',task_text:'读取上一个存档'}));
      assert.equal(s.phase,'player_control');assert.deepEqual(ended,['load_save']);
      assert.deepEqual(enabled.map(item=>item.reason),['explicit_load_save']);
    }else{
      assert.equal((await s.enterHumanTakeoverFromUi()).status,'accepted');
      assert.equal(s.phase,'human_takeover');assert.deepEqual(enabled,[]);
    }
    complete();assert.equal(s.status().next_mission_ready,false);
  }
});

test('Stop while queued or unconfirmed worker exit prevents all next-mission input',async()=>{
  const {session:s,enabled,ended,complete}=await victory();
  complete();
  let release;s.playerControlTask=new Promise(resolve=>{release=resolve;});
  const waiting=s.continueNextFromUi();s.stop();release();
  assert.equal((await waiting).status,'rejected');assert.deepEqual(ended,[]);assert.deepEqual(enabled,[]);
  const failed=await victory({cleanup:{...retired,worker_exit_verified:false}});
  failed.complete();
  assert.equal((await failed.session.continueNextFromUi()).status,'rejected');
  assert.equal(failed.session.phase,'cleanup_blocked');assert.deepEqual(failed.enabled,[]);
});

test('a late verified retirement needs fresh consent and cannot revive an unrelated null run',async()=>{
  const {session:s,enabled,complete}=await victory();
  complete();
  const run=s.runRef;s.runRef=null;
  assert.equal(s.status().next_mission_ready,false);
  s.runRef=run;
  const retiring=Promise.withResolvers(),reply=Promise.withResolvers();
  s.game.endEpisode=async({run_ref})=>{
    if(run_ref===null)return retired; // Coordinator reuses the verified episode retirement.
    retiring.resolve();return reply.promise;
  };
  const first=s.continueNextFromUi();
  await retiring.promise;
  await s.playerMessage('请转达问题');
  await s.executePlayerCommand('interaction',command(s,{control:'none',executor:'tactics',task_text:'转达问题',lifecycle_action:'none'}));
  reply.resolve(retired);
  assert.equal((await first).status,'rejected');
  assert.equal(s.phase,'victory_wait');assert.equal(s.runRef,null);assert.deepEqual(enabled,[]);
  assert.equal(s.status().next_mission_ready,true);
  assert.equal((await s.continueNextFromUi()).status,'accepted');
  assert.equal(s.phase,'navigating');assert.equal(enabled.length,1);
});

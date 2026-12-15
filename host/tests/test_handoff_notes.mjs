import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {ThreeRoleClient} from '../coordinator.mjs';

const runRef='current:1';
const runRoot=resolve('fixture-old-episode');
const apiRoot=resolve('fixture-api');
const list=(scope)=>({operation:'list',...(scope===undefined?{}:{scope})});

function fixture({knowledgeMode='official_standard',runner=null,endResult={status:'ended'}}={}){
  const endEntered=Promise.withResolvers(),endReady=Promise.withResolvers();
  const calls=[];
  let cuState={state:'released',admission:false,generation:0};
  const lifecycle={
    async status(){return cuState;},
    async enable({episodeId}){
      cuState={state:'ready',admission:true,generation:cuState.generation+1,episodeId};
      return cuState;
    },
  };
  const client=new ThreeRoleClient({root:apiRoot,sharedExperienceDir:resolve('fixture-global-notes'),
    computerUse:{lifecycle},offlineExperienceRunner:async options=>{
      calls.push(options);
      return runner?runner(options):{status:'ok',source:options.runRoot?'handoff':'offline'};
    }});
  client.knowledgeMode=knowledgeMode;
  client.captureLastEndedContext=()=>{};
  client.capturePlayerSaveBaseline=()=>{};
  client.roles.interaction={threadId:'interaction',phase:'active',async deliver(){return {status:'accepted'};}};
  const oldTransport={
    async sessionControl({phase,run_ref}){
      assert.equal(phase,'end');
      assert.equal(run_ref,runRef);
      endEntered.resolve();
      await endReady.promise;
      return endResult;
    },
    async request(){return {result:{status:'ok',source:'old_worker'}};},
  };
  client.operator={transport:oldTransport,async retireGameHost({transport}){
    assert.equal(transport,oldTransport);
    this.transport=null;
  }};
  const preparation={runRoot};
  client.nativeGamePreparation=preparation;
  client.currentGameEvidence={runRef,transport:oldTransport,preparation,
    evidence:{completion:Promise.resolve({nextCleanup:resolve('cleanup.json'),proof:{worker_exit:{}}})}};
  client.createSessionSupervisor();
  Object.assign(client.session,{phase:'playing',runRef,actionsAllowed:true});
  client.runRef=runRef;
  async function startLoad(){
    const loading=client.session.startTacticalLoad({request_message_id:'load-request',save_name:'slot'});
    await endEntered.promise;
    return {loading};
  }
  const completeLoad=async()=>{
    const {loading}=await startLoad();
    endReady.resolve();
    assert.equal((await loading).status,'control_authorized');
  };
  return {client,calls,endReady,startLoad,completeLoad};
}

test('episode and all reads use the actual retiring profile through the new CU episode',async()=>{
  const h=fixture();
  const {client}=h,oldEpisode=client.session.episodeId;
  assert.deepEqual(await client.experience('tactics',list('episode')),{status:'ok',source:'old_worker'});
  const {loading}=await h.startLoad();
  assert.deepEqual(await client.experience('tactics',{...list('episode'),cursor:9,limit:4}),
    {status:'ok',source:'handoff'});
  assert.equal(h.calls[0].root,apiRoot);
  assert.equal(h.calls[0].runRoot,runRoot);
  assert.equal(h.calls[0].runRef,runRef);
  assert.equal(h.calls[0].sharedExperienceDir,resolve('fixture-global-notes'));
  assert.deepEqual(h.calls[0].args,{operation:'list',scope:'episode',cursor:9,limit:4,role:'tactics'});

  h.endReady.resolve();
  assert.equal((await loading).status,'control_authorized');
  assert.notEqual(client.session.episodeId,oldEpisode);
  assert.equal(client.connected,false);
  assert.equal((await client.experience('operator',list())).source,'handoff');
  assert.equal(h.calls[1].role,'operator');
  assert.equal((await client.experience('interaction',list('all'))).source,'handoff');

  // A cancelled menu execution can leave the old API worker retired while the
  // same host episode waits for a new binding.
  client.session.execution=null;
  assert.equal((await client.experience('tactics',list('episode'))).source,'handoff');
  assert.equal((await client.experience('tactics',list('global'))).source,'offline');
  assert.equal((await client.experience('tactics',{operation:'record',scope:'global',content:'lesson'})).source,'offline');
  assert.ok(h.calls.slice(-2).every(call=>call.runRoot===undefined));
});

test('isolated mode keeps its captured mode and read-only selector during handoff',async()=>{
  const h=fixture({knowledgeMode:'isolated_scope'});
  await h.completeLoad();
  assert.equal((await h.client.experience('tactics',list('episode'))).source,'handoff');
  assert.equal(h.calls[0].knowledgeMode,'isolated_scope');
  assert.equal(h.calls[0].args.operation,'list');
  assert.equal(h.calls[0].runRoot,runRoot);
  assert.equal((await h.client.experience('tactics',{operation:'delete',scope:'episode',entry_id:'old'})).source,'offline');
  assert.equal(h.calls[1].runRoot,undefined);
});

test('an arriving worker with the same run_ref invalidates pending old reads',async()=>{
  const read=Promise.withResolvers(),entered=Promise.withResolvers();
  const h=fixture({runner(){entered.resolve();return read.promise;}});
  await h.completeLoad();
  const pending=h.client.experience('tactics',list('episode'));
  await entered.promise;
  h.client.operator.transport={async request(){return {result:{status:'ok',source:'new_worker'}};}};
  h.client.runRef=runRef;
  h.client.noteRunStarted(runRef);
  assert.equal((await h.client.experience('tactics',list('episode'))).source,'new_worker');
  read.resolve({status:'ok',entries:[{entry_id:'old'}]});
  assert.equal((await pending).reason,'stale_episode_notes_handoff');
});

test('an assigned replacement transport keeps handoff reads available until its run binds',async()=>{
  const read=Promise.withResolvers(),entered=Promise.withResolvers();
  const h=fixture({runner(){entered.resolve();return read.promise;}});
  await h.completeLoad();
  const pending=h.client.experience('tactics',list('episode'));
  await entered.promise;
  h.client.operator.transport={async request(){throw new Error('replacement is not ready');}};
  assert.equal(h.client.runRef,null);
  read.resolve({status:'ok',source:'handoff'});
  assert.equal((await pending).source,'handoff');
  assert.equal((await h.client.experience('tactics',list('episode'))).source,'handoff');
});

test('a rejected end restores ordinary reads from the still active old worker',async()=>{
  const read=Promise.withResolvers(),entered=Promise.withResolvers();
  const h=fixture({endResult:{status:'rejected',reason:'end_rejected'},runner(){entered.resolve();return read.promise;}});
  const {loading}=await h.startLoad();
  const pending=h.client.experience('tactics',list('episode'));
  await entered.promise;
  h.endReady.resolve();
  assert.equal((await loading).reason,'end_rejected');
  assert.equal(h.client.connected,true);
  assert.equal((await h.client.experience('tactics',list('episode'))).source,'old_worker');
  read.resolve({status:'ok',entries:[{entry_id:'old'}]});
  assert.equal((await pending).reason,'stale_episode_notes_handoff');
});

for(const cancel of ['Stop','an unrelated episode']){
  test(`${cancel} prevents delayed handoff notes from returning`,async()=>{
    const read=Promise.withResolvers(),entered=Promise.withResolvers();
    const h=fixture({runner({runRoot:source}){
      if(!source)return {status:'ok',source:'offline'};
      entered.resolve();return read.promise;
    }});
    await h.completeLoad();
    const pending=h.client.experience('tactics',list('all'));
    await entered.promise;
    if(cancel==='Stop')h.client.session.stop();
    else h.client.session.episodeId='unrelated';
    read.resolve({status:'ok',entries:[{entry_id:'old'}]});
    assert.equal((await pending).reason,'stale_episode_notes_handoff');
    assert.equal((await h.client.experience('tactics',list('episode'))).source,'offline');
  });
}

test('continuing to another mission creates no retired-profile read grant',async()=>{
  const h=fixture();
  const retirement=h.client.endGameEpisode({reason:'continue_episode'});
  h.endReady.resolve();
  assert.equal((await retirement).worker_exit_verified,true);
  assert.equal((await h.client.experience('tactics',list('episode'))).source,'offline');
  assert.equal(h.calls[0].runRoot,undefined);
});

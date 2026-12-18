import test from 'node:test';
import assert from 'node:assert/strict';
import {ThreeRoleClient} from '../coordinator.mjs';
import {ROLES,roleTools,rolePrompt} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

test('real role startup, before-game Interaction manual query and Host session read',async()=>{
 const captured={},receipts={};let role;
 const client=new ThreeRoleClient({store:{async append(){}},rpc:{
  async request(method,p){assert.equal(method,'thread/start');captured[role]=p;return {thread:{id:role},model:role,reasoningEffort:'medium',instructionSources:[]};},
  respond(id,{contentItems}){receipts[id](JSON.parse(contentItems[0].text));}
 }});
 for(role of ROLES){
   await client.startRoleThread(role,{model:role,effort:'medium'});
   const request=captured[role];
   assert.equal(request.baseInstructions,rolePrompt(role));
   assert.deepEqual(request.dynamicTools,roleTools(role));
   const tools=request.dynamicTools.map(t=>t.name);
   assert.equal(tools.includes('scapi_reference'),true);
   assert.equal(tools.includes('scapi_player_command'),role==='interaction');
   assert.equal(tools.includes('scapi_action'),role==='operator');
   assert.match(request.baseInstructions,/Interaction interprets the player's request/);
   if(role==='interaction'){
     assert.match(request.baseInstructions,/query:"interaction-host-guide"/);
     assert.match(request.baseInstructions,/defeat_score[^.]+input_confirmed=true/);
     assert.match(request.baseInstructions,/before you click[^]*?input_confirmed=false/);
     assert.match(request.baseInstructions,/load_save_navigation resumes/);
     const observe=request.dynamicTools.find(t=>t.name==='scapi_session_observation');
     assert.match(observe.description,/defeat_score and input_confirmed=false/);
   }
   if(role==='tactics')assert.match(request.baseInstructions,/separate feedback message/);
   if(role==='operator')assert.match(request.baseInstructions,/玩家答复，请转交交流组/);
 }
 client.roles=Object.fromEntries(ROLES.map(r=>[r,{threadId:r,phase:'active'}]));
 let n=0;
 async function call(tool,args){
   const id=++n;
   return new Promise(resolve=>{
     receipts[id]=resolve;
     client.handleTool('interaction',{id,params:{threadId:'interaction',tool,arguments:args}});
   });
 }
 const index=await call('scapi_reference',{source:'manual',mode:'index'});
 assert.equal(index.status,'ok');
 assert.equal(index.topics.filter(t=>t.id==='interaction-host-guide').length,1);
 const guide=await call('scapi_reference',{source:'manual',mode:'topic',query:'interaction-host-guide'});
 const body=guide.excerpts[0].text;
 assert.equal(guide.status,'ok');
 for(const term of ['scapi_session_observation','control:"none"','goal_effect:"preserve"','command_request_id','scapi_send','scapi_player_intent','defeat','input_confirmed=false','load_save_navigation','restart_mission','handoff_ready','player_restart_recheck','Stop'])assert.ok(body.includes(term),term);
 assert.equal((await call('scapi_reference',{mode:'topic',query:'lifecycle-and-results'})).status,'ok');
 assert.equal((await call('scapi_reference',{mode:'op',query:'select_group'})).status,'ok');
 assert.equal((await call('scapi_reference',{mode:'topic',query:'unknown'})).status,'rejected');
 client.computerUse={backend:'native',lifecycle:{}};client.createSessionSupervisor();
 assert.equal((await call('scapi_session_observation',{event:'session_status'})).status,'observed');
 for(const topic of index.topics)assert.equal(readPlayerReference({mode:'topic',query:topic.id}).status,'ok');
 for(const query of index.operations)assert.equal(readPlayerReference({mode:'op',query}).status,'ok');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';
import {ROLES,rolePrompt,roleTools} from '../protocol.mjs';
import {readPlayerReference} from '../player_reference.mjs';

test('role guidance separates completed levels from the grade of a learned value',()=>{
  for(const role of ROLES){
    const prompt=rolePrompt(role).replace(/\s+/g,' ');
    assert.match(prompt,/entry\.own_upgrades/);
    assert.match(prompt,/details.*upgrade.*learned/i);
    assert.match(roleTools(role).find(t=>t.name==='scapi_reference').description,/own_upgrades/);
  }
  const manual=readPlayerReference({mode:'topic',query:'automatically-supplied-fields'});
  assert.equal(manual.status,'ok');
  assert.match(manual.excerpts[0].text,/ground_attack_upgrade/);
  assert.match(manual.excerpts[0].text,/own_upgrades/);
});

test('Tactics can resolve a changed level without raw unit vision or an invented bonus',async()=>{
  const seen=[],requests=[],answers=new Map();
  const client=new ThreeRoleClient({store:{async append(){}},rpc:{
    async request(method,{threadId,input,expectedTurnId}){
      seen.push({threadId,messages:JSON.parse(input[0].text)});
      return method==='turn/start'?{turn:{id:threadId+'-turn'}}:{turnId:expectedTurnId};
    },
    respond(id,value){answers.get(id)(JSON.parse(value.contentItems[0].text));}
  }});
  let now=0;
  client.tacticsDigest.now=()=>now;
  client.runRef='test';
  for(const role of ['tactics','interaction']){
    client.roles[role]=new RoleInput(client,role,role);
    client.bindings.set(role,role);
  }
  const entry={token:'type:guardian',revision:'new',name:'Zerg Guardian',
    own_upgrades:{owner_token:'owner:me',ground_attack_upgrade:2,armor_upgrade:1},
    sources:{'observe_view:owner:me':{facts:{details:{ground_attack:{base:20,bonus:0,upgrade:0}}}}}};
  client.operator={transport:{async request(req){
    requests.push(req);
    return {result:{status:'ok',source:'knowledge',live_unit_snapshot:false,entry}};
  }}};
  async function emit(records){
    await client.fanout(JSON.stringify([{type:'information',schema:'scapi.automatic-information.v1',
      run_ref:client.runRef,records}]),async()=>({status:'operator-accepted'}));
    await client.roles.tactics.tail;
    await client.roles.interaction.tail;
  }
  const resource=n=>({source:'resources',update:'replace',result:{status:'observed',minerals:n,gas:0}});
  const received=role=>seen.filter(x=>x.threadId===role).flatMap(x=>x.messages).flatMap(x=>x.records??[]);
  const notice={source:'knowledge_updates',update:'append',result:{status:'available',source:'knowledge',
    entries:[{token:entry.token,revision:entry.revision}]}};
  await emit([resource(5)]);
  now=1000;
  await emit([notice,notice,{source:'events',update:'append',
    result:{events:[{kind:'upgrade_completed',sequence:10}]}}]);
  assert.equal(received('tactics').filter(x=>x.source==='knowledge_updates').length,0);
  const query=(id,args)=>new Promise(resolve=>{
    answers.set(id,resolve);
    client.handleTool('tactics',{id,params:{threadId:'tactics',tool:'scapi_reference',
      arguments:{source:'knowledge',...args}}});
  });
  const direct=await query(1,{name:entry.name});
  assert.equal(direct.entry.own_upgrades.ground_attack_upgrade,2);
  assert.equal(direct.entry.own_upgrades.armor_upgrade,1);
  assert.equal(direct.entry.own_upgrades.details,undefined);
  assert.equal(direct.entry.sources['observe_view:owner:me'].facts.details.ground_attack.upgrade,0);
  now=15000;
  await emit([resource(6)]);
  const rows=received('tactics');
  assert.deepEqual(rows.filter(x=>x.source==='knowledge_updates').flatMap(x=>x.result.entries),notice.result.entries);
  assert.ok(!rows.some(x=>['observe_view','selected_panel'].includes(x.source)));
  assert.ok(!received('interaction').some(x=>x.source==='knowledge_updates'));
  assert.deepEqual((await query(2,{token:entry.token})).entry,direct.entry);
  assert.deepEqual(requests.map(x=>x.op),['reference_read','reference_read']);
});

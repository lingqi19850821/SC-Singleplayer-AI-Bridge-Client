import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {ThreeRoleClient} from '../coordinator.mjs';
import {SessionClient} from '../session_client.mjs';
import {EventStore} from '../event_store.mjs';
import {attachGateway,validateRequest} from '../gateway.mjs';

async function setup(t){
  const path=await mkdtemp(join(tmpdir(),'交流 log '));
  const store=new EventStore(path);
  await store.start();
  t.after(async()=>{await store.close();await rm(path,{recursive:true,force:true});});
  return store;
}
const latest={newest_first:true};
const message=id=>({type:'role_message',message_id:id,from:'operator',to:'tactics',text:'正文 '+id});

test('one entry per message, ordered by queue time, deltas only read missing bodies',async t=>{
  const store=await setup(t),one=message('1'),two=message('2');
  assert.deepEqual((await store.communicationPage(latest)).items,[]);
  await store.append('route_queued',one);
  await store.append('route_queued',two);
  await store.append('route_unresponsive',{...one,delivery_pending:true,timeout_ms:100});
  await store.append('route_accepted',{...one,after_compaction_timeout:true});
  await store.append('route_unresolved',{...two,error:{message:'unavailable'}});
  await store.append('player',{text:'private'});
  const page=await store.communicationPage(latest);
  assert.deepEqual(page.items.map(m=>[m.message_id,m.type,m.text]),[['2','route_queued',two.text],['1','route_queued',one.text]]);
  assert.equal(page.order[0].receipts[0].error.message,'unavailable');
  assert.deepEqual(page.order[1].receipts.map(r=>r.type),['route_unresponsive','route_accepted']);
  assert.equal(page.version,5);
  const raw=await store.communicationPage();
  assert.deepEqual(raw.items.map(m=>m.type),['route_queued','route_queued','route_accepted','route_unresolved']);
  await store.append('route_queued',message('3'));
  const read=store.communicationFile.read.bind(store.communicationFile);
  let reads=0;
  store.communicationFile.read=(...args)=>{reads++;return read(...args);};
  const update=await store.communicationPage({...latest,known_sequences:[2,1]});
  assert.deepEqual(update.order.map(ref=>ref.sequence),[7,2,1]);
  assert.deepEqual(update.items.map(m=>m.message_id),['3']);
  assert.equal(reads,1);
  const unchanged=await store.communicationPage({...latest,known_sequences:[7,2,1]});
  assert.equal(unchanged.items.length,0);
  assert.equal(reads,1);
});

test('new signed history cursor stays anchored and cannot be forged or reused across views or missions',async t=>{
  const store=await setup(t);
  for(let n=1;n<=66;n++)await store.append('route_queued',message(String(n)));
  const legacy=(await store.communicationPage({limit:2})).next_cursor;
  const page=await store.communicationPage(latest),cursor=page.next_cursor;
  assert.equal(page.items.length,32);
  assert.equal(page.items[0].message_id,'66');
  await store.append('route_queued',message('67'));
  const history=await store.communicationPage({...latest,cursor});
  assert.equal(history.items[0].message_id,'34');
  assert.deepEqual((await store.communicationPage({...latest,cursor:history.next_cursor})).items.map(m=>m.message_id),['2','1']);
  await assert.rejects(store.communicationPage({...latest,cursor:legacy}),/invalid communication cursor/);
  await assert.rejects(store.communicationPage({cursor}),/invalid communication cursor/);
  const old=store.communicationPath;
  const rotated=await store.rotateCommunication();
  assert.deepEqual((await readFile(old,'utf8')).trim().split('\n').map(line=>JSON.parse(line).sequence),
    Array.from({length:67},(_,i)=>i+1));
  assert.equal((await store.communicationPage({cursor:legacy})).stale_cursor,true);
  assert.equal((await store.communicationPage({...latest,cursor})).stale_cursor,true);
  await assert.rejects(store.communicationPage({...latest,cursor:cursor.replace(':33:',':31:')}),/invalid communication cursor/);
  const fresh=await store.communicationPage(latest);
  assert.equal(fresh.communication_id,rotated.communication_id);
  assert.deepEqual(fresh.items,[]);
});

test('oversized multibyte and escaped originals are reconstructible without losing the adjacent message',async t=>{
  const store=await setup(t);
  await store.append('route_queued',message('older'));
  const body={...message('big'),text:'龙\uFEFF🌙\\\n\0"'.repeat(130000)};
  const original=await store.append('route_queued',body);
  await store.append('route_accepted',body);
  let result=await store.communicationPage(latest),raw='';
  while(result.record_fragment){
    assert.equal(result.order[0].receipts[0].type,'route_accepted');
    assert.equal(result.record_fragment.continued,raw.length>0);
    assert.deepEqual({...result.record_fragment.fields,text:body.text},original);
    assert.ok(Buffer.byteLength(JSON.stringify(result))<2*1024*1024);
    raw+=result.record_fragment.text;
    result=await store.communicationPage({...latest,cursor:result.next_cursor});
  }
  assert.equal(raw,original.text);
  assert.equal(result.items[0].message_id,'older');
  assert.equal(result.next_cursor,null);
});

test('blocked page read does not block append or mix a rotated log into the response',async t=>{
  const store=await setup(t);
  await store.append('route_queued',message('old'));
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const read=store.communicationFile.read.bind(store.communicationFile);
  store.communicationFile.read=async(...args)=>{entered.resolve();await release.promise;return read(...args);};
  const pending=store.communicationPage(latest);
  await entered.promise;
  await store.append('route_accepted',message('old'));
  await store.rotateCommunication();
  await store.append('route_queued',message('new'));
  release.resolve();
  assert.equal((await pending).stale_cursor,true);
  assert.deepEqual((await store.communicationPage(latest)).items.map(m=>m.message_id),['new']);
});

test('a gateway read in the retired mission cannot lock the active mission log',async t=>{
  const store=await setup(t);
  await store.append('route_queued',message('old'));
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  const read=store.communicationFile.read.bind(store.communicationFile);
  store.communicationFile.read=async(...args)=>{entered.resolve();await pending.promise;return read(...args);};
  const peer=new EventEmitter(),client=Object.assign(new EventEmitter(),{
    initialized:true,store,communicationLog:args=>store.communicationPage(args),
  });
  peer.send=row=>peer.emit(String(row.id),row);
  const gateway=attachGateway(peer,{client});
  t.after(()=>gateway.detach());
  const request=id=>{
    const response=once(peer,String(id));
    peer.emit('message',{id,op:'communication_log',args:latest});
    return response.then(([row])=>row);
  };
  const old=request(1);
  await entered.promise;
  assert.equal((await request(2)).ok,false); // same mission still single-flight
  await store.rotateCommunication();
  await store.append('route_queued',message('new'));
  const fresh=await request(3);
  pending.resolve();
  assert.equal((await old).result.stale_cursor,true);
  assert.equal(fresh.result.items[0].message_id,'new');
});

test('explicit offsets survive short writes and concurrent history reads on Windows',async t=>{
  const store=await setup(t);
  const write=store.communicationFile.write.bind(store.communicationFile);
  store.communicationFile.write=(buffer,start,length,offset)=>{
    assert.ok(Number.isSafeInteger(offset));
    return write(buffer,start,Math.min(113,length),offset);
  };
  const expected=[];
  for(let i=0;i<12;i++){
    expected.push(await store.append('route_queued',message('长文🌙'+i)));
    await Promise.all([store.communicationPage(latest),store.communicationPage({...latest,limit:1})]);
  }
  assert.deepEqual((await store.communicationPage()).items,expected);
  assert.deepEqual((await store.communicationPage(latest)).items,expected.reverse());
});

test('gateway opt-in is validated with legacy and current page limits',()=>{
  const request=args=>validateRequest({id:1,op:'communication_log',args});
  assert.doesNotThrow(()=>request({limit:100}));
  assert.doesNotThrow(()=>request({...latest,limit:100,known_sequences:[1,2]}));
  for(const args of [{newest_first:'true'},{known_sequences:[]},{...latest,limit:101},
    {...latest,limit:1,known_sequences:[1,2]},{...latest,known_sequences:[0]},
    {...latest,known_sequences:[1.1]},{...latest,path:'untrusted'}])assert.throws(()=>request(args));
});

test('real route and SessionClient gateway opt-in, pause delivery, coalesce notices, refresh, detach', {timeout:5000}, async t=>{
  const store=await setup(t);
  const core=new ThreeRoleClient({store,saveContextDir:join(store.directory,'save'),saveDir:null});
  const session=new SessionClient({createClient:()=>core});
  core.initialize=async()=>{core.initialized=true;return {};};
  core.account=async()=>({logged_in:true});
  const delivery=Promise.withResolvers(),delivered=[];
  core.deliverRole=(role,items)=>{delivered.push([role,items]);return delivery.promise;};
  const peer=new EventEmitter(),sent=[];
  peer.send=row=>{sent.push(row);peer.emit('sent',row);};
  const gateway=attachGateway(peer,{client:session});
  const request=async (id,op,args={})=>{
    const response=once(peer,'sent');
    peer.emit('message',{id,op,args});
    const [row]=await response;
    await tick();
    assert.equal(row.id,id);
    assert.ok(row.ok);
    return row.result;
  };
  const info=await request(1,'initialize');
  assert.equal(info.communication_log.communication_id,store.communicationId);
  await request(2,'communication_log');
  assert.equal(store.onCommunicationChanged,undefined);
  await request(3,'communication_log',latest);
  const change=once(peer,'sent');
  const result=await core.route('operator',{to:'tactics',text:'队列原文'});
  assert.equal(result.status,'queued');
  assert.equal(delivered.length,1);
  assert.equal(delivered[0][0],'tactics');
  assert.equal(delivered[0][1][0].text,'队列原文');
  const [notice]=await change;
  assert.deepEqual(notice,{event:'communication_changed',communication_id:store.communicationId,version:1});
  const initial=await request(4,'communication_log',latest);
  assert.equal(initial.items[0].message_id,result.message_id);
  assert.deepEqual(initial.order[0].receipts,[]);
  const accepted=once(core,'event');
  delivery.resolve({turnId:'accepted'});
  assert.equal((await accepted)[0].status,'accepted');
  assert.ok(!sent.some(event=>event.event==='route_notice'));
  const [update]=await once(peer,'sent');
  assert.equal(update.version,2);
  const delta=await request(5,'communication_log',{...latest,known_sequences:[1]});
  assert.deepEqual(delta.items,[]);
  assert.equal(delta.order[0].receipts[0].type,'route_accepted');
  assert.equal(delivered.length,1);
  core.stopped=true;
  assert.equal((await request(6,'communication_log',latest)).items[0].text,'队列原文');
  gateway.detach();
  assert.equal(store.onCommunicationChanged,null);
});

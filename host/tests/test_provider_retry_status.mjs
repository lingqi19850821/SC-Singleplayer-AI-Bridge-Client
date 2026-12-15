import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startCodexLoopbackProxy} from '../codex_loopback_proxy.mjs';
import {RoleInput,ThreeRoleClient} from '../coordinator.mjs';
import {attachGateway} from '../gateway.mjs';
import {ISOLATED_CONFIG} from '../protocol.mjs';

// Substitute the model and game, exercise the real HTTP proxy, Host lifecycle,
// event store and paired desktop's command/event gateway.
async function fixture(t,handler,{upgrade=null,clientOptions={}}={}){
  const upstream=http.createServer(handler);
  if(upgrade)upstream.on('upgrade',upgrade);
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  const upstreamPort=upstream.address().port;
  const runtime=await mkdtemp(join(tmpdir(),'scapi-provider-retry-'));
  const config={};
  for(const [key,value] of Object.entries(ISOLATED_CONFIG)){
    const [section,name]=key.split('.');
    if(name)(config[section]??={})[name]=value;
    else config[key]=value;
  }
  const rpc=Object.assign(new EventEmitter(),{
    async initialize(){},
    async request(method){
      if(method==='config/read')return {config,layers:[]};
      if(method==='account/read')return {account:null};
      if(method==='turn/interrupt')return {};
      if(method==='turn/steer')return {turnId:'test-turn'};
      throw new Error('Unexpected test RPC '+method);
    },
  });
  const client=new ThreeRoleClient({...clientOptions,rpc,saveContextDir:join(runtime,'saves'),
    loopbackProxyFactory:options=>startCodexLoopbackProxy({...options,
      upstreamOrigin:'http://127.0.0.1:'+upstreamPort})});
  const sent=[],peer=new EventEmitter();
  peer.send=value=>{sent.push(value);peer.emit('sent',value);};
  const gateway=attachGateway(peer,{client});
  let cleanupTask=null;
  const cleanup=()=>{
    cleanupTask??=(async()=>{
      gateway.detach();
      try{await client.close();}finally{
        upstream.closeAllConnections();
        await new Promise(resolve=>upstream.close(()=>resolve()));
        await rm(runtime,{recursive:true,force:true});
      }
    })();
    return cleanupTask;
  };
  t.after(cleanup);
  await client.initialize({runtime_dir:runtime});
  client.bindings.set('test-thread','tactics');
  client.roles.tactics=new RoleInput(client,'tactics','test-thread');
  client.runRef='test-run';
  rpc.emit('message',{method:'turn/started',params:{threadId:'test-thread',turn:{id:'test-turn'}}});
  const send=()=>fetch(client.loopbackProxy.baseUrl+'/responses',{
    method:'POST',headers:{'Content-Type':'application/json','x-codex-turn-metadata':JSON.stringify({
      thread_id:'test-thread',turn_id:'test-turn',request_kind:'turn'})},body:'{}',
  });
  return {client,peer,sent,send,upstream,upstreamPort,cleanup,rows:async()=>{
    await client.store.tail;
    return (await readFile(client.store.path,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  }};
}

function watchUpstreamResponseStart(port){
  const original=http.request;
  let pending=null;
  const wrapped=function(options,...args){
    const callback=args.at(-1);
    if(options&&typeof options==='object'&&Number(options.port)===port&&typeof callback==='function'){
      return original.call(this,options,...args.slice(0,-1),response=>{
        const resolve=pending;pending=null;
        resolve?.();
        return callback(response);
      });
    }
    return original.apply(this,arguments);
  };
  http.request=wrapped;
  return {
    started(){return new Promise(resolve=>{pending=resolve;});},
    restore(){if(http.request===wrapped)http.request=original;},
  };
}

function waitForSent(peer,predicate){
  return new Promise(resolve=>{
    const listener=row=>{
      if(!predicate(row))return;
      peer.off('sent',listener);
      resolve(row);
    };
    peer.on('sent',listener);
  });
}

function openWebSocketAttempt(url,headers){
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{headers:{...headers,connection:'Upgrade',upgrade:'websocket',
      'sec-websocket-key':'dGhlIHNhbXBsZSBub25jZQ==','sec-websocket-version':'13'}});
    req.on('response',res=>{res.resume();res.on('end',()=>resolve(res));});
    req.on('upgrade',(_res,socket)=>{socket.destroy();reject(new Error('unexpected websocket upgrade'));});
    req.on('error',reject);
    req.end();
  });
}

function rejectOnce(res){
  res.writeHead(429,{'retry-after':'17','x-oai-request-id':'upstream-123','content-type':'application/json'});
  res.end(JSON.stringify({type:'error',status:429,error:{type:'rate_limit_exceeded',message:'Too Many Requests'},
    access_token:'private-test-value'}));
}

test('Host records each 429 and only counters reach the desktop gateway; headers alone do not end sampling',
  {timeout:5000},async t=>{
    const held=Promise.withResolvers();
    let calls=0;
    const {client,sent,send,rows}=await fixture(t,(_req,res)=>{
      if(++calls<=3){rejectOnce(res);return;}
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
      held.resolve(res);
    });
    const requested=send();
    const res=await held.promise;
    const downstream=await requested;
    const progress=()=>sent.filter(row=>row.event==='provider_retry_status');
    assert.equal(progress()[0]?.attempt,1);
    assert.equal(progress()[0].role,'tactics');
    assert.ok(Number.isSafeInteger(progress()[0].elapsed_ms));
    assert.equal(client.holdsTacticsDigest(),true);
    assert.ok(progress().every(row=>row.phase==='waiting'));
    const before=await rows();
    const refused=before.filter(row=>row.type==='provider_429_attempt');
    assert.deepEqual(refused.map(row=>row.attempt),[1,2,3]);
    assert.ok(refused.every(row=>row.role==='tactics'&&row.turn_id==='test-turn'&&
      row.retry_after==='17'&&row.upstream_request_id==='upstream-123'));
    assert.ok(!before.some(row=>row.type==='provider_429_summary'));
    // A real 429 on this socket is holding the exact Tactics turn. Carry its
    // ordinary observation cadence through the interval while Operator keeps
    // acknowledging observations and can still route a message to Tactics.
    let tick=0,acks=0;
    client.tacticsDigest.now=()=>tick*2000;
    for(tick=1;tick<=24;tick++){
      const records=[
        {source:'resources',update:'replace',result:{status:'observed',minerals:tick,gas:0}},
        {source:'knowledge_updates',update:'append',result:{entries:[{token:'worker',revision:tick}]}},
        {source:'events',update:'append',result:{events:[{kind:'enemy_in_view',sequence:tick}]}},
      ];
      await client.fanout(JSON.stringify([{type:'information',run_ref:client.runRef,records}]),async()=>++acks);
    }
    await client.route('operator',{to:'tactics',text:'Check the objective'});
    await client.roles.tactics.tail;
    const queuedRecords=entries=>entries.filter(row=>row.type==='input_queued'&&row.role==='tactics')
      .flatMap(row=>row.messages.flatMap(message=>message.records??[]));
    const during=await rows();
    assert.equal(acks,24);
    assert.ok(during.some(row=>row.type==='route_accepted'));
    assert.ok(!queuedRecords(during).some(record=>record.source==='tactics_macro_digest'));
    res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
    await downstream.text();
    await client.roles.tactics.tail;
    const entries=await rows();
    const [summary]=entries.filter(row=>row.type==='provider_429_summary');
    assert.equal(summary.request_id,refused[0].request_id);
    assert.equal(summary.attempt,3);
    assert.equal(summary.sampling_complete,true);
    assert.equal(progress().at(-1).phase,'recovered');
    assert.equal(client.holdsTacticsDigest(),false);
    const digests=queuedRecords(entries).filter(record=>record.source==='tactics_macro_digest');
    assert.equal(digests.length,1);
    assert.equal(digests[0].result.resources.minerals,24);
    assert.equal(digests[0].result.threat_summary.total,24);
    assert.ok(queuedRecords(entries).some(record=>record.source==='knowledge_updates'&&
      record.result.entries.some(entry=>entry.token==='worker'&&entry.revision===24)));
    assert.deepEqual(Object.keys(progress().at(-1)).sort(),
      ['event','role','request_id','attempt','elapsed_ms','phase'].sort());
    assert.ok(progress().length<refused.length+1);
    assert.doesNotMatch(JSON.stringify(entries),/private-test-value/);
    assert.equal(client.retryStatusUpdates.size,0);
    t.diagnostic(JSON.stringify({observations_accepted:acks,digests_while_waiting:0,
      digests_after_sampling:digests.length,latest_minerals:digests[0].result.resources.minerals,
      first_rejection:refused[0],summary}));
  });

test('desktop Stop cancels an in-flight upstream request before unrelated cleanup finishes and persists its summary',
  {timeout:5000},async t=>{
    const inflight=Promise.withResolvers(),disconnected=Promise.withResolvers(),worker=Promise.withResolvers();
    let calls=0;
    const {client,peer,sent,send,rows}=await fixture(t,(req,res)=>{
      if(++calls===1){rejectOnce(res);return;}
      req.socket.once('close',disconnected.resolve);
      inflight.resolve();
    });
    client.operator={close:()=>worker.promise};
    const requestFailed=assert.rejects(send());
    await inflight.promise;
    try{
      peer.emit('message',{id:1,op:'stop'});
      await disconnected.promise;
      await requestFailed;
      assert.equal(calls,2);
      assert.equal(sent.find(row=>row.id===1),undefined);
      assert.equal(sent.filter(row=>row.event==='provider_retry_status').at(-1).phase,'aborted');
      const summary=(await rows()).filter(row=>row.type==='provider_429_summary');
      assert.equal(summary.length,1);
      assert.equal(summary[0].outcome,'aborted');
    }finally{worker.resolve();}
    await client.stopTask;
    assert.equal(client.retryStatusUpdates.size,0);
  });

test('WS fallback reset storm keeps Operator route live and flushes one merged digest after recovery',
  {timeout:15000},async t=>{
    const transient=Buffer.from(JSON.stringify({type:'error',status:429,
      error:{type:'rate_limit_exceeded',message:'transient'}}),'utf8');
    const partial429=Buffer.from('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 128\r\n'+
      'Retry-After: 537\r\nContent-Type: application/json\r\n\r\n{"error":','latin1');
    const stormHeld=Promise.withResolvers(),releaseStorm=Promise.withResolvers();
    let responseGate=null,upgrades=0,hits=0;
    const writeTransient=res=>{
      res.writeHead(429,{'content-type':'application/json','retry-after':'537',
        'content-length':String(transient.length)});
      res.end(transient);
    };
    const {client,peer,send,upstreamPort,cleanup,rows}=await fixture(t,(req,res)=>{
      req.resume();
      req.on('end',()=>{
        void (async()=>{
          const hit=++hits;
          if(hit===31||hit===34){req.socket.destroy();return;}
          if(hit===32||hit===35){
            const responseStarted=responseGate.started();
            req.socket.write(partial429);
            await responseStarted;
            await new Promise(resolve=>setImmediate(resolve));
            req.socket.destroy();
            return;
          }
          if(hit===33){
            stormHeld.resolve();
            await releaseStorm.promise;
            writeTransient(res);
            return;
          }
          if(hit===37){
            res.writeHead(200,{'content-type':'text/event-stream'});
            res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
            return;
          }
          writeTransient(res);
        })().catch(()=>{});
      });
    },{
      upgrade:(req,socket)=>{
        upgrades++;
        const body=Buffer.from(JSON.stringify({type:'error',status:429,
          error:{type:'rate_limit_exceeded',message:'upgrade rate limit'}}),'utf8');
        socket.end(Buffer.concat([Buffer.from('HTTP/1.1 429 Too Many Requests\r\n'+
          'Retry-After: 610\r\nContent-Type: application/json\r\n'+
          `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n`),body]));
      },
      clientOptions:{routeAckTimeoutMs:5000},
    });
    responseGate=watchUpstreamResponseStart(upstreamPort);
    const turn={thread_id:'test-thread',turn_id:'test-turn',request_kind:'turn'};
    const requestHeaders={'thread-id':turn.thread_id,'x-codex-turn-metadata':JSON.stringify(turn)};
    const routeText='Hold the objective while the provider recovers';
    let downstream=null;
    try{
      const upgrade=await openWebSocketAttempt(client.loopbackProxy.baseUrl+'/responses',requestHeaders);
      assert.equal(upgrade.statusCode,429);
      assert.equal(upgrade.headers['retry-after'],'0');
      assert.equal(upgrades,1);

      downstream=send();
      downstream.catch(()=>{});
      await stormHeld.promise;
      assert.equal(client.holdsTacticsDigest(),true);

      let acks=0;
      const feed=async tick=>{
        const records=[
          {source:'resources',update:'replace',result:{status:'observed',minerals:tick,gas:0}},
          {source:'knowledge_updates',update:'append',result:{entries:[{token:'worker',revision:tick}]}},
          {source:'events',update:'append',result:{events:[{kind:'enemy_in_view',sequence:tick}]}},
        ];
        await client.fanout(JSON.stringify([{type:'information',run_ref:client.runRef,records}]),
          async()=>++acks);
      };
      for(let tick=1;tick<=22;tick++)await feed(tick);
      assert.equal(acks,22);
      assert.equal(client.holdsTacticsDigest(),true);

      const acceptedNotice=waitForSent(peer,row=>row.event==='route_notice'&&
        row.status==='accepted'&&row.from==='operator'&&row.to==='tactics');
      const routed=await client.route('operator',{to:'tactics',text:routeText});
      assert.equal(routed.status,'queued');
      await acceptedNotice;
      await client.roles.tactics.tail;
      assert.equal(client.holdsTacticsDigest(),true);

      const during=await rows();
      const queuedDuring=during.filter(row=>row.type==='input_queued'&&row.role==='tactics')
        .flatMap(row=>row.messages??[]);
      assert.ok(!queuedDuring.some(message=>message.records?.some(record=>
        record.source==='tactics_macro_digest')));
      assert.ok(!during.some(row=>row.type==='route_unresponsive'));
      const accepted=during.find(row=>row.type==='route_accepted'&&
        row.to==='tactics'&&row.text===routeText);
      assert.ok(accepted);
      assert.ok(queuedDuring.some(message=>message.type==='role_message'&&
        message.from==='operator'&&message.to==='tactics'&&message.text===routeText));

      const recovered=waitForSent(peer,row=>row.event==='provider_retry_status'&&row.phase==='recovered');
      releaseStorm.resolve();
      const response=await downstream;
      assert.equal(response.status,200);
      assert.match(await response.text(),/event: response\.completed/);
      await recovered;
      await client.roles.tactics.tail;
      assert.equal(client.holdsTacticsDigest(),false);

      const entries=await rows();
      const attempts=entries.filter(row=>row.type==='provider_429_attempt');
      const transports=entries.filter(row=>row.type==='provider_transport_retry');
      const summaries=entries.filter(row=>row.type==='provider_429_summary');
      assert.equal(hits,37);
      assert.ok(attempts.length>30);
      assert.ok(transports.length>0);
      assert.equal(summaries.length,1);
      const summary=summaries[0];
      assert.equal(summary.outcome,'recovered');
      assert.equal(summary.sampling_complete,true);
      assert.equal(summary.attempt,attempts.length);
      assert.equal(summary.transport_failures,transports.length);
      assert.ok(summary.transport_failures>0);
      assert.ok(attempts.every(row=>row.request_id===summary.request_id));
      assert.ok(transports.every(row=>row.request_id===summary.request_id));
      const upgradeAttempt=attempts.find(row=>row.stage==='upgrade');
      assert.ok(upgradeAttempt);
      assert.equal(upgradeAttempt.retry_after,'610');

      const queued=entries.filter(row=>row.type==='input_queued'&&row.role==='tactics')
        .flatMap(row=>row.messages??[]);
      const digests=queued.flatMap(message=>message.records??[])
        .filter(record=>record.source==='tactics_macro_digest');
      assert.equal(digests.length,1);
      assert.equal(digests[0].result.resources.minerals,22);
      assert.equal(digests[0].result.threat_summary.total,22);
      assert.ok(queued.some(message=>message.records?.some(record=>
        record.source==='knowledge_updates'&&record.result?.entries?.some(entry=>
          entry.token==='worker'&&entry.revision===22))));
      assert.equal(client.retryStatusUpdates.size,0);
      t.diagnostic(JSON.stringify({upgrades,hits,attempts:attempts.length,
        transport_failures:transports.length,digests:digests.length,acks}));
    }finally{
      releaseStorm.resolve();
      responseGate?.restore();
      await cleanup();
    }
  });

test('late 429 from the previous run and a fresh sample in the same turn use their own run identities',
  {timeout:5000},async t=>{
    const stages=Array.from({length:4},()=>Promise.withResolvers());
    let i=0;
    const {client,send}=await fixture(t,(_req,res)=>stages[i++].resolve(res));
    const complete=response=>{
      response.writeHead(200,{'content-type':'text/event-stream'});
      response.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
    };
    const oldSample=send();
    const oldRequest=await stages[0].promise;
    client.runRef='next-run';
    rejectOnce(oldRequest);
    const oldRecovery=await stages[1].promise;
    assert.equal(client.holdsTacticsDigest(),false);
    complete(oldRecovery);
    await (await oldSample).text();
    const nextSample=send();
    rejectOnce(await stages[2].promise);
    const nextRecovery=await stages[3].promise;
    assert.equal(client.holdsTacticsDigest(),true);
    complete(nextRecovery);
    await (await nextSample).text();
    assert.equal(client.holdsTacticsDigest(),false);
  });

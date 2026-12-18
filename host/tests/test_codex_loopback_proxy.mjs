import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {encodeWebSocketFrame,startCodexLoopbackProxy} from '../codex_loopback_proxy.mjs';

async function startUpstream(handler,upgrade){
  const server=http.createServer(handler);
  if(upgrade)server.on('upgrade',upgrade);
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>resolve());
  });
  const {port}=server.address();
  return {
    origin:`http://127.0.0.1:${port}`,
    close:()=>new Promise(resolve=>server.close(()=>resolve())),
  };
}

async function startKeepAliveUpstream(handler,upgrade){
  const server=http.createServer({keepAlive:true},handler);
  server.keepAliveTimeout=60_000;
  server.headersTimeout=65_000;
  if(upgrade)server.on('upgrade',upgrade);
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>resolve());
  });
  const {port}=server.address();
  let closeTask=null;
  return {
    origin:`http://127.0.0.1:${port}`,port,server,
    stopListening(){
      if(!server.listening)return Promise.resolve();
      return new Promise(resolve=>server.close(()=>resolve()));
    },
    close(){
      closeTask??=(async()=>{
        server.closeAllConnections();
        if(server.listening)await new Promise(resolve=>server.close(()=>resolve()));
      })();
      return closeTask;
    },
  };
}

// Observe the exact moment the proxy's HTTP client has parsed upstream response
// headers. A mid-body reset then deterministically exercises the incomplete-body
// branch instead of racing header delivery against socket.destroy().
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

function jsonBodyOfLength(value,length){
  const json=JSON.stringify(value);
  const padding=length-Buffer.byteLength(json);
  assert.ok(padding>=0,'JSON fixture exceeds its declared length');
  return Buffer.from(json+' '.repeat(padding),'utf8');
}

const PARTIAL_429=Buffer.from('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 128\r\n'+
  'Retry-After: 537\r\nContent-Type: application/json\r\n\r\n{"error":','latin1');

function postJson(url,payload,headers={},onHeaders=()=>{}){
  return new Promise((resolve,reject)=>{
    const body=Buffer.from(JSON.stringify(payload),'utf8');
    const req=http.request(url,{
      method:'POST',
      headers:{'content-type':'application/json','content-length':String(body.length),...headers},
    },res=>{
      onHeaders(res);
      const chunks=[];
      res.on('data',chunk=>chunks.push(Buffer.from(chunk)));
      res.on('end',()=>resolve({
        statusCode:res.statusCode,
        headers:res.headers,
        text:Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error',reject);
    req.end(body);
  });
}

function turnHeaders(thread_id,turn_id){
  return {'thread-id':thread_id,'x-codex-turn-metadata':JSON.stringify({thread_id,turn_id,request_kind:'turn'})};
}

function completeStream(res){
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
}

function captureEvent(events,predicate){
  const existing=events.find(predicate);
  if(existing)return Promise.resolve(existing);
  return new Promise(resolve=>events.listen.push(row=>{if(predicate(row))resolve(row);}));
}

function eventSink(){
  const events=[];
  events.listen=[];
  return {events,onRateLimit(row){events.push(row);for(const listener of events.listen)listener(row);}};
}

function acceptWebSocket(req,socket){
  const key=req.headers['sec-websocket-key'];
  const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'+
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
}

function openWebSocket(url,headers={}){
  return new Promise((resolve,reject)=>{
    const req=http.request(url,{headers:{...headers,connection:'Upgrade',upgrade:'websocket',
      'sec-websocket-key':randomBytes(16).toString('base64'),'sec-websocket-version':'13',
      'sec-websocket-extensions':'permessage-deflate'}});
    req.on('response',res=>{res.resume();res.on('end',()=>resolve({res}));});
    req.on('upgrade',(res,socket,head)=>resolve({res,socket,head}));
    req.on('error',reject);
    req.end();
  });
}

function maskedText(text,{fin=true,opcode=1}={}){
  const payload=Buffer.from(text);
  assert.ok(payload.length<126);
  const mask=Buffer.from([11,192,99,78]);
  return Buffer.concat([Buffer.from([(fin?128:0)|opcode,128|payload.length]),mask,
    Buffer.from(Array.from(payload,(value,index)=>value^mask[index%4]))]);
}

function outgoingSample(socket,threadId,turnId){
  const text=JSON.stringify({type:'response.create',client_metadata:{thread_id:threadId,turn_id:turnId},
    input:'private prompt'});
  socket.write(maskedText(text.slice(0,40),{fin:false}));
  socket.write(maskedText(text.slice(40),{opcode:0}));
}

test('HTTP proxy retries transient 429 infinitely by default well past the former 12-retry cap until success',async t=>{
  let calls=0;
  const warnings=[];
  const onWarning=warning=>warnings.push(warning);
  process.on('warning',onWarning);
  t.after(()=>process.off('warning',onWarning));
  const upstream=await startUpstream((req,res)=>{
    const chunks=[];
    req.on('data',chunk=>chunks.push(Buffer.from(chunk)));
    req.on('end',()=>{
      calls++;
      if(calls<=30){
        res.writeHead(429,{'content-type':'application/json','retry-after':'537'});
        res.end(JSON.stringify({type:'error',status:429,error:{type:'rate_limit_exceeded',message:'transient'}}));
        return;
      }
      res.writeHead(200,{'content-type':'application/json'});
      res.end(Buffer.concat(chunks));
    });
  });
  t.after(()=>upstream.close());
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin});
  t.after(()=>proxy.close());

  const response=await postJson(`${proxy.baseUrl}/responses`,{ok:true,seq:31});
  assert.equal(response.statusCode,200);
  assert.equal(calls,31);
  assert.deepEqual(JSON.parse(response.text),{ok:true,seq:31});
  assert.deepEqual(warnings.filter(w=>w.name==='MaxListenersExceededWarning'),[]);
});

test('HTTP proxy still fails fast on hard quota 429 without infinite loop',async t=>{
  let calls=0;
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    req.on('end',()=>{
      calls++;
      res.writeHead(429,{'content-type':'application/json','retry-after':'400'});
      res.end(JSON.stringify({type:'error',status:429,error:{type:'usage_limit_exceeded',message:'quota'}}));
    });
  });
  t.after(()=>upstream.close());
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin});
  t.after(()=>proxy.close());

  const response=await postJson(`${proxy.baseUrl}/responses`,{probe:1});
  assert.equal(response.statusCode,429);
  assert.equal(calls,1);
  assert.equal(response.headers['retry-after'],undefined);
});

test('HTTP proxy stops infinite 429 retries immediately when downstream aborts',async t=>{
  let calls=0;
  let notifyFifth;
  const fifthSeen=new Promise(resolve=>{notifyFifth=resolve;});
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    req.on('end',()=>{
      calls++;
      res.writeHead(429,{'content-type':'application/json','retry-after':'300'});
      if(calls===5){
        notifyFifth();
        setTimeout(()=>res.end(JSON.stringify({type:'error',status:429,error:{type:'rate_limit_exceeded'}})),40);
        return;
      }
      res.end(JSON.stringify({type:'error',status:429,error:{type:'rate_limit_exceeded'}}));
    });
  });
  t.after(()=>upstream.close());
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin});
  t.after(()=>proxy.close());

  const req=http.request(`${proxy.baseUrl}/responses`,{method:'POST'});
  req.on('error',()=>{});
  req.end('{"abort":true}');
  await fifthSeen;
  req.destroy();
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(calls,5);
});

test('HTTP telemetry records every rejection and a gzip SSE completion after the original 200 headers',async t=>{
  let calls=0;
  let releaseResponse;
  let responseStarted;
  const started=new Promise(resolve=>{responseStarted=resolve;});
  const allowEnd=new Promise(resolve=>{releaseResponse=resolve;});
  t.after(()=>releaseResponse());
  const rawError=JSON.stringify({error:{message:'Too Many Requests',type:'rate_limit_exceeded'}});
  const largeError=JSON.stringify({debug:'private'.repeat(3000),error:{code:'capacity_exceeded',
    message:'This model is currently at capacity. '+ 'private detail '.repeat(150)+'Please try again in 15s.'}});
  const duplicateKeyError='{"error":{"message":"private-overwritten-value","message":"Too Many Requests"}}';
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    if(++calls<=15){
      const body=calls===1?rawError:calls===3?largeError:calls===4?duplicateKeyError:JSON.stringify({error:{type:'rate_limit_exceeded',
        message:'Rate limit reached for bearer credential-should-never-appear on tokens per min (TPM). Please try again in 2.3s.',
        api_key:'sk-secret-value'}});
      res.writeHead(429,{'content-encoding':'gzip','retry-after':'537','x-oai-request-id':`req_${calls}`,
        'cf-ray':'0123456789abcde0-YYZ','authorization':'Bearer secret-header'});
      res.end(gzipSync(body));
      return;
    }
    res.writeHead(200,{'content-type':'text/event-stream','content-encoding':'gzip'});
    res.write(gzipSync('event: response.completed\n'));
    responseStarted();
    allowEnd.then(()=>res.end(gzipSync('data: {"type":"response.completed"}\n\n')));
  });
  t.after(()=>upstream.close());
  const {events,onRateLimit}=eventSink();
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
  t.after(()=>proxy.close());

  let sawHeaders;
  const headersArrived=new Promise(resolve=>{sawHeaders=resolve;});
  const response=postJson(`${proxy.baseUrl}/responses`,{private:'request'},turnHeaders('thread-a','turn-a'),sawHeaders);
  await Promise.all([started,headersArrived]);
  proxy.finishTurn('thread-a','turn-a','ended');
  assert.equal(events.length,15);
  assert.ok(events.every(row=>row.kind==='attempt'&&row.thread_id==='thread-a'&&row.turn_id==='turn-a'));
  assert.deepEqual(events.map(row=>row.attempt),Array.from({length:15},(_,index)=>index+1));
  assert.equal(events[0].error_body,rawError);
  assert.equal(events[0].retry_after,'537');
  assert.equal(events[0].upstream_request_id,'req_1');
  assert.equal(events[0].cf_ray,'0123456789abcde0-YYZ');
  assert.equal(events[1].error_body_redacted,true);
  assert.equal(JSON.parse(events[1].error_body).error.message,
    'Rate limit reached [redacted] tokens per min (TPM). Please try again in 2.3s.');
  assert.equal(events[2].error_body_bytes,Buffer.byteLength(largeError));
  assert.equal(events[2].error_body_redacted,true);
  assert.deepEqual(JSON.parse(events[2].error_body),{error:{code:'capacity_exceeded',
    message:'This model is currently at capacity [redacted] Please try again in 15s.'}});
  assert.equal(events[3].error_body_redacted,true);
  assert.doesNotMatch(JSON.stringify(events),/credential-should-never-appear|secret-(?:value|header)|private-overwritten-value/);
  releaseResponse();
  assert.equal((await response).statusCode,200);

  const summary=await captureEvent(events,row=>row.kind==='summary');
  assert.equal(summary.sampling_complete,true);
  assert.equal(summary.outcome,'recovered');
  assert.equal(summary.attempt,15);
  assert.ok(events.every(row=>row.request_id===summary.request_id));
  assert.ok(summary.final_attempt_ms>=0);
  assert.ok(summary.rejected_ms>=0);
  assert.ok(summary.elapsed_ms>=summary.final_attempt_ms);
});

test('WS upgrade and fragmented 429 frames share their proven turn with HTTP fallback',async t=>{
  let upgrades=0;
  let successfulSocket;
  const error={type:'error',status:429,headers:{'Retry-After':'452','x-oai-request-id':'req_frame'},
    error:{code:'rate_limit_exceeded',message:'Too Many Requests'}};
  const upstream=await startUpstream((req,res)=>{req.resume();completeStream(res);},(req,socket)=>{
    assert.equal(req.headers['sec-websocket-extensions'],undefined);
    if(++upgrades===1){
      const raw=gzipSync(JSON.stringify(error));
      socket.end(Buffer.concat([Buffer.from('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n'+
        `Retry-After: 610\r\nContent-Encoding: gzip\r\nContent-Length: ${raw.length}\r\n\r\n`),raw]));
      return;
    }
    successfulSocket=socket;
    acceptWebSocket(req,socket);
    let seen=0;
    socket.on('data',chunk=>{
      seen+=chunk.length;
      // The complete client request reaches the fake upstream unchanged.
      const outgoingLength=Buffer.byteLength(JSON.stringify({type:'response.create',
        client_metadata:{thread_id:'thread-ws',turn_id:'turn-ws'},input:'private prompt'}))+12;
      if(seen!==outgoingLength)return;
      const frame=JSON.stringify(error);
      socket.write(encodeWebSocketFrame(frame.slice(0,20),{fin:false}));
      socket.write(encodeWebSocketFrame(Buffer.alloc(0),{opcode:9}));
      socket.write(encodeWebSocketFrame(frame.slice(20),{opcode:0}));
    });
  });
  t.after(()=>upstream.close());
  const {events,onRateLimit}=eventSink();
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
  t.after(()=>proxy.close());
  const headers=turnHeaders('thread-ws','turn-ws');
  const url=`${proxy.baseUrl}/responses`;

  const handshake=await openWebSocket(url,headers);
  assert.equal(handshake.res.statusCode,429);
  assert.equal(handshake.res.headers['retry-after'],'0');
  assert.equal(events[0].retry_after,'610');
  assert.equal(events[0].stage,'upgrade');

  const connected=await openWebSocket(url,headers);
  assert.equal(connected.res.statusCode,101);
  assert.equal(events.length,1);
  const chunks=[];
  connected.socket.on('data',chunk=>chunks.push(chunk));
  const received=new Promise(resolve=>connected.socket.on('data',()=>{
    if(Buffer.concat(chunks).includes('"retry-after":"0"'))resolve();
  }));
  outgoingSample(connected.socket,'thread-ws','turn-ws');
  const frame=await captureEvent(events,row=>row.stage==='frame');
  assert.equal(frame.retry_after,'452');
  assert.equal(frame.upstream_request_id,'req_frame');
  assert.equal(frame.request_id,events[0].request_id);
  assert.equal(frame.attempt,2);
  assert.ok(frame.attempt_ms>=0);
  await received;
  assert.match(Buffer.concat(chunks).toString(),/"retry-after":"0"/);
  connected.socket.destroy();
  successfulSocket.destroy();
  assert.equal(events.length,2);

  assert.equal((await postJson(url,{},headers)).statusCode,200);
  const summary=await captureEvent(events,row=>row.kind==='summary');
  assert.equal(summary.transport,'http');
  assert.equal(summary.request_id,frame.request_id);
  assert.equal(summary.attempt,2);
  assert.equal(summary.sampling_complete,true);
});

test('WS reused connection binds errors to response.create metadata and created alone cannot release sampling',async t=>{
  let upstreamSocket;
  const upstream=await startUpstream(undefined,(req,socket)=>{
    upstreamSocket=socket;
    acceptWebSocket(req,socket);
  });
  t.after(()=>upstream.close());
  const {events,onRateLimit}=eventSink();
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
  t.after(()=>proxy.close());
  const {socket}=await openWebSocket(`${proxy.baseUrl}/responses`,turnHeaders('thread-1','old-turn'));
  socket.resume();
  const outgoingLength=Buffer.byteLength(JSON.stringify({type:'response.create',
    client_metadata:{thread_id:'thread-1',turn_id:'current-turn'},input:'private prompt'}))+12;
  const sendSample=async()=>{
    let bytes=0;
    const forwarded=new Promise(resolve=>{
      const observe=chunk=>{if((bytes+=chunk.length)>=outgoingLength){upstreamSocket.off('data',observe);resolve();}};
      upstreamSocket.on('data',observe);
    });
    outgoingSample(socket,'thread-1','current-turn');
    await forwarded;
  };
  await sendSample();
  upstreamSocket.write(encodeWebSocketFrame('{"type":"error","status":429,"error":{"code":"rate_limit_exceeded"}}'));
  const rejected=await captureEvent(events,row=>row.kind==='attempt');
  assert.equal(rejected.turn_id,'current-turn');
  await sendSample();
  upstreamSocket.write(encodeWebSocketFrame('{"type":"response.created"}'));
  await new Promise(resolve=>socket.once('data',resolve));
  assert.equal(events.length,1);
  upstreamSocket.write(encodeWebSocketFrame('{"type":"response.done","response":{"status":"failed"}}'));
  await new Promise(resolve=>socket.once('data',resolve));
  assert.equal(events.length,1);
  await sendSample();
  upstreamSocket.write(encodeWebSocketFrame('{"type":"response.completed"}'));
  const summary=await captureEvent(events,row=>row.kind==='summary');
  assert.equal(summary.request_id,rejected.request_id);
  assert.equal(summary.outcome,'recovered');
  assert.equal(summary.sampling_complete,true);
  socket.destroy();
  upstreamSocket.destroy();
});

test('empty HTTP 200 and Stop during an incomplete 429 never report a completed sample',async t=>{
  const calls=new Map();
  let blocked;
  let releaseBlocked;
  const blockedStarted=new Promise(resolve=>{releaseBlocked=resolve;});
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    const thread=req.headers['thread-id'];
    const count=(calls.get(thread)??0)+1;
    calls.set(thread,count);
    if(thread==='thread-empty'&&count===2){res.writeHead(200);res.end();return;}
    res.writeHead(429,{'retry-after':'200','x-oai-request-id':`req_${count}`});
    if(thread==='thread-stop'&&count===2){
      blocked=res.socket;
      res.flushHeaders();
      releaseBlocked();
      return;
    }
    res.end('Too Many Requests');
  });
  t.after(()=>upstream.close());
  const {events,onRateLimit}=eventSink();
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
  t.after(()=>proxy.close());
  const url=`${proxy.baseUrl}/responses`;
  await postJson(url,{},turnHeaders('thread-empty','turn-empty'));
  const end=await captureEvent(events,row=>row.thread_id==='thread-empty'&&row.kind==='summary');
  assert.equal(end.sampling_complete,false);
  assert.equal(end.outcome,'ended');
  const aborted=postJson(url,{},turnHeaders('thread-stop','turn-stop')).catch(()=>{});
  await blockedStarted;
  // The 429 headers have to reach the proxy before it can report the partial observation.
  while(blocked.writableLength>0)await new Promise(resolve=>setImmediate(resolve));
  await new Promise(resolve=>setTimeout(resolve,30));
  await proxy.close();
  await aborted;
  const attempt=events.find(row=>row.thread_id==='thread-stop'&&row.attempt===2&&row.kind==='attempt');
  assert.equal(attempt.error_body_incomplete,true);
  assert.equal(attempt.upstream_request_id,'req_2');
  const stop=events.find(row=>row.thread_id==='thread-stop'&&row.kind==='summary');
  assert.equal(stop.outcome,'aborted');
  assert.equal(stop.attempt,2);
  assert.equal(stop.sampling_complete,false);
  assert.equal(calls.get('thread-stop'),2);
});

test('HTTP accepts a complete split SSE event over 64 KiB and rejects header-only, malformed and failed events',async t=>{
  const responseText={
    valid:'event: response.completed\ndata: '+JSON.stringify({type:'response.completed',
      response:{status:'completed',output:'好'.repeat(45_000)}})+'\n\n',
    header:'event: response.completed\n\n',
    invalid:'event: response.completed\ndata: {"type":"response.completed"\n\n',
    partial:'event: response.completed\ndata: {"type":"response.completed"}\n',
    failed:'event: response.completed\ndata: {"type":"response.completed","response":{"status":"failed"}}\n\n',
  };
  const attempts=new Set();
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    const identity=req.headers['thread-id'];
    if(!attempts.has(identity)){
      attempts.add(identity);
      res.writeHead(429);res.end('Too Many Requests');return;
    }
    const response=Buffer.from(responseText[identity]);
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(let index=0;index<response.length;index+=2047)res.write(response.subarray(index,index+2047));
    res.end();
  });
  t.after(()=>upstream.close());
  const {events,onRateLimit}=eventSink();
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
  t.after(()=>proxy.close());

  for(const identity of Object.keys(responseText)){
    const response=await postJson(`${proxy.baseUrl}/responses`,{},turnHeaders(identity,'turn1'));
    assert.equal(response.text,responseText[identity]);
    const summary=await captureEvent(events,row=>row.kind==='summary'&&row.thread_id===identity);
    assert.equal(summary.sampling_complete,identity==='valid');
  }
});

test('HTTP retries past 30 transient 429s with interleaved header/mid-body resets and a fresh socket every hit',
  {timeout:10000},async()=>{
    const expectedPayload=JSON.stringify({probe:'fresh-socket',seq:37});
    const identity={thread_id:'thread-reset',turn_id:'turn-reset',request_kind:'turn'};
    const requestHeaders={
      authorization:'Bearer test-authorization',
      'x-codex-turn-state':'turn-state-reset',
      'x-codex-turn-metadata':JSON.stringify(identity),
      'thread-id':identity.thread_id,
    };
    const full429=jsonBodyOfLength({type:'error',status:429,
      error:{type:'rate_limit_exceeded',message:'transient'}},128);
    const preHeaderHits=new Set([1,13,33]),midBodyHits=new Set([3,23]);
    const observations=[],uniqueSockets=new Set();
    let totalHits=0,responseGate=null;
    const upstream=await startKeepAliveUpstream((req,res)=>{
      const hit=++totalHits;
      uniqueSockets.add(req.socket);
      const chunks=[];
      req.on('data',chunk=>chunks.push(Buffer.from(chunk)));
      req.on('end',()=>{
        observations.push({hit,headers:{...req.headers},body:Buffer.concat(chunks).toString('utf8')});
        if(preHeaderHits.has(hit)){req.socket.destroy();return;}
        if(midBodyHits.has(hit)){
          const responseStarted=responseGate.started();
          req.socket.write(PARTIAL_429);
          responseStarted.then(()=>setImmediate(()=>{
            if(!req.socket.destroyed)req.socket.destroy();
          }),()=>req.socket.destroy());
          return;
        }
        if(hit>=37){completeStream(res);return;}
        res.writeHead(429,{'content-type':'application/json','retry-after':'537',
          'content-length':String(full429.length)});
        res.end(full429);
      });
    });
    responseGate=watchUpstreamResponseStart(upstream.port);
    let proxy=null;
    try{
      const {events,onRateLimit}=eventSink();
      proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
      const response=await postJson(`${proxy.baseUrl}/responses`,JSON.parse(expectedPayload),
        requestHeaders);
      assert.equal(response.statusCode,200);
      assert.match(response.text,/event: response.completed/);
      assert.equal(totalHits,37);
      assert.equal(observations.length,totalHits);
      assert.equal(uniqueSockets.size,totalHits);
      for(const [index,seen] of observations.entries()){
        assert.equal(seen.hit,index+1);
        assert.equal(seen.headers.authorization,requestHeaders.authorization);
        assert.equal(seen.headers['x-codex-turn-state'],requestHeaders['x-codex-turn-state']);
        assert.equal(seen.headers['x-codex-turn-metadata'],requestHeaders['x-codex-turn-metadata']);
        assert.equal(seen.headers['thread-id'],requestHeaders['thread-id']);
        assert.equal(seen.body,expectedPayload);
      }
      const attempts=events.filter(row=>row.kind==='attempt');
      assert.equal(attempts.length,33);
      assert.deepEqual(attempts.map(row=>row.attempt),Array.from({length:33},(_,index)=>index+1));
      assert.ok(attempts.every(row=>row.retry_after==='537'));
      const complete429=attempts.filter(row=>row.error_body_incomplete!==true);
      assert.equal(complete429.length,31);
      assert.ok(complete429.every(row=>row.error_body_bytes===128));
      const incomplete=attempts.filter(row=>row.error_body_incomplete===true);
      assert.equal(incomplete.length,2);
      assert.ok(incomplete.every(row=>row.retry_after==='537'));
      const transportFailures=events.filter(row=>row.kind==='transport_attempt');
      assert.equal(transportFailures.length,3);
      assert.deepEqual(transportFailures.map(row=>row.transport_attempt),[1,2,3]);
      const summary=await captureEvent(events,row=>row.kind==='summary');
      assert.equal(summary.outcome,'recovered');
      assert.equal(summary.attempt,33);
      assert.equal(summary.transport_failures,3);
      assert.equal(summary.sampling_complete,true);
      assert.ok(events.every(row=>row.request_id===summary.request_id));
    }finally{
      responseGate.restore();
      await proxy?.close();
      await upstream.close();
    }
  });

test('hard quota after a transient reset stops, ECONNREFUSED is a 502, and downstream Stop aborts a reset loop',
  {timeout:15000},async()=>{
    const transient=jsonBodyOfLength({type:'error',status:429,
      error:{type:'rate_limit_exceeded',message:'transient'}},128);
    const hardQuota=Buffer.from(JSON.stringify({type:'error',status:429,
      error:{type:'usage_limit_exceeded',message:'quota'}}),'utf8');
    {
      let calls=0;
      const upstream=await startKeepAliveUpstream((req,res)=>{
        req.resume();
        req.on('end',()=>{
          calls++;
          if(calls===1){
            res.writeHead(429,{'content-type':'application/json','retry-after':'537',
              'content-length':String(transient.length)});
            res.end(transient);
            return;
          }
          if(calls===2){req.socket.destroy();return;}
          res.writeHead(429,{'content-type':'application/json','retry-after':'99',
            'content-length':String(hardQuota.length)});
          res.end(hardQuota);
        });
      });
      const {events,onRateLimit}=eventSink();
      let proxy=null;
      try{
        proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
        const response=await postJson(`${proxy.baseUrl}/responses`,{},turnHeaders('thread-quota','turn-quota'));
        assert.equal(response.statusCode,429);
        assert.equal(response.headers['retry-after'],undefined);
        assert.equal(calls,3);
        const transientAttempt=events.find(row=>row.kind==='attempt'&&row.retrying===true);
        assert.equal(transientAttempt.attempt,1);
        const transportAttempt=events.find(row=>row.kind==='transport_attempt');
        assert.equal(transportAttempt.retrying,true);
        assert.equal(transportAttempt.transport_attempt,1);
        const hardAttempt=events.find(row=>row.kind==='attempt'&&row.hard_quota===true);
        assert.equal(hardAttempt.attempt,2);
        assert.equal(hardAttempt.retrying,false);
        assert.equal(hardAttempt.retry_after,'99');
        const summary=await captureEvent(events,row=>row.kind==='summary');
        assert.equal(summary.outcome,'hard_quota');
        assert.equal(summary.attempt,2);
        assert.equal(summary.transport_failures,1);
        assert.equal(summary.sampling_complete,false);
        assert.ok(!events.some(row=>row.kind==='summary'&&row.outcome==='recovered'));
      }finally{
        await proxy?.close();
        await upstream.close();
      }
    }
    {
      const closedUpstream=await startKeepAliveUpstream((_req,res)=>res.end());
      const origin=closedUpstream.origin;
      await closedUpstream.close();
      const {events,onRateLimit}=eventSink();
      let proxy=null;
      try{
        proxy=await startCodexLoopbackProxy({upstreamOrigin:origin,onRateLimit});
        const response=await postJson(`${proxy.baseUrl}/responses`,{},turnHeaders('thread-refused','turn-refused'));
        assert.equal(response.statusCode,502);
        assert.equal(response.text,'Bad Gateway');
        assert.equal(events.length,0);
      }finally{
        await proxy?.close();
      }
    }
    {
      let calls=0;
      let listenerClosed=null;
      const upstream=await startKeepAliveUpstream((req,res)=>{
        req.resume();
        req.on('end',()=>{
          calls++;
          if(calls>1){res.end();return;}
          listenerClosed=upstream.stopListening();
          res.writeHead(429,{'content-type':'application/json','retry-after':'537',
            'content-length':String(transient.length)});
          res.end(transient);
        });
      });
      const {events,onRateLimit}=eventSink();
      let proxy=null;
      try{
        proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
        const response=await postJson(`${proxy.baseUrl}/responses`,{},turnHeaders('thread-refused-after-429','turn-refused-after-429'));
        assert.equal(response.statusCode,502);
        assert.equal(response.text,'Bad Gateway');
        assert.equal(calls,1);
        const attempts=events.filter(row=>row.kind==='attempt');
        assert.equal(attempts.length,1);
        assert.equal(attempts[0].attempt,1);
        assert.equal(attempts[0].retrying,true);
        assert.ok(!events.some(row=>row.kind==='transport_attempt'));
        const summary=await captureEvent(events,row=>row.kind==='summary');
        assert.equal(summary.outcome,'failed');
        assert.equal(summary.attempt,1);
        assert.equal(summary.transport_failures,0);
        assert.equal(summary.sampling_complete,false);
      }finally{
        await proxy?.close();
        if(listenerClosed)await listenerClosed;
        await upstream.close();
      }
    }
    {
      let calls=0;
      const held=Promise.withResolvers(),closed=Promise.withResolvers();
      const upstream=await startKeepAliveUpstream((req,res)=>{
        req.resume();
        req.on('end',()=>{
          calls++;
          if(calls===1){
            res.writeHead(429,{'content-type':'application/json','retry-after':'537',
              'content-length':String(transient.length)});
            res.end(transient);
            return;
          }
          if(calls===2){req.socket.destroy();return;}
          req.socket.once('close',closed.resolve);
          res.writeHead(429,{'content-type':'application/json','retry-after':'537','content-length':'128'});
          res.flushHeaders();
          res.write('{"error":');
          held.resolve();
        });
      });
      const {events,onRateLimit}=eventSink();
      let proxy=null;
      try{
        proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
        const downstream=http.request(`${proxy.baseUrl}/responses`,{method:'POST'});
        downstream.on('error',()=>{});
        downstream.end('{"stop":true}');
        await held.promise;
        const summaryTask=captureEvent(events,row=>row.kind==='summary');
        downstream.destroy();
        const summary=await summaryTask;
        await closed.promise;
        assert.equal(summary.outcome,'aborted');
        assert.equal(summary.sampling_complete,false);
        assert.equal(calls,3);
      }finally{
        await proxy?.close();
        await upstream.close();
      }
    }
  });

test('request context stays fixed during a tracked HTTP series and end-turn only closes the selected thread',async t=>{
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    res.writeHead(429,{'retry-after':'600'});
    res.end('Too Many Requests');
  },(req,socket)=>socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n'+
    'Retry-After: 600\r\nContent-Length: 0\r\n\r\n'));
  t.after(()=>upstream.close());
  const {events}=eventSink();
  let context={runRef:'run-a',episodeId:'episode-a'};
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,maxHttp429Retries:2,
    getRequestContext(){return context;},
    onRateLimit(row){
      events.push(row);
      if(row.stage==='response')context={runRef:'run-b',episodeId:'episode-b'};
    },
  });
  t.after(()=>proxy.close());
  const url=`${proxy.baseUrl}/responses`;
  assert.equal((await postJson(url,{},turnHeaders('thread-1','turn-1'))).statusCode,429);
  assert.deepEqual(events.map(row=>row.context.runRef),Array(4).fill('run-a'));
  await openWebSocket(url,turnHeaders('thread-1','turn-1'));
  await openWebSocket(url,turnHeaders('thread-2','turn-2'));
  proxy.finishTurn('thread-1',null,'failed');
  const summaries=events.filter(row=>row.kind==='summary');
  assert.deepEqual(summaries.map(row=>[row.thread_id,row.context.runRef,row.outcome]),
    [['thread-1','run-a','failed'],['thread-1','run-b','failed']]);
  await proxy.close();
  assert.deepEqual(events.filter(row=>row.kind==='summary').at(-1).context,context);
  assert.equal(events.filter(row=>row.kind==='summary').at(-1).thread_id,'thread-2');
  assert.equal(events.filter(row=>row.kind==='summary').at(-1).outcome,'aborted');
});

test('WS overload without numeric 429, HTTP 503 overload fallback, mid-output response.failed guard, and statusless hard quota',async t=>{
  let upstreamSocket=null,httpCalls=0;
  const upstream=await startUpstream((req,res)=>{
    req.resume();
    req.on('end',()=>{
      httpCalls++;
      if(httpCalls===1){
        res.writeHead(503,{'content-type':'application/json','retry-after':'333','x-oai-request-id':'req_503'});
        res.end(JSON.stringify({error:{type:'service_unavailable_error',code:'server_is_overloaded',
          message:'Our servers are currently overloaded. Please try again later.'}}));
        return;
      }
      completeStream(res);
    });
  },(req,socket)=>{
    upstreamSocket=socket;
    acceptWebSocket(req,socket);
  });
  t.after(()=>upstream.close());
  const {events,onRateLimit}=eventSink();
  const proxy=await startCodexLoopbackProxy({upstreamOrigin:upstream.origin,onRateLimit});
  t.after(()=>proxy.close());

  const url=`${proxy.baseUrl}/responses`;
  const headers=turnHeaders('thread-ov','turn-ov');
  const {socket}=await openWebSocket(url,headers);
  t.after(()=>socket.destroy());

  const nextFrameText=()=>new Promise(resolve=>{
    socket.once('data',chunk=>{
      const second=chunk[1]&0x7f;
      const hdr=second===126?4:2;
      resolve(chunk.subarray(hdr).toString('utf8'));
    });
  });
  const sendSample=async(turnId)=>{
    const outgoingLength=Buffer.byteLength(JSON.stringify({type:'response.create',
      client_metadata:{thread_id:'thread-ov',turn_id:turnId},input:'private prompt'}))+12;
    let bytes=0;
    const arrived=new Promise(resolve=>{
      const onData=chunk=>{if((bytes+=chunk.length)>=outgoingLength){upstreamSocket.off('data',onData);resolve();}};
      upstreamSocket.on('data',onData);
    });
    outgoingSample(socket,'thread-ov',turnId);
    await arrived;
  };

  // 1. WS overload frame without status=429 rewrites retry-after to 0 and records overload_classification
  await sendSample('turn-ov');
  const frameTask1=nextFrameText();
  upstreamSocket.write(encodeWebSocketFrame(JSON.stringify({
    type:'error',headers:{'retry-after':'333','x-oai-request-id':'req_ws_ov'},
    error:{type:'service_unavailable_error',code:'server_is_overloaded',
      message:'Our servers are currently overloaded. Please try again later.',token:'sk-private-secret'},
  })));
  const rewritten1=JSON.parse(await frameTask1);
  assert.equal(rewritten1.headers['retry-after'],'0');
  assert.equal(rewritten1.error.headers['retry-after'],'0');

  // 2. HTTP 503 overload fallback shares the same episode request_id and retries immediately to 200 OK
  const fallbackRes=await postJson(url,{},headers);
  assert.equal(fallbackRes.statusCode,200);
  assert.equal(httpCalls,2);
  const ovSummary=await captureEvent(events,row=>row.kind==='summary'&&row.turn_id==='turn-ov');
  const ovAttempts=events.filter(row=>row.kind==='attempt'&&row.turn_id==='turn-ov');
  assert.equal(ovAttempts.length,2);
  assert.equal(ovAttempts[0].match_branch,'overload_classification');
  assert.equal(ovAttempts[0].http_status,null);
  assert.equal(ovAttempts[0].frame_type,'error');
  assert.equal(ovAttempts[0].error_code,'server_is_overloaded');
  assert.equal(ovAttempts[1].match_branch,'overload_classification');
  assert.equal(ovAttempts[1].http_status,503);
  assert.equal(ovSummary.outcome,'recovered');
  assert.equal(ovSummary.sampling_complete,true);
  assert.ok(ovAttempts.every(row=>row.request_id===ovSummary.request_id));
  assert.doesNotMatch(JSON.stringify(ovAttempts),/sk-private-secret/);

  // 3. response.failed before output injects retry-after 0, but after output delta does not force retry
  await sendSample('turn-rf-clean');
  const rfCleanTask=nextFrameText();
  upstreamSocket.write(encodeWebSocketFrame(JSON.stringify({
    type:'response.failed',response:{status:'failed',error:{code:'server_is_overloaded',message:'Selected model is at capacity.'}},
  })));
  const rfClean=JSON.parse(await rfCleanTask);
  assert.equal(rfClean.response.error.headers['retry-after'],'0');

  await sendSample('turn-rf-partial');
  const deltaTask=nextFrameText();
  upstreamSocket.write(encodeWebSocketFrame(JSON.stringify({type:'response.output_text.delta',delta:'partial'})));
  await deltaTask;
  const rfPartialTask=nextFrameText();
  upstreamSocket.write(encodeWebSocketFrame(JSON.stringify({
    type:'response.failed',response:{status:'failed',error:{code:'server_is_overloaded',message:'Selected model is at capacity.'}},
  })));
  const rfPartial=JSON.parse(await rfPartialTask);
  assert.equal(rfPartial.response.error.headers?.['retry-after'],undefined);

  // 4. Hard quota without numeric 429 strips retry-after and fails fast
  await sendSample('turn-hq');
  const hqTask=nextFrameText();
  upstreamSocket.write(encodeWebSocketFrame(JSON.stringify({
    type:'error',headers:{'retry-after':'3600'},
    error:{type:'usage_limit_reached',code:'usage_limit_reached',headers:{'retry-after':'3600'},
      message:"You've hit your usage limit."},
  })));
  const hqFrame=JSON.parse(await hqTask);
  assert.equal(hqFrame.headers['retry-after'],undefined);
  assert.equal(hqFrame.error.headers['retry-after'],undefined);
  const hqSummary=await captureEvent(events,row=>row.kind==='summary'&&row.turn_id==='turn-hq');
  assert.equal(hqSummary.outcome,'hard_quota');
  socket.destroy();
  upstreamSocket?.destroy();
});

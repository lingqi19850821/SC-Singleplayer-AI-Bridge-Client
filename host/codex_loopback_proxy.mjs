import http from 'node:http';
import https from 'node:https';
import {Buffer} from 'node:buffer';
import {gunzipSync,inflateSync,inflateRawSync,brotliDecompressSync} from 'node:zlib';
import {performance} from 'node:perf_hooks';
import {completedWebSocketSampling,createRateLimitTelemetry,observeHttpSampling,requestIdentity} from './codex_429_telemetry.mjs';

const HARD_QUOTA_CODES=new Set(['usage_limit_reached','usage_limit_exceeded','insufficient_quota',
  'billing_hard_limit_reached','quota_exceeded','organization_usage_limit_exceeded',
  'organization_spend_limit_exceeded','api_key_spend_limit_exceeded','project_spend_limit_exceeded',
  'session_budget_exceeded','budget_reached','usage_not_included']);
const MAX_FRAGMENT_BYTES=4*1024*1024;
const HARD_QUOTA_MESSAGE=/(?:You(?:'|\u2019)ve hit your usage limit|(?:your )?account has reached the usage limit|Quota exceeded\.\s*Check your plan and billing details|has reached its spend limit)/i;
const TRANSIENT_OVERLOAD_CODES=new Set(['server_is_overloaded','server_overloaded','overloaded_error',
  'overloaded','model_overloaded','engine_overloaded','engineoverloaded','capacity_exceeded',
  'model_at_capacity','policy_capacity_unavailable','rate_limit_exceeded','rate_limit_error',
  'rate_limit_reached','request_rate_limit_exceeded','too_many_requests','temporarily_unavailable',
  'service_unavailable','service_unavailable_error','resource_exhausted','upstream_overloaded']);
const TRANSIENT_OVERLOAD_MESSAGE=/\b(?:too many requests|(?:request )?rate limit (?:reached|exceeded)|rate limited|(?:our )?servers are currently overloaded|server (?:is )?overloaded|temporarily overloaded|(?:selected |the |this )?model is (?:currently )?at capacity|policy-restricted capacity is unavailable|(?:experiencing )?high demand(?: for this model)?)\b/i;
const WS_OUTPUT_EVENT=/"type"\s*:\s*"response\.(?:output_item\.|content_part\.|output_text\.|function_call_arguments\.|custom_tool_call_input\.|audio\.)/;
const WS_INSPECT_EVENT=/"type"\s*:\s*"(?:error|response\.(?:created|completed|done|failed|incomplete))"/;
const NON_RETRYABLE_TRANSPORT_CODES=new Set(['ECONNREFUSED','ENOTFOUND','EACCES','EINVAL']);
const NON_RETRYABLE_TRANSPORT_PREFIX=/^(?:ERR_INVALID_|CERT_|ERR_TLS_CERT_|UNABLE_TO_VERIFY_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|HOSTNAME_MISMATCH)/;
const RETRYABLE_TRANSPORT_CODES=new Set(['ECONNRESET','EPIPE','ETIMEDOUT','ECONNABORTED','UND_ERR_SOCKET']);
const RETRYABLE_TRANSPORT_MESSAGE=/socket hang up|premature close|aborted|client network socket disconnected|tls handshake timeout/i;

function headerValues(value){
  if(value===undefined)return [];
  return Array.isArray(value)?value:[value];
}

function removeHeader(headers,name){
  if(!headers||typeof headers!=='object'||Array.isArray(headers))return;
  const wanted=name.toLowerCase();
  for(const key of Object.keys(headers))if(key.toLowerCase()===wanted)delete headers[key];
}

function retryAfterZero(headers){
  const next={};
  if(headers&&typeof headers==='object'&&!Array.isArray(headers)){
    for(const [key,value] of Object.entries(headers))
      if(key.toLowerCase()!=='retry-after')next[key]=value;
  }
  next['retry-after']='0';
  return next;
}

function stripRetryAfter(headers){
  removeHeader(headers,'retry-after');
  return headers;
}

function parseJson(text){
  try{return JSON.parse(text);}catch{return null;}
}

function sourceText(bodyText){
  if(typeof bodyText==='string')return bodyText;
  if(Buffer.isBuffer(bodyText))return bodyText.toString('utf8');
  return '';
}

function hasHeader(headers,wanted){
  if(!headers||typeof headers!=='object'||Array.isArray(headers))return false;
  const lower=wanted.toLowerCase();
  return Object.keys(headers).some(key=>key.toLowerCase()===lower&&headers[key]!==undefined&&
    headers[key]!==null&&String(headers[key]).trim()!=='');
}

function extractNumericStatus(...candidates){
  for(const value of candidates){
    if(Number.isInteger(value)&&value>=100&&value<=599)return value;
  }
  return null;
}

export function isHardQuotaExhausted(bodyText,parsedJson){
  const text=sourceText(bodyText);
  let parsed=parsedJson;
  if(!parsed&&text)parsed=parseJson(text);
  const inner=parsed?.error&&typeof parsed.error==='object'?parsed.error:null;
  const respErr=parsed?.response?.error&&typeof parsed.response.error==='object'?parsed.response.error:null;
  const codes=[parsed?.code,parsed?.type,inner?.code,inner?.type,respErr?.code,respErr?.type]
    .filter(value=>typeof value==='string').map(value=>value.toLowerCase());
  if(codes.some(value=>HARD_QUOTA_CODES.has(value)))return true;
  return [text,parsed?.message,inner?.message,respErr?.message]
    .some(value=>typeof value==='string'&&HARD_QUOTA_MESSAGE.test(value));
}

export function isTransientOverloadOrRateLimit(bodyText,parsedJson,{httpStatus=null,headers=null}={}){
  const text=sourceText(bodyText);
  let parsed=parsedJson;
  if(!parsed&&text)parsed=parseJson(text);
  const inner=parsed?.error&&typeof parsed.error==='object'?parsed.error:null;
  const respErr=parsed?.response?.error&&typeof parsed.response.error==='object'?parsed.response.error:null;
  const topType=typeof parsed?.type==='string'&&parsed.type!=='error'&&parsed.type!=='response.failed'?parsed.type:null;
  const codes=[parsed?.code,topType,inner?.code,inner?.type,respErr?.code,respErr?.type]
    .filter(value=>typeof value==='string').map(value=>value.toLowerCase());
  if(codes.some(value=>TRANSIENT_OVERLOAD_CODES.has(value)))return true;
  if([parsed?.status,inner?.status,respErr?.status].some(value=>typeof value==='string'&&value.trim()==='429'))
    return true;
  const messages=[parsed?.message,inner?.message,respErr?.message,typeof parsed?.error==='string'?parsed.error:null];
  if(messages.some(value=>typeof value==='string'&&TRANSIENT_OVERLOAD_MESSAGE.test(value)))return true;
  if(!parsed&&text&&TRANSIENT_OVERLOAD_MESSAGE.test(text))return true;
  if(httpStatus===529)return true;
  if(httpStatus===503&&(hasHeader(headers,'retry-after')||hasHeader(parsed?.headers,'retry-after')||
    hasHeader(inner?.headers,'retry-after')||hasHeader(respErr?.headers,'retry-after')))return true;
  return false;
}

function classifyRejection({text='',parsed=null,transportStatus=null,headers=null}={}){
  const inner=parsed?.error&&typeof parsed.error==='object'?parsed.error:null;
  const respErr=parsed?.response?.error&&typeof parsed.response.error==='object'?parsed.response.error:null;
  const httpStatus=extractNumericStatus(transportStatus,parsed?.status,inner?.status,respErr?.status);
  const numeric429=transportStatus===429||parsed?.status===429||inner?.status===429||respErr?.status===429;
  const hardQuota=isHardQuotaExhausted(text,parsed);
  const transient=!hardQuota&&(numeric429||isTransientOverloadOrRateLimit(text,parsed,{httpStatus,headers}));
  if(!hardQuota&&!numeric429&&!transient)return null;
  const matchBranch=hardQuota?'hard_quota':numeric429?'status_429':'overload_classification';
  const topType=typeof parsed?.type==='string'&&parsed.type!=='error'&&parsed.type!=='response.failed'?parsed.type:null;
  return {
    httpStatus,
    hardQuota,
    retrying:!hardQuota,
    matchBranch,
    rawErrorType:inner?.type??respErr?.type??topType??null,
    rawErrorCode:inner?.code??respErr?.code??parsed?.code??null,
  };
}

export function isRetryableTransportError(error){
  if(!error)return false;
  const code=typeof error.code==='string'?error.code:null;
  if(code&&(NON_RETRYABLE_TRANSPORT_CODES.has(code)||NON_RETRYABLE_TRANSPORT_PREFIX.test(code)))return false;
  if(code&&RETRYABLE_TRANSPORT_CODES.has(code))return true;
  return typeof error.message==='string'&&RETRYABLE_TRANSPORT_MESSAGE.test(error.message);
}

export function decodeBodyForInspection(buffer,contentEncoding){
  let output=buffer;
  if(!contentEncoding)return output;
  const encodings=String(contentEncoding).split(',').map(value=>value.trim().toLowerCase())
    .filter(Boolean).reverse();
  for(const encoding of encodings){
    try{
      if(encoding==='gzip'||encoding==='x-gzip')output=gunzipSync(output);
      else if(encoding==='deflate'){
        try{output=inflateSync(output);}catch{output=inflateRawSync(output);}
      }else if(encoding==='br')output=brotliDecompressSync(output);
      else return buffer;
    }catch{return buffer;}
  }
  return output;
}

export function encodeWebSocketFrame(payload,{fin=true,opcode=1}={}){
  const body=Buffer.isBuffer(payload)?payload:Buffer.from(payload);
  const length=body.length;
  let header;
  if(length<126){
    header=Buffer.alloc(2);header[0]=(fin?0x80:0)|(opcode&0x0f);header[1]=length;
  }else if(length<=0xffff){
    header=Buffer.alloc(4);header[0]=(fin?0x80:0)|(opcode&0x0f);header[1]=126;
    header.writeUInt16BE(length,2);
  }else{
    header=Buffer.alloc(10);header[0]=(fin?0x80:0)|(opcode&0x0f);header[1]=127;
    header.writeBigUInt64BE(BigInt(length),2);
  }
  return Buffer.concat([header,body]);
}

function rewriteTextPayload(payload,observe,{sawOutput=false,onOutput=null}={}){
  const text=payload.toString('utf8');
  if(!WS_INSPECT_EVENT.test(text)){
    if(onOutput&&WS_OUTPUT_EVENT.test(text))onOutput();
    return null;
  }
  const parsed=parseJson(text);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
  if(onOutput&&typeof parsed.type==='string'&&
    /^response\.(?:output_item\.|content_part\.|output_text\.|function_call_arguments\.|custom_tool_call_input\.|audio\.)/.test(parsed.type)){
    onOutput();
    return null;
  }
  if(parsed.type!=='error'&&parsed.type!=='response.failed'){
    observe?.(parsed,null);
    return null;
  }
  const classification=classifyRejection({text,parsed});
  if(!classification){
    observe?.(parsed,null);
    return null;
  }
  const existingRetryHeader=hasHeader(parsed.headers,'retry-after')||
    hasHeader(parsed.error?.headers,'retry-after')||
    hasHeader(parsed.response?.error?.headers,'retry-after');
  const canRewriteRetry=!classification.hardQuota&&
    (parsed.type==='error'?(!sawOutput||existingRetryHeader):!sawOutput);
  const retrying=!classification.hardQuota&&canRewriteRetry;
  observe?.(parsed,text,{...classification,retrying,frameType:parsed.type});
  if(classification.hardQuota){
    if(parsed.headers&&typeof parsed.headers==='object'&&!Array.isArray(parsed.headers))
      stripRetryAfter(parsed.headers);
    if(parsed.error?.headers&&typeof parsed.error.headers==='object'&&!Array.isArray(parsed.error.headers))
      stripRetryAfter(parsed.error.headers);
    if(parsed.response?.headers&&typeof parsed.response.headers==='object'&&!Array.isArray(parsed.response.headers))
      stripRetryAfter(parsed.response.headers);
    if(parsed.response?.error?.headers&&typeof parsed.response.error.headers==='object'&&!Array.isArray(parsed.response.error.headers))
      stripRetryAfter(parsed.response.error.headers);
    return Buffer.from(JSON.stringify(parsed),'utf8');
  }
  if(!canRewriteRetry)return null;
  if(parsed.type==='response.failed'){
    if(parsed.response?.error&&typeof parsed.response.error==='object'&&!Array.isArray(parsed.response.error))
      parsed.response.error.headers=retryAfterZero(parsed.response.error.headers);
    parsed.headers=retryAfterZero(parsed.headers);
  }else{
    if(parsed.error&&typeof parsed.error==='object'&&!Array.isArray(parsed.error))
      parsed.error.headers=retryAfterZero(parsed.error.headers);
    parsed.headers=retryAfterZero(parsed.headers);
  }
  return Buffer.from(JSON.stringify(parsed),'utf8');
}

function unmaskPayload(frame,headerBytes,payloadBytes){
  const payload=Buffer.from(frame.subarray(headerBytes,headerBytes+payloadBytes));
  const mask=frame.subarray(headerBytes-4,headerBytes);
  for(let index=0;index<payload.length;index++)payload[index]^=mask[index&3];
  return payload;
}

class WebSocketFrameTransformer {
  constructor(write,inspectText=rewriteTextPayload,observerOnly=false){
    this.write=write;this.buffer=Buffer.alloc(0);
    this.fragments=null;this.fragmentBytes=0;this.fragmentsPassthrough=false;
    this.inspectText=inspectText;this.observerOnly=observerOnly;this.skipBytes=0;
  }
  push(chunk){
    if(!chunk?.length)return;
    if(this.skipBytes){
      const skipped=Math.min(this.skipBytes,chunk.length);
      this.skipBytes-=skipped;chunk=chunk.subarray(skipped);
      if(!chunk.length)return;
    }
    this.buffer=this.buffer.length?Buffer.concat([this.buffer,chunk]):Buffer.from(chunk);
    this.drain();
  }
  drain(){
    while(this.buffer.length>=2){
      const first=this.buffer[0],second=this.buffer[1];
      const fin=(first&0x80)!==0,rsv=(first&0x70)>>4,opcode=first&0x0f;
      const masked=(second&0x80)!==0;
      let payloadBytes=second&0x7f,headerBytes=2;
      if(payloadBytes===126){
        if(this.buffer.length<4)return;
        payloadBytes=this.buffer.readUInt16BE(2);headerBytes=4;
      }else if(payloadBytes===127){
        if(this.buffer.length<10)return;
        const large=this.buffer.readBigUInt64BE(2);
        if(large>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('WebSocket frame is too large');
        payloadBytes=Number(large);headerBytes=10;
      }
      if(masked)headerBytes+=4;
      const total=headerBytes+payloadBytes;
      if(this.observerOnly&&payloadBytes>MAX_FRAGMENT_BYTES){
        this.flushFragmentsRaw();
        this.fragmentsPassthrough=!fin;
        this.skipBytes=Math.max(0,total-this.buffer.length);
        this.buffer=this.buffer.subarray(total);
        continue;
      }
      if(this.buffer.length<total)return;
      const frame=Buffer.from(this.buffer.subarray(0,total));
      this.buffer=this.buffer.subarray(total);
      this.frame({frame,fin,rsv,opcode,masked,headerBytes,payloadBytes});
    }
  }
  frame({frame,fin,rsv,opcode,masked,headerBytes,payloadBytes}){
    if(opcode>=0x8){
      // Control frames are independent of an unfinished data message. The
      // buffered fragments have not reached the client yet, so forwarding the
      // control frame now is RFC-correct and still lets a later fragmented 429
      // payload be reassembled and rewritten.
      this.write(frame);
      return;
    }
    if(rsv!==0){
      this.flushFragmentsRaw();
      this.write(frame);
      if(opcode===0x1||opcode===0x2)this.fragmentsPassthrough=!fin;
      else if(opcode===0x0&&fin)this.fragmentsPassthrough=false;
      return;
    }
    const payload=masked?unmaskPayload(frame,headerBytes,payloadBytes):
      Buffer.from(frame.subarray(headerBytes,headerBytes+payloadBytes));
    if(opcode===0x2){
      this.flushFragmentsRaw();
      this.write(frame);
      this.fragmentsPassthrough=!fin;
      return;
    }
    if(opcode===0x1){
      if(this.fragments){
        this.flushFragmentsRaw();
        this.fragmentsPassthrough=true;
        this.write(frame);
        if(fin)this.fragmentsPassthrough=false;
        return;
      }
      if(this.fragmentsPassthrough){
        this.write(frame);
        if(fin)this.fragmentsPassthrough=false;
        return;
      }
      if(fin){
        const rewritten=this.inspectText(payload);
        this.write(rewritten?encodeWebSocketFrame(rewritten):frame);
        return;
      }
      this.fragments=[];this.fragmentBytes=0;
      this.addFragment(frame,payload,false);
      return;
    }
    if(opcode===0x0){
      if(this.fragmentsPassthrough){
        this.write(frame);
        if(fin)this.fragmentsPassthrough=false;
        return;
      }
      if(!this.fragments){
        this.write(frame);
        return;
      }
      this.addFragment(frame,payload,fin);
      return;
    }
    this.flushFragmentsRaw();
    this.write(frame);
  }
  addFragment(frame,payload,fin){
    if(this.fragmentBytes+payload.length>MAX_FRAGMENT_BYTES){
      this.flushFragmentsRaw();
      this.write(frame);
      this.fragmentsPassthrough=!fin;
      return;
    }
    this.fragments.push({frame,payload});this.fragmentBytes+=payload.length;
    if(!fin)return;
    const combined=Buffer.concat(this.fragments.map(item=>item.payload));
    const rewritten=this.inspectText(combined);
    if(rewritten)this.write(encodeWebSocketFrame(rewritten));
    else for(const item of this.fragments)this.write(item.frame);
    this.fragments=null;this.fragmentBytes=0;
  }
  flushFragmentsRaw(){
    if(!this.fragments)return;
    for(const item of this.fragments)this.write(item.frame);
    this.fragments=null;this.fragmentBytes=0;
  }
}

function rawSwitchingProtocols(rawHeaders){
  const lines=['HTTP/1.1 101 Switching Protocols'];
  for(let index=0;index<rawHeaders.length;index+=2){
    const name=rawHeaders[index],value=rawHeaders[index+1];
    if(String(name).toLowerCase()==='sec-websocket-extensions')continue;
    lines.push(`${name}: ${value}`);
  }
  return Buffer.from(lines.join('\r\n')+'\r\n\r\n','latin1');
}

function rawHttpResponse(statusCode,statusMessage,headers,body=Buffer.alloc(0)){
  const lines=[`HTTP/1.1 ${statusCode} ${statusMessage??''}`.trimEnd()];
  for(const [name,value] of Object.entries(headers??{}))
    for(const item of headerValues(value))lines.push(`${name}: ${item}`);
  return Buffer.concat([Buffer.from(lines.join('\r\n')+'\r\n\r\n','latin1'),body]);
}

function upstreamWebSocketHeaders(req,origin){
  const headers={...req.headers};
  removeHeader(headers,'sec-websocket-extensions');
  headers.host=origin.host;
  if(headers.origin){
    try{
      const rewritten=new URL(headers.origin);
      rewritten.protocol=origin.protocol;rewritten.host=origin.host;
      headers.origin=rewritten.origin;
    }catch{delete headers.origin;}
  }
  if(!headers.connection)headers.connection='Upgrade';
  if(!headers.upgrade)headers.upgrade='websocket';
  return headers;
}

function upstreamOptions(origin,req,headers,{freshConnection=false}={}){
  const options={
    protocol:origin.protocol,
    hostname:origin.hostname,
    port:origin.port||(origin.protocol==='https:'?443:80),
    method:req.method||'GET',
    path:req.url,
    headers,
  };
  if(freshConnection)options.agent=false;
  return options;
}

function readRequestBody(req){
  return new Promise(resolve=>{
    const chunks=[];let settled=false;
    const finish=value=>{if(settled)return;settled=true;resolve(value);};
    req.on('data',chunk=>chunks.push(Buffer.from(chunk)));
    req.on('end',()=>finish(Buffer.concat(chunks)));
    req.on('aborted',()=>finish(null));
    req.on('error',()=>finish(null));
  });
}

async function readResponseBody(response){
  const chunks=[];
  for await (const chunk of response)chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export async function startCodexLoopbackProxy(options={}){
  const upstreamOrigin=new URL(options.upstreamOrigin??'https://chatgpt.com');
  if(!['http:','https:'].includes(upstreamOrigin.protocol))
    throw new Error('upstreamOrigin must use http: or https:');
  const basePath=typeof options.basePath==='string'?options.basePath:'/backend-api/codex';
  const maxHttp429Retries=options.maxHttp429Retries===Infinity||
    (Number.isSafeInteger(options.maxHttp429Retries)&&options.maxHttp429Retries>=0)?
    options.maxHttp429Retries:Infinity;
  const downstreamSockets=new Set(),upstreamSockets=new Set();
  let closeTask=null;
  const transport=upstreamOrigin.protocol==='https:'?https:http;
  const telemetry=createRateLimitTelemetry(options.onRateLimit,options.getRequestContext);

  const trackUpstreamSocket=socket=>{
    if(!socket||upstreamSockets.has(socket))return;
    upstreamSockets.add(socket);
    socket.once('close',()=>upstreamSockets.delete(socket));
  };

  async function handleHttp(req,res){
    let downstreamAborted=false,currentUpstreamReq=null,currentUpstreamRes=null,observation=null;
    const abort=()=>{
      if(downstreamAborted)return;
      downstreamAborted=true;
      try{currentUpstreamRes?.destroy();}catch{}
      try{currentUpstreamReq?.destroy();}catch{}
      telemetry?.finish(observation,'aborted');
    };
    req.once('aborted',abort);
    res.on('error',()=>{});
    res.once('close',()=>{if(!res.writableEnded)abort();});
    const body=await readRequestBody(req);
    if(body===null||downstreamAborted)return;
    if(telemetry)observation=telemetry.begin('http','response',requestIdentity(req.headers));
    const headers={...req.headers,host:upstreamOrigin.host};
    for(let retryCount=0;;){
      if(downstreamAborted)return;
      if(observation){
        observation.started=performance.now();
        observation.accepted=null;
      }
      const freshConnection=retryCount>0||Boolean(observation?.episode);
      let issued;
      try{
        issued=await new Promise((resolve,reject)=>{
          const upstreamReq=transport.request(upstreamOptions(upstreamOrigin,req,headers,{freshConnection}),upstreamRes=>{
            currentUpstreamReq=upstreamReq;
            resolve({upstreamReq,upstreamRes});
          });
          currentUpstreamReq=upstreamReq;
          upstreamReq.on('socket',trackUpstreamSocket);
          upstreamReq.on('error',reject);
          upstreamReq.end(body.length?body:undefined);
        });
      }catch(error){
        if(downstreamAborted)return;
        try{currentUpstreamReq?.destroy();}catch{}
        currentUpstreamReq=null;
        if(isRetryableTransportError(error)){
          const retrying=retryCount<maxHttp429Retries;
          telemetry?.transportRetry(observation,{error,retrying});
          if(retrying){retryCount++;continue;}
        }
        telemetry?.finish(observation,'failed');
        if(!res.headersSent&&!res.destroyed){
          const message=Buffer.from('Bad Gateway','utf8');
          res.writeHead(502,{'content-type':'text/plain; charset=utf-8','content-length':String(message.length)});
          res.end(message);
        }
        return;
      }
      const {upstreamReq,upstreamRes}=issued;
      currentUpstreamReq=upstreamReq;
      currentUpstreamRes=upstreamRes;
      const inspectableStatus=upstreamRes.statusCode===429||upstreamRes.statusCode===503||upstreamRes.statusCode===529;
      if(!inspectableStatus){
        if(downstreamAborted){upstreamRes.destroy();return;}
        upstreamRes.on('error',()=>{if(!res.destroyed)res.destroy();});
        try{res.writeHead(upstreamRes.statusCode,upstreamRes.headers);}catch{
          telemetry?.finish(observation,'failed');
          upstreamRes.destroy();return;
        }
        if(observation?.episode&&upstreamRes.statusCode>=200&&upstreamRes.statusCode<300){
          observation.accepted=performance.now();
          observeHttpSampling(upstreamRes,complete=>{
            telemetry.finish(observation,complete?'recovered':'ended',{samplingComplete:complete});
          });
        }else telemetry?.finish(observation,'failed');
        upstreamRes.pipe(res);
        return;
      }
      upstreamRes.on('error',()=>{});
      if(observation&&(upstreamRes.statusCode===429||upstreamRes.statusCode===529||
        (upstreamRes.statusCode===503&&hasHeader(upstreamRes.headers,'retry-after')))){
        observation.responseHeaders=upstreamRes.headers;
        observation.responseStatus=upstreamRes.statusCode;
        observation.responseMatchBranch=upstreamRes.statusCode===429?'status_429':'overload_classification';
      }
      let rawBody,incomplete=false;
      try{rawBody=await readResponseBody(upstreamRes);}catch{
        if(downstreamAborted)return;
        rawBody=Buffer.alloc(0);
        incomplete=true;
      }
      if(downstreamAborted)return;
      const decoded=decodeBodyForInspection(rawBody,upstreamRes.headers['content-encoding']);
      const text=decoded.toString('utf8');
      const parsed=parseJson(text);
      const classification=classifyRejection({text,parsed,transportStatus:upstreamRes.statusCode,
        headers:upstreamRes.headers});
      if(!classification){
        if(observation){
          observation.responseHeaders=null;
          observation.responseStatus=null;
          observation.responseMatchBranch=null;
        }
        telemetry?.finish(observation,'failed');
        const outHeaders={...upstreamRes.headers};
        removeHeader(outHeaders,'transfer-encoding');
        outHeaders['content-length']=String(rawBody.length);
        if(res.destroyed)return;
        res.writeHead(upstreamRes.statusCode,outHeaders);res.end(rawBody);
        return;
      }
      const hardQuota=classification.hardQuota;
      const retrying=!hardQuota&&retryCount<maxHttp429Retries;
      telemetry?.reject(observation,{text,parsed,hardQuota,retrying,incomplete,headers:upstreamRes.headers,
        frameType:null,httpStatus:classification.httpStatus,errorType:classification.rawErrorType,
        errorCode:classification.rawErrorCode,matchBranch:classification.matchBranch});
      if(retrying){
        upstreamReq.on('error',()=>{});
        try{upstreamRes.socket?.destroy();}catch{}
        try{upstreamReq.socket?.destroy();}catch{}
        try{upstreamRes.destroy();}catch{}
        try{upstreamReq.destroy();}catch{}
        currentUpstreamRes=null;currentUpstreamReq=null;
        retryCount++;
        continue;
      }
      telemetry?.finish(observation,hardQuota?'hard_quota':'failed');
      const outHeaders={...upstreamRes.headers};
      removeHeader(outHeaders,'retry-after');
      removeHeader(outHeaders,'transfer-encoding');
      outHeaders['content-length']=String(rawBody.length);
      if(res.destroyed)return;
      res.writeHead(upstreamRes.statusCode,outHeaders);res.end(rawBody);
      return;
    }
  }

  async function handleUpgrade(req,clientSocket,clientHead){
    let upgraded=false,handled=false,upstreamReq=null,upSocket=null;
    const boundIdentity=telemetry?requestIdentity(req.headers):null;
    const upgradeObservation=telemetry?.begin('websocket','upgrade',boundIdentity);
    let frameObservation=null,frameIdentity=boundIdentity,sawClientSample=false,prewarm=false;
    const fail=()=>{
      if(!clientSocket.destroyed)clientSocket.destroy();
      if(upSocket&&!upSocket.destroyed)upSocket.destroy();
      telemetry?.finish(upgradeObservation,'failed',{keepPending:!upgradeObservation?.responseHeaders});
    };
    clientSocket.setNoDelay(true);
    clientSocket.on('error',()=>{fail();if(!upgraded)upstreamReq?.destroy();});
    clientSocket.on('close',()=>{
      if(!upgraded)upstreamReq?.destroy();
      if(upSocket&&!upSocket.destroyed)upSocket.destroy();
      telemetry?.finish(upgradeObservation,'ended',{keepPending:!upgradeObservation?.responseHeaders});
      telemetry?.finish(frameObservation,'ended',{keepPending:true});
    });
    try{
      upstreamReq=transport.request(upstreamOptions(upstreamOrigin,req,
        upstreamWebSocketHeaders(req,upstreamOrigin)),upstreamRes=>{
        handled=true;
        if(upgradeObservation&&(upstreamRes.statusCode===429||upstreamRes.statusCode===529||
          (upstreamRes.statusCode===503&&hasHeader(upstreamRes.headers,'retry-after')))){
          upgradeObservation.responseHeaders=upstreamRes.headers;
          upgradeObservation.responseStatus=upstreamRes.statusCode;
          upgradeObservation.responseMatchBranch=upstreamRes.statusCode===429?'status_429':'overload_classification';
        }
        const chunks=[];
        upstreamRes.on('data',chunk=>chunks.push(Buffer.from(chunk)));
        upstreamRes.on('error',fail);
        upstreamRes.on('end',()=>{
          if(clientSocket.destroyed)return;
          const body=Buffer.concat(chunks);
          const outHeaders={...upstreamRes.headers};
          removeHeader(outHeaders,'transfer-encoding');
          const inspectable=upstreamRes.statusCode===429||upstreamRes.statusCode===503||upstreamRes.statusCode===529;
          const decoded=inspectable?decodeBodyForInspection(body,upstreamRes.headers['content-encoding']):null;
          const text=decoded?decoded.toString('utf8'):'';
          const parsed=inspectable?parseJson(text):null;
          const classification=inspectable?classifyRejection({text,parsed,transportStatus:upstreamRes.statusCode,
            headers:upstreamRes.headers}):null;
          if(classification){
            const hardQuota=classification.hardQuota;
            telemetry?.reject(upgradeObservation,{text,parsed,hardQuota,retrying:!hardQuota,
              headers:upstreamRes.headers,frameType:null,httpStatus:classification.httpStatus,
              errorType:classification.rawErrorType,errorCode:classification.rawErrorCode,
              matchBranch:classification.matchBranch});
            telemetry?.finish(upgradeObservation,hardQuota?'hard_quota':'ended',{keepPending:!hardQuota});
            removeHeader(outHeaders,'retry-after');
            if(!hardQuota)outHeaders['retry-after']='0';
          }else{
            if(upgradeObservation){
              upgradeObservation.responseHeaders=null;
              upgradeObservation.responseStatus=null;
              upgradeObservation.responseMatchBranch=null;
            }
            telemetry?.finish(upgradeObservation,'failed');
          }
          outHeaders['content-length']=String(body.length);
          const response=rawHttpResponse(upstreamRes.statusCode,upstreamRes.statusMessage,outHeaders,body);
          clientSocket.end(response);
        });
      });
      upstreamReq.on('socket',trackUpstreamSocket);
      upstreamReq.on('error',()=>{if(!handled)fail();});
      upstreamReq.on('upgrade',(upstreamRes,socket,upstreamHead)=>{
        handled=true;upgraded=true;upSocket=socket;
        telemetry?.finish(upgradeObservation,'ended',{keepPending:true});
        upstreamSockets.add(socket);
        socket.once('close',()=>upstreamSockets.delete(socket));
        clientSocket.setNoDelay(true);socket.setNoDelay(true);
        clientSocket.write(rawSwitchingProtocols(upstreamRes.rawHeaders));
        let frameSawOutput=false;
        const outbound=new WebSocketFrameTransformer(()=>{},payload=>{
          const text=payload.toString('utf8');
          if(!text.includes('"response.create"'))return null;
          const message=parseJson(text);
          if(message?.type!=='response.create')return null;
          frameSawOutput=false;
          if(!telemetry)return null;
          const identity=requestIdentity({},message.client_metadata);
          frameIdentity={...identity,thread_id:identity.thread_id??boundIdentity.thread_id,
            turn_id:identity.turn_id??(!sawClientSample?boundIdentity.turn_id:null),
            request_kind:identity.request_kind??(!sawClientSample?boundIdentity.request_kind:null)};
          sawClientSample=true;
          prewarm=message.generate===false||frameIdentity.request_kind==='prewarm';
          telemetry.finish(frameObservation,'ended');
          frameObservation=telemetry.begin('websocket','frame',frameIdentity);
          return null;
        },true);
        const observeClient=chunk=>{
          try{outbound.push(chunk);}catch{clientSocket.off('data',observeClient);}
        };
        observeClient(clientHead);
        clientSocket.on('data',observeClient);
        if(clientHead?.length)socket.write(clientHead);
        let waitingDrain=false;
        const observeServer=(parsed,errorText,info)=>{
          if(errorText!==null){
            frameSawOutput=false;
            if(!telemetry)return;
            frameObservation??=telemetry.begin('websocket','frame',frameIdentity,{timing:false});
            telemetry.reject(frameObservation,{text:errorText,parsed,hardQuota:info.hardQuota,
              retrying:info.retrying,frameType:info.frameType,httpStatus:info.httpStatus,
              errorType:info.rawErrorType,errorCode:info.rawErrorCode,matchBranch:info.matchBranch});
            telemetry.finish(frameObservation,info.hardQuota?'hard_quota':info.retrying?'ended':'failed',
              {keepPending:info.retrying});
            frameObservation=null;
          }else if(parsed?.type==='response.created'){
            if(frameObservation)frameObservation.accepted??=performance.now();
          }else if(completedWebSocketSampling(parsed)){
            frameSawOutput=false;
            if(frameObservation){
              frameObservation.accepted??=performance.now();
              telemetry.finish(frameObservation,prewarm?'ended':'recovered',{samplingComplete:!prewarm,keepPending:prewarm});
              frameObservation=null;
            }
          }else if(['response.completed','response.done','response.failed','response.incomplete','error'].includes(parsed?.type)){
            frameSawOutput=false;
            if(frameObservation){
              telemetry.finish(frameObservation,'failed',{keepPending:true});
              frameObservation=null;
            }
          }
        };
        const transformer=new WebSocketFrameTransformer(chunk=>{
          if(clientSocket.destroyed)return;
          if(clientSocket.write(chunk)||waitingDrain)return;
          waitingDrain=true;socket.pause();
          clientSocket.once('drain',()=>{waitingDrain=false;if(!socket.destroyed)socket.resume();});
        },payload=>rewriteTextPayload(payload,observeServer,{sawOutput:frameSawOutput,onOutput:()=>{frameSawOutput=true;}}));
        const feed=chunk=>{
          try{transformer.push(chunk);}catch{fail();}
        };
        feed(upstreamHead);
        socket.on('data',feed);
        socket.on('error',fail);
        socket.on('close',()=>{if(!clientSocket.destroyed)clientSocket.destroy();});
        clientSocket.pipe(socket);
      });
      upstreamReq.end();
    }catch{fail();}
  }

  const server=http.createServer((req,res)=>{
    handleHttp(req,res).catch(()=>{
      if(!res.headersSent&&!res.destroyed){
        const message=Buffer.from('Bad Gateway','utf8');
        res.writeHead(502,{'content-type':'text/plain; charset=utf-8','content-length':String(message.length)});
        res.end(message);
      }else if(!res.destroyed)res.destroy();
    });
  });
  server.on('connection',socket=>{
    downstreamSockets.add(socket);
    socket.once('close',()=>downstreamSockets.delete(socket));
  });
  server.on('clientError',(error,socket)=>{
    if(socket.writable)socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  server.on('upgrade',(req,clientSocket,clientHead)=>{
    handleUpgrade(req,clientSocket,clientHead).catch(()=>clientSocket.destroy());
  });

  await new Promise((resolve,reject)=>{
    const failed=error=>{server.off('listening',listening);reject(error);};
    const listening=()=>{server.off('error',failed);resolve();};
    server.once('error',failed);server.once('listening',listening);
    server.listen(0,'127.0.0.1');
  });
  const port=server.address().port;
  const normalizedBasePath=basePath?('/'+basePath.replace(/^\/+|\/+$/g,'')):'';
  const baseUrl=`http://127.0.0.1:${port}${normalizedBasePath}`;
  return {
    baseUrl,port,
    finishTurn(threadId,turnId,outcome){telemetry?.finishTurn(threadId,turnId,outcome);},
    close(){
      if(closeTask)return closeTask;
      closeTask=(async()=>{
        const closed=new Promise(resolve=>{
          if(!server.listening){resolve();return;}
          server.close(()=>resolve());
        });
        telemetry?.close();
        for(const socket of [...downstreamSockets])try{socket.destroy();}catch{}
        for(const socket of [...upstreamSockets])try{socket.destroy();}catch{}
        await closed;
      })();
      return closeTask;
    },
  };
}

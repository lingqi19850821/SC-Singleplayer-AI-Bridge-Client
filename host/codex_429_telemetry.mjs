import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {StringDecoder} from 'node:string_decoder';
import {createBrotliDecompress,createGunzip,createInflate} from 'node:zlib';

const REQUEST_KINDS=new Set(['turn','prewarm','compaction','memory']);
const MAX_METADATA_BYTES=16*1024;
const MAX_SAMPLE_EVENT_BYTES=4*1024*1024;
const MAX_DECODER_QUEUE_BYTES=256*1024;
const ID=/^[a-z\d][a-z\d_.:-]{0,127}$/i;
const PRIVATE_VALUE=/^(?:sk[-_]|sess[-_]|eyJ)/i;
const SAFE_ERROR_TYPES=new Set(['error','response.failed','rate_limit_exceeded','rate_limit_error','rate_limit_reached',
  'too_many_requests','requests','tokens','request_rate_limit_exceeded','server_is_overloaded','server_overloaded',
  'overloaded_error','overloaded','model_overloaded','engine_overloaded','engineoverloaded','capacity_exceeded',
  'model_at_capacity','policy_capacity_unavailable','insufficient_quota','usage_limit_reached','usage_limit_exceeded',
  'billing_hard_limit_reached','quota_exceeded','organization_usage_limit_exceeded','organization_spend_limit_exceeded',
  'api_key_spend_limit_exceeded','project_spend_limit_exceeded','session_budget_exceeded','budget_reached',
  'usage_not_included','temporarily_unavailable','service_unavailable','service_unavailable_error',
  'resource_exhausted','upstream_overloaded','flex_unavailable','server_error','invalid_request_error']);
const SAFE_RESPONSE_STATUSES=new Set(['failed','incomplete','cancelled','canceled','in_progress','completed']);
const ERROR_DIAGNOSTIC=/\b(?:too many requests|(?:request )?rate limit (?:reached|exceeded)|rate limited|temporarily overloaded|(?:our )?servers are currently overloaded|server (?:is )?overloaded|overloaded|(?:selected |the |this )?model is (?:currently )?at capacity|policy-restricted capacity is unavailable|please try a different model|(?:experiencing )?high demand(?: for this model)?|you['’]ve hit your usage limit|(?:your )?account has reached the usage limit|quota exceeded|(?:has )?reached its spend limit|tokens per min(?:ute)? \(TPM\)|requests per min(?:ute)? \(RPM\)|(?:limit|used|requested):? \d{1,12}|(?:please )?(?:try again|retry) in \d{1,12}(?:\.\d{1,6})?\s*(?:milliseconds?|seconds?|minutes?|hours?|ms|s|m|h)|please try again later|transient|quota)(?=$|[^a-z\d_])/gi;
const RETRY_AFTER=/^(?:\d{1,12}|[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT)$/;
const COMPLETED=new Set(['response.completed','response.done']);
const FAILED=new Set(['response.failed','response.incomplete','error']);
const FAILED_STATUS=new Set(['failed','incomplete','cancelled','canceled']);

function parseJson(value){
  try{return JSON.parse(value);}catch{return null;}
}

function header(headers,wanted){
  if(!headers||typeof headers!=='object')return undefined;
  const name=Object.keys(headers).find(key=>key.toLowerCase()===wanted);
  const value=headers[name];
  return Array.isArray(value)?value[0]:value;
}

function safeId(value){
  return typeof value==='string'&&ID.test(value)&&!PRIVATE_VALUE.test(value)?value:null;
}

function parseMetadata(value){
  return typeof value==='string'&&Buffer.byteLength(value)<=MAX_METADATA_BYTES?parseJson(value):null;
}

export function requestIdentity(headers,clientMetadata){
  const message=parseMetadata(clientMetadata?.['x-codex-turn-metadata']);
  const head=parseMetadata(header(headers,'x-codex-turn-metadata'));
  const request_kind=message?.request_kind??clientMetadata?.request_kind??head?.request_kind;
  return {
    thread_id:safeId(message?.thread_id??clientMetadata?.thread_id??head?.thread_id??
      header(headers,'thread-id')??header(headers,'thread_id')),
    turn_id:safeId(message?.turn_id??clientMetadata?.turn_id??head?.turn_id),
    request_kind:REQUEST_KINDS.has(request_kind)?request_kind:null,
    client_request_id:safeId(header(headers,'x-client-request-id')),
  };
}

export function completedWebSocketSampling(event){
  const status=event?.response?.status??event?.status;
  return COMPLETED.has(event?.type)&&(status===undefined||status==='completed');
}

function safeErrorToken(value){
  if(value===null||value===undefined)return null;
  return typeof value==='string'&&SAFE_ERROR_TYPES.has(value.toLowerCase())?value:'[redacted]';
}

function errorHeaders(...sources){
  const get=name=>{
    for(const item of sources){
      const found=header(item,name);
      if(found!==undefined)return found;
    }
    return undefined;
  };
  const retry=get('retry-after');
  const ray=get('cf-ray');
  return {
    retry_after:RETRY_AFTER.test(String(retry))?String(retry):null,
    upstream_request_id:safeId(get('x-oai-request-id')??get('x-request-id')),
    cf_ray:typeof ray==='string'&&/^[\da-f]{8,32}-[A-Z]{3,4}$/i.test(ray)?ray:null,
  };
}

function redactMessage(value){
  if(typeof value!=='string')return '[redacted]';
  let end=0,output='';
  const retainGaps=gap=>/^[\s.,():;!?#-]*$/.test(gap)?gap:' [redacted] ';
  for(const match of value.matchAll(ERROR_DIAGNOSTIC)){
    output+=retainGaps(value.slice(end,match.index))+match[0];
    end=match.index+match[0].length;
  }
  return end?(output+retainGaps(value.slice(end))).trim():'[redacted]';
}

function redactErrorObject(original,nested=false){
  const output={};
  if(!original||typeof original!=='object'||Array.isArray(original))return output;
  for(const key of Object.keys(original)){
    const value=original[key];
    if(key==='status'&&(Number.isInteger(value)||value==='429'))output[key]=value;
    else if(key==='type'||key==='code'){
      output[key]=value===null?null:safeErrorToken(value);
    }else if(key==='message'){
      output[key]=redactMessage(value);
    }else if(key==='param'&&value===null)output[key]=value;
    else if(key==='error'&&!nested&&typeof value==='string')output[key]=redactMessage(value);
    else if(key==='error'&&!nested&&value&&typeof value==='object'&&!Array.isArray(value)){
      output[key]=redactErrorObject(value,true);
    }else if(key==='response'&&!nested&&value&&typeof value==='object'&&!Array.isArray(value)){
      const resp={};
      if(typeof value.status==='string'&&SAFE_RESPONSE_STATUSES.has(value.status))resp.status=value.status;
      if(value.error&&typeof value.error==='object'&&!Array.isArray(value.error))
        resp.error=redactErrorObject(value.error,true);
      output[key]=resp;
    }else if(key==='headers'){
      const metadata=errorHeaders(value);
      const retained={'retry-after':metadata.retry_after,'x-oai-request-id':metadata.upstream_request_id,
        'cf-ray':metadata.cf_ray};
      output[key]=Object.fromEntries(Object.entries(retained).filter(([,field])=>field!==null));
    }
  }
  return output;
}

function redactError(text,parsed){
  const bytes=typeof text==='string'?Buffer.byteLength(text):0;
  const size={error_body_bytes:bytes};
  if(!bytes)return {...size,error_body:null,error_body_redacted:false};
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){
    const filtered=redactMessage(text);
    return {...size,error_body:filtered==='[redacted]'?null:filtered,error_body_redacted:filtered!==text};
  }
  // A parser collapses duplicate JSON keys. Only serialize the inspected
  // fields; copying the original text back can disclose an overwritten value.
  const projection=JSON.stringify(redactErrorObject(parsed));
  return {...size,error_body:projection,error_body_redacted:projection!==text};
}

function elapsed(from,to){
  return from===null||to===null?null:Math.round((to-from)*100)/100;
}

function matchingKey(identity){
  const {thread_id,turn_id,request_kind}=identity;
  if(!thread_id||!turn_id||request_kind==='memory')return null;
  return JSON.stringify([thread_id,turn_id,request_kind==='compaction'?'compaction':'turn']);
}

export function createRateLimitTelemetry(callback,getRequestContext){
  if(typeof callback!=='function')return null;
  const episodes=new Set();
  const active=new Set();
  let closed=false;

  function emit(row){
    try{const result=callback(row);if(result?.then)Promise.resolve(result).catch(()=>{});}catch{}
  }

  function episodeFor(observation,now){
    if(observation.episode)return observation.episode;
    const episode={request_id:randomUUID(),identity:observation.identity,context:observation.context,key:observation.key,
      first:observation.started??now,count:0,rejected:0,untimed:0,transportFailures:0,transportMs:0,
      owner:observation,last:observation};
    observation.episode=episode;
    episodes.add(episode);
    return episode;
  }

  function begin(transport,stage,identity,{timing=true}={}){
    if(closed)return null;
    let context=null;
    if(typeof getRequestContext==='function'){
      try{
        const current=getRequestContext(identity);
        if(current)context={runRef:safeId(current.runRef),episodeId:safeId(current.episodeId)};
      }catch{}
    }
    const key=matchingKey(identity);
    const pending=key?[...episodes].filter(episode=>episode.key===key&&
      episode.context?.runRef===context?.runRef&&episode.context?.episodeId===context?.episodeId):[];
    const episode=pending.length===1&&!pending[0].owner?pending[0]:null;
    const observation={transport,stage,identity,context,key,episode,started:timing?performance.now():null,
      accepted:null,responseHeaders:null,closed:false};
    if(episode)episode.owner=observation;
    active.add(observation);
    return observation;
  }

  function reject(observation,{text='',parsed=null,hardQuota=false,retrying=false,incomplete=false,
    headers=observation?.responseHeaders,frameType=null,httpStatus=observation?.responseStatus??null,
    errorType=null,errorCode=null,matchBranch=observation?.responseMatchBranch??null}={}){
    if(!observation||observation.closed)return;
    observation.responseHeaders=null;
    observation.responseStatus=null;
    observation.responseMatchBranch=null;
    const now=performance.now();
    const episode=episodeFor(observation,now);
    episode.count++;
    episode.last=observation;
    const duration=elapsed(observation.started,now);
    if(duration===null)episode.untimed++;
    else episode.rejected+=duration;
    emit({kind:'attempt',request_id:episode.request_id,...observation.identity,context:episode.context,transport:observation.transport,
      stage:observation.stage,attempt:episode.count,attempt_ms:duration,elapsed_ms:elapsed(episode.first,now),
      retrying,hard_quota:hardQuota,error_body_incomplete:incomplete,
      frame_type:frameType===null?null:safeErrorToken(frameType),
      http_status:Number.isInteger(httpStatus)?httpStatus:null,
      error_type:safeErrorToken(errorType),
      error_code:safeErrorToken(errorCode),
      match_branch:typeof matchBranch==='string'?matchBranch:null,
      ...errorHeaders(headers,parsed?.headers,parsed?.error?.headers,parsed?.response?.error?.headers),
      ...redactError(text,parsed)});
  }

  function transportRetry(observation,{error=null,retrying=true}={}){
    if(!observation||observation.closed)return;
    observation.responseHeaders=null;
    const now=performance.now();
    const episode=episodeFor(observation,now);
    episode.transportFailures++;
    episode.last=observation;
    const duration=elapsed(observation.started,now);
    if(duration===null)episode.untimed++;
    else episode.transportMs+=duration;
    const transportErrorCode=typeof error?.code==='string'?
      error.code.replace(/[^A-Za-z0-9_.-]/g,'').slice(0,48)||null:null;
    const transportError=typeof error?.message==='string'?
      error.message.replace(/https?:\/\/\S+/gi,'[redacted]')
        .replace(/\bBearer\s+[^\s,;]+/gi,'[redacted]')
        .replace(/\b(?:sk[-_]|sess[-_]|eyJ)[A-Za-z0-9._-]{6,}/g,'[redacted]')
        .replace(/[\u0000-\u001f\u007f]+/g,' ')
        .replace(/\b(?:token|api[_-]?key|secret|authorization)\s*[:=]\s*\S+/gi,'[redacted]')
        .trim().slice(0,120)||null:null;
    emit({kind:'transport_attempt',request_id:episode.request_id,...observation.identity,context:episode.context,
      transport:observation.transport,stage:observation.stage,attempt:episode.count,
      transport_attempt:episode.transportFailures,attempt_ms:duration,elapsed_ms:elapsed(episode.first,now),
      retrying,transport_error_code:transportErrorCode,transport_error:transportError});
  }

  function summarize(episode,observation,outcome,samplingComplete){
    episodes.delete(episode);
    emit({kind:'summary',request_id:episode.request_id,...observation.identity,context:episode.context,
      transport:observation.transport,stage:observation.stage,attempt:episode.count,elapsed_ms:elapsed(episode.first,performance.now()),
      rejected_ms:Math.round(episode.rejected*100)/100,untimed_attempts:episode.untimed,
      transport_failures:episode.transportFailures??0,transport_ms:Math.round((episode.transportMs??0)*100)/100,
      final_attempt_ms:elapsed(observation.started,observation.accepted),outcome,sampling_complete:samplingComplete});
  }

  function finish(observation,outcome,{samplingComplete=false,keepPending=false}={}){
    if(!observation||observation.closed)return;
    if(observation.responseHeaders)reject(observation,{incomplete:true});
    observation.closed=true;
    active.delete(observation);
    const episode=observation.episode;
    if(!episode)return;
    episode.owner=null;
    if(keepPending&&episode.key)return;
    summarize(episode,observation,outcome,samplingComplete);
  }

  function finishTurn(threadId,turnId,outcome='ended'){
    if(!threadId)return;
    const match=identity=>identity.thread_id===threadId&&(turnId==null||identity.turn_id===turnId);
    for(const observation of active){
      if(!match(observation.identity))continue;
      // A compressed HTTP body can reach codex before our passive decoder
      // finishes. Let that owned response report its own completed/empty result.
      if(outcome==='ended'&&observation.transport==='http'&&observation.accepted!==null)continue;
      finish(observation,outcome);
    }
    for(const episode of episodes){
      if(!episode.owner&&match(episode.identity))summarize(episode,episode.last,outcome,false);
    }
  }

  return {begin,reject,transportRetry,finish,finishTurn,
    close(){
      closed=true;
      for(const observation of active)finish(observation,'aborted');
      for(const episode of episodes)summarize(episode,episode.last,'aborted',false);
    },
  };
}

// This observes only responses attached to an existing 429 series. It never
// pipes to the client, uses the normal response stream, and bounds the decoder
// queue and individual event storage independently of upstream response size.
export function observeHttpSampling(response,done){
  let complete=false,failed=false,finished=false,sourceEnded=false;
  let line='',skipLine=false,decoder=null,eventName='',eventData='',skipEvent=false;
  const utf8=new StringDecoder('utf8');
  const encoding=header(response.headers,'content-encoding')??'identity';
  const json=/^application\/(?:[^;]+\+)?json(?:;|$)/i.test(header(response.headers,'content-type')??'');
  let eventBytes=0;
  const append=part=>{
    eventBytes+=Buffer.byteLength(part);
    if(eventBytes>MAX_SAMPLE_EVENT_BYTES){skipEvent=true;eventData='';}
    if(!skipEvent)eventData+=part;
  };
  const inspect=()=>{
    if(skipEvent||!eventData)return;
    if(eventName&&!COMPLETED.has(eventName)&&!FAILED.has(eventName))return;
    const parsed=parseJson(eventData);
    if(!parsed||typeof parsed!=='object')return;
    const status=parsed.response?.status??parsed.status;
    const type=parsed.type??eventName;
    if(eventName&&parsed.type&&eventName!==parsed.type)return;
    if(FAILED.has(type)||FAILED_STATUS.has(status))failed=true;
    if((COMPLETED.has(type)&&(parsed.type||status==='completed')&&(status===undefined||status==='completed'))||
      (json&&parsed.object==='response'&&status==='completed'))complete=true;
  };
  const inspectLine=()=>{
    if(skipLine){skipEvent=true;return;}
    const value=line.replace(/\r$/,'');
    if(!value.length){
      inspect();
      eventName='';eventData='';skipEvent=false;eventBytes=0;
    }else if(value.startsWith('event:'))eventName=value.slice(6).trimStart();
    else if(value.startsWith('data:'))append(value.slice(5).replace(/^ /,'')+'\n');
  };
  const feed=chunk=>{
    const text=utf8.write(chunk);
    if(json){append(text);return;}
    const parts=text.split('\n');
    for(let index=0;index<parts.length;index++){
      const part=parts[index];
      if(!skipLine&&line.length+part.length<=MAX_SAMPLE_EVENT_BYTES)line+=part;
      else{line='';skipLine=true;}
      if(index===parts.length-1)break;
      inspectLine();
      line='';skipLine=false;
    }
  };
  const finish=()=>{
    if(finished)return;
    finished=true;
    if(json){append(utf8.end());inspect();}
    done(sourceEnded&&complete&&!failed);
  };
  if(encoding==='gzip'||encoding==='x-gzip')decoder=createGunzip();
  else if(encoding==='deflate')decoder=createInflate();
  else if(encoding==='br')decoder=createBrotliDecompress();
  if(decoder){
    decoder.on('data',feed);
    decoder.once('error',()=>{failed=true;finish();});
    decoder.once('end',finish);
  }
  response.on('data',chunk=>{
    if(finished)return;
    if(decoder){
      if(decoder.writableLength+chunk.length>MAX_DECODER_QUEUE_BYTES){failed=true;decoder.destroy();finish();}
      else decoder.write(chunk);
    }else if(encoding==='identity')feed(chunk);
  });
  response.once('end',()=>{sourceEnded=true;if(decoder&&!finished)decoder.end();else finish();});
  response.once('close',()=>{if(!sourceEnded){decoder?.destroy();finish();}});
}

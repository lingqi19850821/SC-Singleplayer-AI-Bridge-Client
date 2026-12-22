// SCAPI owns admission and the original MCP child. No native CU is initialized
// merely by importing this module. Process primitives are injectable offline.
import {spawn, execFile} from 'node:child_process';
import {createServer, createConnection} from 'node:net';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {resolve,dirname,sep,isAbsolute} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
// Background recorder release can take up to three seconds to flush its writer.
const NATIVE_DEFAULT_CLEANUP_TIMEOUT_MS=5000;
export const NATIVE_CU_TOOLS = Object.freeze(['starcraft_status','starcraft_focus','starcraft_screenshot',
  'starcraft_click','starcraft_key','starcraft_type_text','starcraft_collect_briefing',
  'starcraft_briefing_record_start','starcraft_briefing_record_status','starcraft_briefing_record_stop',
  'starcraft_briefing_read']);
export const CU_TOOLS = NATIVE_CU_TOOLS;
// Historical briefing images are evidence of a finished briefing, never a live
// observation. Only a fresh screenshot/input call may authorize the current
// observation receipt that briefing_finished and the other phase reports bind.
export const HISTORICAL_IMAGE_TOOLS = new Set(['starcraft_briefing_record_stop','starcraft_briefing_read',
  'starcraft_collect_briefing']);
const BRIEFING_DIGEST_TOOLS = new Set(['starcraft_click','starcraft_briefing_record_start',
  'starcraft_briefing_record_stop','starcraft_briefing_read']);
const imageBlocks = content => Array.isArray(content) ? content.filter(item=>item?.type==='image'&&
  typeof item.data==='string'&&item.data.length>0) : [];
function textPayload(content){
  const item=Array.isArray(content)?content.find(entry=>entry?.type==='text'):undefined;
  if(typeof item?.text!=='string')return null;
  try{return JSON.parse(item.text);}catch{return null;}
}
const phases = new Set(['menu','briefing','handoff','victory','player_control']);
const idKey = value => JSON.stringify(value);
const clone = value => JSON.parse(JSON.stringify(value));
const canonical = value => JSON.stringify(value, (_key, item) => item && !Array.isArray(item) && typeof item === 'object'
  ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a.localeCompare(b))) : item);
const rpcError = (id, code, message) => ({jsonrpc:'2.0',id,error:{code,message}});
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function bounded(promise, ms, code){
  // A deadline only stops waiting. It never claims to cancel native work.
  return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error(code)),ms);
    promise.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});});
}
function validContext(value){return value && typeof value.phase==='string' &&
  typeof value.episodeId==='string' && value.episodeId.length>0 && value.episodeId.length<=256 &&
  typeof value.reason==='string' && value.reason.length>0 && value.reason.length<=256;}

/** Transport-independent lifecycle. emit sends the unchanged MCP shape upstream. */
export class ComputerUseLifecycle {
  constructor({spawnOriginal,emit,cleanupTimeoutMs=NATIVE_DEFAULT_CLEANUP_TIMEOUT_MS,requestTimeoutMs=120000,
    tools=NATIVE_CU_TOOLS,releaseCalls=[['starcraft_briefing_record_stop',{include_digest_images:false}]]}){
    if(!Array.isArray(tools)||!tools.length||tools.some(name=>typeof name!=='string'||!name)||
      new Set(tools).size!==tools.length)throw new Error('CU_INVALID_TOOL_INVENTORY');
    if(releaseCalls!==null&&(!Array.isArray(releaseCalls)||releaseCalls.some(call=>
      !Array.isArray(call)||call.length!==2||typeof call[0]!=='string'||!call[0]||
      !call[1]||typeof call[1]!=='object'||Array.isArray(call[1]))))throw new Error('CU_INVALID_RELEASE_CALLS');
    this.spawnOriginal=spawnOriginal;this.emit=emit;
    this.cleanupTimeoutMs=cleanupTimeoutMs;
    this.requestTimeoutMs=requestTimeoutMs;this.phase='disabled';this.episodeId=null;
    this.generation=0;this.admission=false;this.state='released';this.child=null;
    this.pending=new Map();this.approvals=new Map();this.progress=new Map();this.sequence=0;
    this.tools=Object.freeze([...tools]);
    this.releaseCalls=releaseCalls===null?null:releaseCalls.map(call=>[call[0],{...call[1]}]);
    this.initializeParams=null;this.initializeResult=null;this.toolInventory=null;this.toolsSignature=null;
    this.failedReason=null;this.cleanup=null;this.starting=null;this.releasing=null;
    this.lastImageReceipt=null;this.lastConfirmedClick=null;
    this.saveGrant=null;
    // Digest progress is model-facing only for native briefing tools; it is
    // reset with the live image receipt on a new generation.
    this.briefingDigest=null;this.briefingDigestViewed=new Set();
  }
  status(){return clone({phase:this.phase,episodeId:this.episodeId,generation:this.generation,
    admission:this.admission,state:this.state,childIdentity:this.child?.identity??null,
    cleanup:this.cleanup,failedReason:this.failedReason,inFlight:this.pending.size,pendingApprovals:this.approvals.size,
    lastImageReceipt:this.lastImageReceipt,briefingDigest:this.briefingDigest,
    ...(this.saveGrant?{savePauseId:this.saveGrant.id}:{})});}
  // The supervisor consumes only the resulting counters. Indices are tracked
  // here so a paginated digest can prove that every captured sheet was viewed.
  trackBriefingDigest(name,params,result){
    if(!BRIEFING_DIGEST_TOOLS.has(name))return;
    const payload=textPayload(result?.content),imageCount=imageBlocks(result?.content).length;
    if(name==='starcraft_click'){
      if(payload?.briefing_recorder?.running===true){
        this.briefingDigest={active:true,stopped:false,totalImages:0,viewedCount:0,remainingImages:0};
        this.briefingDigestViewed=new Set();
      }
      return;
    }
    if(name==='starcraft_briefing_record_start'){
      if(payload?.running===true){
        this.briefingDigest={active:true,stopped:false,totalImages:0,viewedCount:0,remainingImages:0};
        this.briefingDigestViewed=new Set();
      }else if(payload?.status==='disabled'){
        this.briefingDigest=null;this.briefingDigestViewed=new Set();
      }
      return;
    }
    if(name==='starcraft_briefing_record_stop'){
      if(payload?.status==='idle'||payload?.status==='disabled'){
        this.briefingDigest=null;this.briefingDigestViewed=new Set();return;
      }
      const running=payload?.running===true;
      const total=Number.isInteger(payload?.digest?.total_images)?payload.digest.total_images:0;
      this.briefingDigestViewed=new Set();
      if(imageCount>0){
        if(Array.isArray(payload?.returned_items)){
          let added=0;
          for(const item of payload.returned_items){
            const index=item?.digest_index;
            if(Number.isInteger(index)&&index>=0&&index<total){this.briefingDigestViewed.add(index);
              if(++added>=imageCount)break;}
          }
        }else for(let index=0;index<Math.min(total,imageCount);index++)this.briefingDigestViewed.add(index);
      }
      const viewedCount=this.briefingDigestViewed.size;
      const remainingImages=total>0?Math.max(0,total-viewedCount):0;
      this.briefingDigest={active:running,stopped:!running,totalImages:total,viewedCount,remainingImages};
      return;
    }
    if(name==='starcraft_briefing_read'){
      if(payload?.mode!=='digest'||imageCount<=0)return;
      const total=Number.isInteger(payload?.digest?.total_images)?payload.digest.total_images:
        (this.briefingDigest?.totalImages??0);
      if(Array.isArray(payload?.returned_items)){
        let added=0;
        for(const item of payload.returned_items){
          const index=item?.digest_index;
          if(Number.isInteger(index)&&index>=0&&index<total){this.briefingDigestViewed.add(index);
            if(++added>=imageCount)break;}
        }
      }else{
        const requested=params?.arguments?.image_start;
        const start=Number.isInteger(requested)&&requested>=0?requested:0;
        for(let index=start;index<Math.min(total,start+imageCount);index++)this.briefingDigestViewed.add(index);
      }
      const viewedCount=this.briefingDigestViewed.size;
      const remainingImages=total>0?Math.max(0,total-viewedCount):0;
      this.briefingDigest={active:this.briefingDigest?.active===true,stopped:this.briefingDigest?.stopped??true,
        totalImages:total,viewedCount,remainingImages};
    }
  }
  async enable(value){
    if(!validContext(value)||!phases.has(value.phase)||!Number.isSafeInteger(value.generation)||value.generation<1)
      throw new Error('CU_INVALID_ENABLE_CONTEXT');
    if(this.releasing||this.state==='cleanup_failed')throw new Error('CU_CLEANUP_NOT_VERIFIED');
    if(value.generation<this.generation || (value.generation===this.generation && !this.admission))
      throw new Error('CU_STALE_GENERATION');
    if(this.admission && value.generation!==this.generation)throw new Error('CU_GENERATION_STILL_ACTIVE');
    if(value.generation!==this.generation){this.lastImageReceipt=null;this.lastConfirmedClick=null;this.briefingDigest=null;
      this.briefingDigestViewed=new Set();}
    this.generation=value.generation;this.phase=value.phase;this.episodeId=value.episodeId;
    // A new player execution can reuse the same live CU generation.
    this.saveGrant=value.phase==='player_control'&&value.savePauseId&&this.savePauseCheck?
      {id:value.savePauseId,generation:this.generation,episodeId:this.episodeId,
        targetName:value.savePauseName?.trim().replace(/\.sng$/i,'').toLowerCase()}:null;
    this.admission=true;this.failedReason=null;this.cleanup=null;
    if(this.initializeParams)await this.ensureStarted();
    return this.status();
  }
  async ensureStarted(){
    if(!this.admission)throw new Error('CU_ADMISSION_CLOSED');
    if(!this.initializeParams)throw new Error('CU_MCP_NOT_INITIALIZED');
    if(this.child&&this.state==='ready')return;
    if(this.starting)return this.starting;
    const generation=this.generation;
    this.state='child_starting';
    this.starting=(async()=>{
      const child=await this.spawnOriginal({generation,onMessage:message=>this.fromOriginal(generation,message),
        onExit:()=>this.originalExited(generation)});
      // A release may occur while process creation/identity acquisition awaits.
      this.child=child;
      if(!this.admission||generation!==this.generation)throw new Error('CU_START_INVALIDATED');
      const initialized=await this.requestOriginal('initialize',this.initializeParams,{internal:true});
      child.send({jsonrpc:'2.0',method:'notifications/initialized'});
      const inventory=await this.requestOriginal('tools/list',{}, {internal:true});
      const names=inventory?.tools?.map(tool=>tool.name);
      if(!Array.isArray(names)||names.length!==this.tools.length||new Set(names).size!==this.tools.length||
        this.tools.some(name=>!names.includes(name))||inventory.tools.some(tool=>tool.inputSchema?.type!=='object'))
        throw new Error('CU_UNEXPECTED_ORIGINAL_TOOLS');
      const signature=canonical(inventory);
      if(this.toolsSignature!==null&&this.toolsSignature!==signature)throw new Error('CU_ORIGINAL_SCHEMA_CHANGED');
      if(!this.admission||generation!==this.generation)throw new Error('CU_START_INVALIDATED');
      this.initializeResult=initialized;this.toolInventory=inventory;this.toolsSignature=signature;this.state='ready';
    })().catch(async error=>{
      this.admission=false;this.state='cleanup_failed';this.failedReason=error.message;
      // If release timed out during creation, the newly returned child still
      // belongs to us. Clean it when it arrives, without relabeling the failed
      // release as verified or reopening admission.
      if(!this.releasing&&this.child){try{this.cleanup=await this.child.stop({timeoutMs:this.cleanupTimeoutMs});}catch{this.cleanup={verified:false};}}
      throw error;
    })
      .finally(()=>{this.starting=null;});
    return this.starting;
  }
  requestOriginal(method,params,{internal=false,upstreamId,timeoutMs=this.requestTimeoutMs}={}){
    if(!this.child)throw new Error('CU_NO_ORIGINAL_CHILD');
    if(!internal&&!this.admission)throw new Error('CU_ADMISSION_CLOSED');
    const id=`c:${this.generation}:${++this.sequence}`,item={...deferred(),generation:this.generation,upstreamId,internal,method};
    this.pending.set(id,item);
    item.timer=setTimeout(()=>{if(!this.pending.delete(id))return;
      item.reject(new Error('CU_REQUEST_DEADLINE_OUTCOME_UNKNOWN'));},timeoutMs);
    try{this.child.send({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})});}
    catch(error){clearTimeout(item.timer);this.pending.delete(id);item.reject(error);}
    return item.promise;
  }
  fromOriginal(generation,message){
    if(generation!==this.generation)return;
    if(message.id!==undefined&&!message.method){
      const item=this.pending.get(message.id);if(!item||item.generation!==generation)return;
      this.pending.delete(message.id);clearTimeout(item.timer);
      if(message.error){const error=new Error('CU_ORIGINAL_REQUEST_FAILED');error.rpc=message.error;item.reject(error);}
      else item.resolve(message.result);return;
    }
    if(message.method&&message.id!==undefined){
      if(!this.admission){this.child?.send(rpcError(message.id,-32800,'SCAPI CU admission closed'));return;}
      if(message.method==='elicitation/create'){
        const params=message.params,metadata=params?._meta;
        if(!params||typeof params!=='object'||Array.isArray(params)||
          (metadata!=null&&(typeof metadata!=='object'||Array.isArray(metadata)))){
          this.child?.send(rpcError(message.id,-32602,'SCAPI CU elicitation metadata must be an object'));return;
        }
        // This reserved stamp is host provenance, never a model argument. Keep
        // all original metadata and override any supplied lookalike stamp.
        message={...message,params:{...params,_meta:{...metadata,scapi_cu_generation:this.generation}}};
      }
      const id=`s:${generation}:${++this.sequence}`;
      this.approvals.set(id,{nativeId:message.id,generation});
      this.emit({...message,id});return;
    }
    if(!message.method||!this.admission)return;
    if(message.method==='notifications/cancelled'){
      const entry=[...this.approvals.entries()].find(([,item])=>idKey(item.nativeId)===idKey(message.params?.requestId));
      if(entry){this.approvals.delete(entry[0]);this.emit({...message,params:{...message.params,requestId:entry[0]}});}return;
    }
    if(message.method==='notifications/progress'){
      const mapped=this.progress.get(idKey(message.params?.progressToken));
      if(!mapped||mapped.generation!==generation)return;
      this.emit({...message,params:{...message.params,progressToken:mapped.token}});return;
    }
    this.emit(message);
  }
  originalExited(generation){
    if(generation!==this.generation||this.state==='releasing'||this.state==='released')return;
    this.admission=false;this.state='cleanup_failed';this.failedReason='CU_ORIGINAL_EXITED_UNEXPECTEDLY';
    this.invalidate();
  }
  invalidate(){
    for(const [id,item]of this.pending){clearTimeout(item.timer);item.reject(new Error('CU_RELEASED_OUTCOME_UNKNOWN'));
      try{this.child?.send({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id,reason:'SCAPI release; outcome unknown'}});}catch{}}
    this.pending.clear();this.progress.clear();
    for(const [id,item]of this.approvals){
      try{this.child?.send(rpcError(item.nativeId,-32800,'SCAPI CU generation released'));}catch{}
      try{this.emit({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id,reason:'SCAPI CU generation released'}});}catch{}
    }
    this.approvals.clear();
  }
  async checkpoint(stage='checkpoint'){
    if(!this.child?.checkpoint)return;
    try{await this.child.checkpoint(stage);}
    catch(error){this.admission=false;this.state='cleanup_failed';this.failedReason=/^CU_PROCESS_TRACKING_FAILED(?::CU_[A-Z_]+)?$/.test(error.message)?error.message:'CU_PROCESS_TRACKING_FAILED';throw new Error(this.failedReason);}
  }
  // Interaction identifies the actual Save/overwrite control on its last live
  // image. This remains a single original CU call from the role's perspective.
  // The private controller can approve only this click and a single F10, never
  // an arbitrary command, key or coordinate from the Host.
  async confirmSaveClick(grant,params,upstreamId){
    const {save_confirmation:mark,...args}=params.arguments;
    const image=this.lastImageReceipt;
    if(!grant||params.name!=='starcraft_click'||mark?.execution_id!==grant.id||
        Object.keys(mark).some(key=>!['execution_id','observation_id','scene','save_name','profile_name','dialog_save_name'].includes(key)||
          typeof mark[key]!=='string'||!mark[key].trim())||
        !image?.has_image||image.id!==mark.observation_id||image.generation!==grant.generation||
        args.double_click||args.start_briefing_record||args.button&&args.button!=='left'||
        !Number.isInteger(args.x)||args.x<0||args.x>=640||!Number.isInteger(args.y)||args.y<0||args.y>=480)
      throw new Error('CU_SAVE_CONFIRMATION_UNBOUND');
    const clickId=randomUUID();
    const requireCurrent=()=>{
      if(!this.admission||this.state!=='ready'||this.saveGrant!==grant||this.generation!==grant.generation)
        throw new Error('CU_SAVE_PAUSE_SUPERSEDED');
    };
    const check=async(stage,details={})=>{
      requireCurrent();
      const result=await this.savePauseCheck({stage,clickId,execution_id:grant.id,generation:grant.generation,
        episodeId:grant.episodeId,...details});
      requireCurrent();
      return result;
    };
    const before=await check('prepare',{mark});
    if(before?.status!=='authorized')throw new Error(before?.reason??'CU_SAVE_PAUSE_DENIED');
    if(!Number.isSafeInteger(before.target?.pid)||before.target.pid<=0||typeof before.target.process_creation!=='string')
      throw new Error('CU_SAVE_TARGET_UNCONFIRMED');
    const call=(name,args)=>{
      requireCurrent();
      return this.requestOriginal('tools/call',{name,arguments:{...args,expected_target:before.target}},{upstreamId});
    };
    grant.closed=true;grant.clickId=clickId;
    this.lastImageReceipt=null;
    try{
      // Capture directly after Save, with no model turn or process inventory
      // round trip between the confirmed click and the bound scene check.
      const click=await call('starcraft_click',{...args,capture_after_ms:40});
      const payload=textPayload(click?.content);
      let images=imageBlocks(click?.content);
      let receipt=await check('clicked',{confirmed:click?.isError!==true&&payload?.status==='clicked'&&
        payload?.first_click?.status==='clicked'&&payload.first_click.sent===2,
        captured:images.length>0&&payload?.after_screenshot?.status==='captured'});
      let key;
      if(receipt?.status==='open_menu'){
        const result=await call('starcraft_key',{key:'f10',capture_after_ms:args.capture_after_ms||100});
        key=textPayload(result?.content);
        images=imageBlocks(result?.content);
        receipt=await check('verify',{confirmed:result?.isError!==true&&key?.status==='sent',
          captured:images.length>0&&key?.after_screenshot?.status==='captured'});
      }
      // A dialog still present needs the existing check_save protocol. No
      // other outcome permits another input under this execution.
      grant.closed=receipt?.status!=='check_save';
      return {...click,content:[{type:'text',text:JSON.stringify({...payload,
        ...(key?{menu_key:key}:{}),save_and_pause:receipt})},...images]};
    }catch(error){
      try{await check('unknown');}catch{}
      throw error;
    }
  }
  async handle(message){
    if(!message||typeof message!=='object'||Array.isArray(message)||message.jsonrpc!=='2.0'){
      this.emit(rpcError(null,-32600,'Invalid JSON-RPC request'));return;
    }
    if(message.id!==undefined&&!message.method){
      const pending=this.approvals.get(message.id);
      if(!pending||!this.admission||pending.generation!==this.generation)return;
      this.approvals.delete(message.id);this.child?.send({...message,id:pending.nativeId});return;
    }
    if(message.method==='notifications/initialized')return;
    if(message.method==='notifications/cancelled'){
      const entry=[...this.pending.entries()].find(([,item])=>!item.internal&&idKey(item.upstreamId)===idKey(message.params?.requestId));
      if(entry&&this.admission)this.child?.send({...message,params:{...message.params,requestId:entry[0]}});return;
    }
    if(message.id===undefined)return; // No model notification can enable or spawn.
    try{
      let result;
      if(message.method==='initialize'){
        if(!message.params||this.initializeParams)throw new Error('CU_INVALID_INITIALIZE');
        this.initializeParams=clone(message.params);await this.ensureStarted();result=this.initializeResult;
      }else if(message.method==='tools/list'){
        if(!this.toolInventory)await this.ensureStarted();result=this.toolInventory;
      }else if(message.method==='ping'){result={};
      }else if(message.method==='tools/call'){
        if(!this.admission||this.state!=='ready')throw new Error('CU_ADMISSION_CLOSED');
        if(!this.tools.includes(message.params?.name))throw new Error('CU_UNKNOWN_TOOL');
        const generation=this.generation,grant=this.saveGrant;
        await this.checkpoint('before_tool');
        if(!this.admission||generation!==this.generation||grant!==this.saveGrant)throw new Error('CU_ADMISSION_CLOSED');
        const params=clone(message.params),token=params?._meta?.progressToken;
        const input=['starcraft_click','starcraft_key','starcraft_type_text'].includes(params.name);
        if(grant&&(grant.busy||input&&(grant.closed||grant.clickId&&!params.arguments?.save_confirmation)))
          throw new Error('CU_SAVE_PAUSE_INPUT_CLOSED');
        // Once the requested name is entered, an unmarked click or Enter
        // could save without the immediate pause. Require the actual image
        // and confirmation instead of guessing what a coordinate means.
        if(grant?.targetEntered&&!params.arguments?.save_confirmation&&
            (params.name==='starcraft_click'||params.name==='starcraft_key'&&
              (['enter','return'].includes(params.arguments?.key?.trim?.().toLowerCase())||params.arguments?.vk===13)))
          throw new Error('CU_SAVE_CONFIRMATION_REQUIRED');
        if(grant)grant.busy=true;
        let mapped;
        if(token!==undefined){mapped=`p:${this.generation}:${++this.sequence}`;
          this.progress.set(idKey(mapped),{generation:this.generation,token});params._meta.progressToken=mapped;}
        try{
          if(params.arguments?.save_confirmation!==undefined)result=await this.confirmSaveClick(grant,params,message.id);
          else{
            if(grant&&input)this.lastImageReceipt=null;
            result=await this.requestOriginal(message.method,params,{upstreamId:message.id});
          }
          await this.checkpoint('after_tool');
          if(!this.admission||generation!==this.generation||grant!==this.saveGrant)throw new Error('CU_RELEASED_OUTCOME_UNKNOWN');
          if(this.admission&&generation===this.generation&&result?.isError!==true){
            if(grant?.targetName&&params.name==='starcraft_type_text'&&textPayload(result?.content)?.status==='sent'&&
                params.arguments?.text?.trim?.().toLowerCase()===grant.targetName)grant.targetEntered=true;
            if(params.name==='starcraft_click'){
              const payload=textPayload(result?.content);
              this.lastConfirmedClick=payload?.status==='clicked'&&params.arguments?.double_click!==true?
                grant?.clickId??randomUUID():null;
            }
            // A briefing digest is historical evidence: it can prove the
            // briefing was read, but never becomes the live current_observation.
            if(imageBlocks(result?.content).length>0&&!HISTORICAL_IMAGE_TOOLS.has(params.name))
              this.lastImageReceipt={id:randomUUID(),generation,created_utc:new Date().toISOString(),has_image:true,tool_name:params.name,
                ...(this.lastConfirmedClick?{confirmed_click_id:this.lastConfirmedClick}:{})};
            this.trackBriefingDigest(params.name,params,result);
          }
        }
        finally{if(grant)grant.busy=false;if(mapped)this.progress.delete(idKey(mapped));}
      }else throw new Error('CU_UNSUPPORTED_METHOD');
      this.emit({jsonrpc:'2.0',id:message.id,result});
    }catch(error){this.emit(error.rpc?{jsonrpc:'2.0',id:message.id,error:error.rpc}:rpcError(message.id,-32001,error.message));}
  }
  release(value={}){
    // A retry after a failed cleanup may be the terminal "stop" path. Preserve
    // that fact (and its last live-process evidence) before the synchronous gate
    // overwrites the public state.
    const recoveringCleanup=this.state==='cleanup_failed';
    const priorCleanup=this.cleanup;
    // This synchronous section is the actual proxy gate, before the first await.
    this.admission=false;this.saveGrant=null;this.phase=value.phase??'gameplay';this.state='releasing';
    this.invalidate();
    if(this.releasing)return this.releasing;
    this.releasing=(async()=>{
      if(this.starting){try{await bounded(this.starting,this.cleanupTimeoutMs,'CU_START_STILL_PENDING');}catch{}}
      let result;
      try{
        if(this.starting)throw new Error('CU_START_STILL_PENDING');
        if(this.child){
          try{await this.child.checkpoint?.();}catch{}
          // The previous release already attempted the backend flush before its
          // stop failed. A retry only needs to re-check/terminate the child so
          // terminal stop cannot be delayed by another slow digest build.
          if(!recoveringCleanup){
            for(const [name,args]of (this.releaseCalls??[])){
              try{await this.requestOriginal('tools/call',{name,arguments:args},{internal:true,timeoutMs:this.cleanupTimeoutMs});}catch{}
            }
          }
          result=await this.child.stop({timeoutMs:this.cleanupTimeoutMs});
          const childRemaining=Array.isArray(result?.remaining)?result.remaining:[];
          if(result?.verified!==true||childRemaining.length!==0)throw new Error('CU_PROCESS_EXIT_NOT_VERIFIED');
        }else if(recoveringCleanup&&Array.isArray(this.cleanup?.remaining)&&this.cleanup.remaining.length>0){
          // The child handle is gone but the last cleanup still names live
          // processes. Never claim a clean release without refreshed evidence.
          throw new Error(this.cleanup.failedReason??'CU_PROCESS_EXIT_NOT_VERIFIED');
        }else result={verified:true,identities:[],remaining:[]};
        const remaining=Array.isArray(result?.remaining)?result.remaining:[];
        this.cleanup={...result,remaining,zeroRemainingConfirmed:remaining.length===0};
        this.child=null;this.state='released';this.failedReason=null;
      }catch(error){this.state='cleanup_failed';this.failedReason=error.message;
        this.cleanup=result??(recoveringCleanup&&priorCleanup?priorCleanup:{verified:false});}
      return this.status();
    })().finally(()=>{this.releasing=null;});
    return this.releasing;
  }
}

// Authenticated control is a separate loopback connection, never an MCP tool or
// model-writable state file. The bearer is stripped from all original children.
export async function createPrivateLifecycleControl({timeoutMs=10000}={}){
  let checkSave=null;
  const token=randomBytes(32).toString('hex');let socket=null,connectedBefore=false,closed=false,sequence=0,revision=0;
  let state={phase:'disabled',episodeId:null,generation:0,admission:false,state:'released',childIdentity:null,cleanup:null,failedReason:null};
  const pending=new Map(),peers=new Set();let closing=null;
  function request(method,value){
    if(!socket)return Promise.resolve({...state});
    const id=++sequence,item={...deferred(),revision};pending.set(id,item);
    item.timer=setTimeout(()=>{pending.delete(id);item.reject(new Error('CU_CONTROL_TIMEOUT_OUTCOME_UNKNOWN'));},timeoutMs);
    socket.write(JSON.stringify({id,method,value})+'\n');return item.promise;
  }
  const server=createServer(peer=>{
    peers.add(peer);let authenticated=false,buffer='';const decoder=new StringDecoder('utf8');
    const authTimer=setTimeout(()=>peer.destroy(),timeoutMs);authTimer.unref?.();
    peer.on('data',chunk=>{buffer+=decoder.write(chunk);if(buffer.length>65536){peer.destroy();return;}
      let end;while((end=buffer.indexOf('\n'))>=0){let message;try{message=JSON.parse(buffer.slice(0,end));}catch{peer.destroy();return;}buffer=buffer.slice(end+1);
        if(!message||typeof message!=='object'||Array.isArray(message)){peer.destroy();return;}
        if(!authenticated){const candidate=Buffer.from(typeof message.token==='string'?message.token:'');const expected=Buffer.from(token);
          if(socket||connectedBefore||candidate.length!==expected.length||!timingSafeEqual(candidate,expected)){peer.destroy();return;}
          authenticated=true;clearTimeout(authTimer);socket=peer;connectedBefore=true;
          const syncRevision=revision;
          request(state.admission?'enable':'release',state).catch(()=>{if(syncRevision===revision)
             state={...state,admission:false,state:'cleanup_failed',failedReason:'CU_CONTROL_SYNC_FAILED'};});continue;}
        if(message.saveEvent){
          const event=message.saveEvent,check=checkSave,version=revision;
          const current=()=>socket===peer&&!closed&&state.admission&&check&&check===checkSave&&version===revision&&
            event.episodeId===state.episodeId&&event.generation===state.generation&&event.execution_id===state.savePauseId;
          const reply=result=>{if(!peer.destroyed)peer.write(JSON.stringify({saveReply:message.id,
            result:current()?result:{status:'rejected',reason:'CU_SAVE_PAUSE_SUPERSEDED'}})+'\n');};
          Promise.resolve().then(()=>current()?check(event):null).then(reply,
            ()=>reply({status:'rejected',reason:'CU_SAVE_PAUSE_CHECK_FAILED'}));
          continue;
        }
        const item=pending.get(message.id);if(!item)continue;pending.delete(message.id);clearTimeout(item.timer);
        if(item.revision!==revision){item.reject(new Error('CU_CONTROL_SUPERSEDED'));continue;}
        if(message.error)item.reject(new Error(message.error));else{state={...message.result};item.resolve({...state});}
      }});
    peer.on('error',()=>{});peer.on('close',()=>{peers.delete(peer);clearTimeout(authTimer);if(socket!==peer)return;socket=null;
      // A cleanly released CU may lose its proxy socket afterwards. That is a
      // normal transport close, not evidence that process cleanup regressed.
      if(!closed&&!(state.state==='released'&&state.admission===false))
        state={...state,admission:false,state:'cleanup_failed',failedReason:'CU_CONTROL_DISCONNECTED'};
      for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('CU_CONTROL_DISCONNECTED'));}pending.clear();});
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  server.unref();const endpoint=`127.0.0.1:${server.address().port}`;
  return {endpoint,token,
    enable(args){
      const {savePauseCheck,...value}=args??{};
      if(closed||!validContext(value)||!phases.has(value.phase))return Promise.reject(new Error('CU_INVALID_ENABLE_CONTEXT'));
      if(state.state==='cleanup_failed')return Promise.reject(new Error('CU_CLEANUP_NOT_VERIFIED'));
      checkSave=savePauseCheck;
      if(!checkSave){delete state.savePauseId;delete state.savePauseName;}
      revision++;state={...state,...value,generation:state.admission?state.generation:state.generation+1,admission:true,state:socket?'child_starting':'awaiting_proxy'};
      return request('enable',state);
    },
    release(value={}){if(closed)return Promise.resolve({...state});const phase=value.phase??state.phase??'gameplay';
      checkSave=null;
      // Repeating release after a verified clean release (and after the proxy
      // socket vanished) must stay idempotent, not manufacture a cleanup failure.
      if(!socket&&state.state==='released'&&state.admission===false){
        state={...state,phase,admission:false};
        return Promise.resolve({...state});
      }
      revision++;state={...state,phase,admission:false,state:socket?'releasing':connectedBefore?'cleanup_failed':'released'};
      return request('release',{...state,...value});},
    status(){return request('status',{});},
    close(){if(closing)return closing;if(closed)return Promise.resolve({...state});
      closing=(async()=>{let result;
        try{result=await this.release({phase:'stopped',reason:'host_closed'});}
        finally{closed=true;for(const peer of peers)peer.destroy();await new Promise(resolve=>server.close(resolve));}
        return result;
      })();return closing;},
  };
}

export function connectLifecycleControl({endpoint,token,lifecycle}){
  const match=/^127\.0\.0\.1:(\d+)$/.exec(endpoint??'');if(!match||typeof token!=='string'||token.length!==64)throw new Error('CU_INVALID_CONTROL_ENDPOINT');
  const socket=createConnection({host:'127.0.0.1',port:Number(match[1])});let buffer='';const decoder=new StringDecoder('utf8');
  const ready=deferred();let first=true;
  const checks=new Map();
  lifecycle.savePauseCheck=event=>{
    const id=randomUUID(),task=deferred();
    checks.set(id,task);
    socket.write(JSON.stringify({id,saveEvent:event})+'\n');
    return bounded(task.promise,10000,'CU_SAVE_PAUSE_CHECK_TIMEOUT').finally(()=>checks.delete(id));
  };
  socket.on('connect',()=>socket.write(JSON.stringify({token})+'\n'));
  socket.on('data',chunk=>{buffer+=decoder.write(chunk);if(buffer.length>65536){socket.destroy();return;}let end;
    while((end=buffer.indexOf('\n'))>=0){let message;try{message=JSON.parse(buffer.slice(0,end));}catch{socket.destroy();return;}buffer=buffer.slice(end+1);
      if(!message||typeof message!=='object'||Array.isArray(message)){socket.destroy();return;}
      if(message.saveReply){checks.get(message.saveReply)?.resolve(message.result);continue;}
      // enable/release update their gates synchronously before yielding. Do not
      // serialize release behind a possibly blocked initialize/enable request.
      const work=message.method==='enable'?lifecycle.enable(message.value):message.method==='release'?lifecycle.release(message.value):
        message.method==='status'?Promise.resolve(lifecycle.status()):Promise.reject(new Error('CU_UNKNOWN_CONTROL_METHOD'));
      Promise.resolve(work).then(result=>{socket.write(JSON.stringify({id:message.id,result})+'\n');if(first){first=false;ready.resolve();}},
        error=>{socket.write(JSON.stringify({id:message.id,error:error.message})+'\n');if(first){first=false;ready.reject(error);}});
    }});
  socket.on('error',()=>{ready.reject(new Error('CU_CONTROL_CONNECTION_FAILED'));});
  socket.on('close',()=>{for(const task of checks.values())task.reject(new Error('CU_CONTROL_DISCONNECTED'));
    void lifecycle.release({phase:'stopped',reason:'host_control_closed'});});
  return {ready:ready.promise,
    close:()=>socket.end()};
}

function powershell(script,env={}){
  return new Promise((resolve,reject)=>execFile('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    {env:{...process.env,...env},windowsHide:true,maxBuffer:16*1024*1024,timeout:10000},(error,stdout)=>error?reject(new Error('CU_PROCESS_QUERY_FAILED')):resolve(stdout)));
}
const snapshotScript=`$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class ScapiCuSnapshot {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Entry {
  public uint size,usage,pid; public UIntPtr heap; public uint module,threads,parent; public int priority; public uint flags;
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string name;
 }
 public class Identity { public int pid,parentPid; public string created,executable,verificationReason,snapshotBoundary; public bool verified; }
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Process32FirstW(IntPtr snapshot,ref Entry entry);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Process32NextW(IntPtr snapshot,ref Entry entry);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr h,out long c,out long e,out long k,out long u);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr h,int flags,StringBuilder value,ref int size);
 [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long time);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 public static Identity[] ReadAll() {
  long boundary; GetSystemTimePreciseAsFileTime(out boundary); IntPtr snapshot=CreateToolhelp32Snapshot(2,0);
  if(snapshot==new IntPtr(-1))throw new InvalidOperationException("snapshot_failed");
  try {var rows=new List<Identity>();var entry=new Entry();entry.size=(uint)Marshal.SizeOf(typeof(Entry));
   if(!Process32FirstW(snapshot,ref entry))throw new InvalidOperationException("snapshot_enumeration_failed");
   do {var row=new Identity {pid=(int)entry.pid,parentPid=(int)entry.parent,created="0",executable=null,verified=false,
     verificationReason="identity_unavailable",snapshotBoundary=boundary.ToString(System.Globalization.CultureInfo.InvariantCulture)};
    IntPtr h=OpenProcess(0x1000,false,row.pid); if(h!=IntPtr.Zero)try {long c,e,k,u;var path=new StringBuilder(32768);int count=path.Capacity;
     if(GetProcessTimes(h,out c,out e,out k,out u)&&QueryFullProcessImageName(h,0,path,ref count)) {
      row.created=c.ToString(System.Globalization.CultureInfo.InvariantCulture);row.executable=path.ToString();
      // Creation after the snapshot boundary could be PID reuse. Keep the row
      // explicitly unverified, so neither ownership nor termination uses it.
      row.verified=c<=boundary;
      row.verificationReason=row.verified?"verified":"created_after_snapshot_boundary";
     }
    } finally {CloseHandle(h);} rows.Add(row);
   } while(Process32NextW(snapshot,ref entry));
   if(Marshal.GetLastWin32Error()!=18)throw new InvalidOperationException("snapshot_incomplete");
   return rows.ToArray();
  } finally {CloseHandle(snapshot);}
 }
}
'@; @([ScapiCuSnapshot]::ReadAll()) | ConvertTo-Json -Compress`;
const terminateScript=`$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class ScapiCuTerminate {
 [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
 [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h,out long c,out long e,out long k,out long u);
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr h,int flags,StringBuilder value,ref int size);
 [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr h,uint code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
 public static bool Run(int pid,long created,string path) { IntPtr h=OpenProcess(0x1001,false,pid); if(h==IntPtr.Zero)return false;
 try {long c,e,k,u;var b=new StringBuilder(32768);int n=b.Capacity; if(!GetProcessTimes(h,out c,out e,out k,out u)||c!=created||!QueryFullProcessImageName(h,0,b,ref n)||!String.Equals(b.ToString(),path,StringComparison.OrdinalIgnoreCase))return false;
 return TerminateProcess(h,1); } finally {CloseHandle(h);} }
}
'@; $v=$env:SCAPI_CU_TERMINATE_IDENTITY | ConvertFrom-Json; if(-not [ScapiCuTerminate]::Run([int]$v.pid,[long]$v.created,[string]$v.executable)){throw 'identity_not_terminated'}`;
export function windowsProcessDriver(){return {
  async snapshot(){const result=JSON.parse(await powershell(snapshotScript)||'[]');return Array.isArray(result)?result:[result];},
  async terminate(identity){await powershell(terminateScript,{SCAPI_CU_TERMINATE_IDENTITY:JSON.stringify(identity)});},
};}
function sameIdentity(a,b){return a?.verified!==false&&b?.verified!==false&&a?.pid===b?.pid&&a.created===b.created&&typeof a.executable==='string'&&typeof b.executable==='string'&&a.executable.toLowerCase()===b.executable.toLowerCase();}
export function trackOwnedProcesses({root,driver,allowedExecutable=()=>true,runtimeExecutable=allowedExecutable,baseline=null}){
  const identities=new Map([[root.pid,root]]);let failure=null;const failureDetails=[];
  const baselineByPid=new Map((baseline??[]).map(value=>[value.pid,value]));
  const externalIdentities=new Map();let failureSnapshots=null;
  return {
    failureEvidence(){return {failure,failureDetails,...failureSnapshots};},
    async refresh(){
      let processes=await driver.snapshot();
      let snapshotAttempts=1;const snapshotRetries=[],rechecked=new Set();
      const raceIdentity=value=>JSON.stringify([value.pid,value.parentPid,value.created,value.executable?.toLowerCase()]);
      // Discover verified parents in this snapshot before deciding whether a
      // newly born system child needs another snapshot. This provisional graph
      // only schedules reads; ownership still uses the full checks below.
      while(snapshotAttempts<3){
        const current=new Map(processes.map(value=>[value.pid,value]));
        const parents=new Map([...identities].filter(([pid,saved])=>sameIdentity(saved,current.get(pid))));
        let changed=true;while(changed){changed=false;for(const process of processes){
          if(parents.has(process.pid)||process.verified===false||!process.executable||!allowedExecutable(process.executable))continue;
          const parent=parents.get(process.parentPid);
          if(parent&&BigInt(process.created)>=BigInt(parent.created)){parents.set(process.pid,process);changed=true;}
        }}
        const candidates=processes.filter(value=>value.verified===false&&value.verificationReason==='created_after_snapshot_boundary'&&
          (identities.has(value.pid)||identities.has(value.parentPid)||parents.has(value.parentPid)||
            value.executable&&runtimeExecutable(value.executable)));
        // A persistent identity is not made safe by repeated reads. A new
        // candidate first appearing on the retry gets at most the third read.
        if(!candidates.length||candidates.some(value=>rechecked.has(raceIdentity(value))))break;
        for(const value of candidates)rechecked.add(raceIdentity(value));
        snapshotRetries.push({attempt:snapshotAttempts,candidates:candidates.slice(0,4),omitted_count:Math.max(0,candidates.length-4)});
        processes=await driver.snapshot();snapshotAttempts++;
      }
      const byPid=new Map(processes.map(value=>[value.pid,value]));
      for(const [pid,saved] of externalIdentities)if(!sameIdentity(saved,byPid.get(pid)))externalIdentities.delete(pid);
      const fail=(code,process)=>{if(!failure)failureSnapshots={snapshot_attempts:snapshotAttempts,snapshot_retries:snapshotRetries};
        failure=code;if(failureDetails.length>=8||failureDetails.some(v=>v.code===code&&v.process.pid===process.pid))return;
        const safe=value=>({pid:value.pid,parentPid:value.parentPid,created:value.created,executable:value.executable??null,
          verified:value.verified!==false,verificationReason:value.verificationReason??null,snapshotBoundary:value.snapshotBoundary??null});
        const chain=[],seen=new Set();let current=process,chainEnd='limit';
        while(current&&chain.length<8&&!seen.has(current.pid)){seen.add(current.pid);chain.push(safe(current));
          if(identities.has(current.pid)){chainEnd='owned_identity';break;}
          if(sameIdentity(current,baselineByPid.get(current.pid))){chainEnd='baseline_identity';break;}
          const parent=byPid.get(current.parentPid);
          if(!parent){chainEnd='parent_missing';break;}
          if(parent.verified===false){chainEnd='parent_unverified';chain.push(safe(parent));break;}
          if(BigInt(parent.created)>BigInt(current.created)){chainEnd='parent_created_later';chain.push(safe(parent));break;}
          current=parent;
        }
        failureDetails.push({code,process:safe(process),chain,chainEnd});};
      const provenExternal=process=>{
        const seen=new Set(),chain=[];let current=process;
        while(current&&!seen.has(current.pid)){
          seen.add(current.pid);
          if(identities.has(current.pid))return false;
          if(current.verified===false||!current.executable)return false;
          chain.push(current);
          if(sameIdentity(current,baselineByPid.get(current.pid))||sameIdentity(current,externalIdentities.get(current.pid))){
            // Retain only a fully proven, still-present identity. A dead cached
            // parent's PID alone can never establish a newly observed child.
            for(const value of chain)externalIdentities.set(value.pid,{...value});return true;
          }
          const parent=byPid.get(current.parentPid);
          if(!parent||parent.verified===false||!parent.executable||
            BigInt(parent.created)>BigInt(current.created))return false;
          current=parent;
        }
        return false;
      };
      const retiredParents=new Map();
      for(const saved of identities.values()){
        const actual=byPid.get(saved.pid);if(!actual||sameIdentity(saved,actual))continue;
        // PID reuse proves that the old process has exited, not that the new
        // process belongs to this runtime. Retire a verified, later non-root
        // identity before classifying its replacement through the normal graph.
        // Keep root loss, unknown identity and same-creation mutations closed.
        if(saved.pid!==root.pid&&actual.verified!==false&&actual.executable&&
            BigInt(actual.created)>BigInt(saved.created)){
          identities.delete(saved.pid);retiredParents.set(saved.pid,actual);
        }else fail('CU_PROCESS_IDENTITY_CHANGED',actual);
      }
      let changed=true;while(changed){changed=false;for(const process of processes){if(identities.has(process.pid))continue;
        const parent=identities.get(process.parentPid),actualParent=byPid.get(process.parentPid);
        if(parent&&sameIdentity(parent,actualParent)&&BigInt(process.created)>=BigInt(parent.created)){
          if(process.verified===false){fail('CU_DESCENDANT_IDENTITY_UNKNOWN',process);continue;}
          if(!process.executable){fail('CU_DESCENDANT_IDENTITY_UNKNOWN',process);continue;}
          if(!allowedExecutable(process.executable)){fail('CU_DESCENDANT_OUTSIDE_RUNTIME',process);continue;}
          identities.set(process.pid,{...process,parentCreated:parent.created,generation:root.generation});changed=true;
        }}}
      // A native process first seen only after its parent vanished cannot be
      // safely attributed by PID. Fail closed instead of killing an orphan or
      // declaring it unrelated. Pre-existing shared helpers are excluded by
      // complete creation/path identity, never by name alone.
      for(const process of processes){
        if(identities.has(process.pid))continue;
        if(identities.has(process.parentPid)&&!provenExternal(process))fail('CU_DESCENDANT_PARENT_UNVERIFIED',process);
        // A child older than the replacement parent cannot descend from that
        // new identity. Do not hide an unseen old child when retiring its PID.
        const replacementParent=retiredParents.get(process.parentPid);
        if(replacementParent&&!provenExternal(process)&&(process.verified===false||
            BigInt(process.created)<BigInt(replacementParent.created)))
          fail('CU_DESCENDANT_PARENT_UNVERIFIED',process);
        if(baseline&&process.executable&&runtimeExecutable(process.executable)&&
          BigInt(process.created)>=BigInt(root.created)&&!provenExternal(process))
          fail('CU_UNATTRIBUTED_RUNTIME_PROCESS',process);
      }
      return {processes,remaining:[...identities.values()].filter(value=>sameIdentity(value,byPid.get(value.pid))),failure,failureDetails,
        ...(failureSnapshots??{snapshot_attempts:snapshotAttempts,snapshot_retries:snapshotRetries})};
    },
    async stop(){
      let current=await this.refresh();
      // Descendants first, parent last. Each termination checks an open process
      // HANDLE's creation time and executable before TerminateProcess; no PID-only kill.
      // A failed identity must not abort cleanup of the remaining identities.
      for(const identity of [...current.remaining].reverse()){
        const now=await this.refresh();
        if(now.remaining.some(value=>sameIdentity(value,identity))){
          try{await driver.terminate(identity);}catch{}
        }
      }
      current=await this.refresh();const remaining=current.remaining;
      return {verified:!current.failure&&remaining.length===0,
        identities:[...identities.values()],remaining,failedReason:current.failure,
        zeroRemainingConfirmed:remaining.length===0};
    },
  };
}

export function originalNodeReplSpawner({command,argv=[],env,trustedExecutablePaths=[],processDriver=windowsProcessDriver(),spawnProcess=spawn,onTrackingFailure=()=>{},
  onStderr=chunk=>process.stderr.write(chunk),sharedRuntimeInterpreter=false}){
  if(!Array.isArray(trustedExecutablePaths)||trustedExecutablePaths.some(path=>typeof path!=='string'||!isAbsolute(path)))
    throw new Error('CU_INVALID_TRUSTED_EXECUTABLE_PATHS');
  if(!Array.isArray(argv)||argv.some(value=>typeof value!=='string'))throw new Error('CU_INVALID_CHILD_ARGV');
  const childArgv=Object.freeze([...argv]);
  const trustedExecutables=new Set(trustedExecutablePaths.map(path=>resolve(path).toLowerCase()));
  return async({generation,onMessage,onExit})=>{
    if(process.platform!=='win32'&&spawnProcess===spawn)throw new Error('CU_WINDOWS_REQUIRED');
    const childEnv=Object.fromEntries(Object.entries({...process.env,...env}).filter(([key])=>!key.toUpperCase().startsWith('SCAPI_CU_')));
    const baseline=await processDriver.snapshot();
    const child=spawnProcess(command,[...childArgv],{env:childEnv,stdio:['pipe','pipe','pipe'],windowsHide:true});
    let buffer='',exited=false;const closed=deferred(),decoder=new StringDecoder('utf8');
    child.once('error',()=>{closed.resolve();onExit();});child.once('exit',()=>{exited=true;closed.resolve();onExit();});
    child.stdin.on?.('error',()=>onExit());child.stdout.on('error',()=>onExit());
    child.stdout.on('data',chunk=>{buffer+=decoder.write(chunk);if(buffer.length>64*1024*1024){buffer='';child.stdout.pause();onExit();child.stdin.end();return;}
      let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line.trim())continue;
        try{onMessage(JSON.parse(line));}catch{onExit();}}});
    // Preserve the original runtime's existing diagnostic channel; never put
    // stderr into model results, lifecycle status or host approval metadata.
    child.stderr.on?.('data',onStderr);child.stderr.resume?.();
    let identity;try{identity=(await processDriver.snapshot()).find(value=>value.pid===child.pid);}catch{}
    if(!identity||identity.verified===false||!identity.executable||resolve(identity.executable).toLowerCase()!==resolve(command).toLowerCase())
      return {identity:{pid:child.pid??null,generation,verified:false},send(){throw new Error('CU_ROOT_IDENTITY_NOT_VERIFIED');},
        async stop(){try{child.stdin.end();}catch{}try{child.kill();}catch{}
          return {verified:false,failedReason:'CU_ROOT_IDENTITY_NOT_VERIFIED',remaining:[{pid:child.pid??null,generation}],
            zeroRemainingConfirmed:false};}};
    const prefix=(resolve(dirname(command))+sep).toLowerCase();
    const conhost=resolve(process.env.SystemRoot??'C:\\Windows','System32','conhost.exe').toLowerCase();
    const runtimeExecutable=path=>resolve(path).toLowerCase().startsWith(prefix);
    // A shared interpreter (the workspace .venv) is used by unrelated host
    // tooling too. Its parent-missing orphans cannot be attributed from path
    // alone, so never treat them as runtime leftovers; explicitly owned
    // descendants are still admitted by allowedExecutable below.
    const tracker=trackOwnedProcesses({root:{...identity,generation},driver:processDriver,baseline,
      runtimeExecutable:sharedRuntimeInterpreter?()=>false:runtimeExecutable,
      allowedExecutable:path=>runtimeExecutable(path)||resolve(path).toLowerCase()===conhost||trustedExecutables.has(resolve(path).toLowerCase())});
    let pollFailure=null,tracking=null,reportedFailure=false;
    const reportFailure=(value,stage)=>{if(reportedFailure||!value.failure)return;reportedFailure=true;
      try{onTrackingFailure({event:'cu_process_tracking_failure',at:new Date().toISOString(),generation,stage,
        root:identity,failure:value.failure,details:value.failureDetails??[],
        snapshot_attempts:value.snapshot_attempts,snapshot_retries:value.snapshot_retries});}catch{}};
    function checkpoint(stage='checkpoint'){
      if(!tracking)tracking=tracker.refresh().then(value=>{if(value.failure){reportFailure(value,stage);throw new Error('CU_PROCESS_TRACKING_FAILED:'+value.failure);}return value;})
        .catch(error=>{pollFailure=/^CU_PROCESS_TRACKING_FAILED:CU_[A-Z_]+$/.test(error.message)?error.message:'CU_PROCESS_TRACKING_FAILED';throw error;}).finally(()=>{tracking=null;});
      return tracking;
    }
    const timer=setInterval(()=>{if(!tracking&&!pollFailure)checkpoint('poll').catch(()=>{});},500);timer.unref?.();
    return {identity:{...identity,generation},
      checkpoint,
      send(message){if(exited)throw new Error('CU_ORIGINAL_EXITED');child.stdin.write(JSON.stringify(message)+'\n');},
      async stop({timeoutMs}){
        clearInterval(timer);if(tracking){try{await tracking;}catch{}}
        const beforeStop=await tracker.refresh();reportFailure(beforeStop,'stop');child.stdin.end();
        try{await bounded(closed.promise,timeoutMs,'CU_GRACEFUL_EXIT_PENDING');}catch{}
        const result=await tracker.stop();reportFailure(tracker.failureEvidence(),'stop');
        if(pollFailure)return {...result,verified:false,failedReason:pollFailure};return result;
      }};
  };
}

function field(value,key){try{return value?.[key];}catch{return undefined;}}
const trackingCodes=new Set(['CU_PROCESS_TRACKING_FAILED','CU_PROCESS_QUERY_FAILED','CU_PROCESS_IDENTITY_CHANGED',
  'CU_DESCENDANT_IDENTITY_UNKNOWN','CU_DESCENDANT_OUTSIDE_RUNTIME','CU_DESCENDANT_PARENT_UNVERIFIED',
  'CU_UNATTRIBUTED_RUNTIME_PROCESS','CU_ROOT_IDENTITY_NOT_VERIFIED']);
const trackingStages=new Set(['checkpoint','before_tool','after_tool','poll','stop']);
const trackingChainEnds=new Set(['limit','cycle','owned_identity','baseline_identity','parent_missing',
  'parent_unverified','parent_created_later']);
const trackingVerificationReasons=new Set(['verified','identity_unavailable','created_after_snapshot_boundary',
  'open_process_failed']);
const trackingPid=value=>Number.isSafeInteger(value)&&value>=0&&value<=0xffffffff?value:null;
const trackingTime=value=>typeof value==='string'&&/^\d{1,20}$/.test(value)?value:null;
const trackingCode=value=>trackingCodes.has(value)?value:'CU_PROCESS_TRACKING_FAILED';
function trackingPathPrefix(value,maxBytes){
  const bytes=Buffer.from(value,'utf8');if(bytes.length<=maxBytes)return value;
  let end=maxBytes;while(end>0&&(bytes[end]&0xc0)===0x80)end--;
  return bytes.subarray(0,end).toString('utf8');
}
function trackingIdentity(value){
  const path=field(value,'executable'),hasPath=typeof path==='string';
  const executable=hasPath?trackingPathPrefix(path,2048):null;
  return {pid:trackingPid(field(value,'pid')),parentPid:trackingPid(field(value,'parentPid')),
    created:trackingTime(field(value,'created')),executable,
    executable_length:hasPath?path.length:null,executable_bytes:hasPath?Buffer.byteLength(path,'utf8'):null,
    executable_truncated:hasPath&&executable!==path,
    verified:typeof field(value,'verified')==='boolean'?field(value,'verified'):null,
    verificationReason:trackingVerificationReasons.has(field(value,'verificationReason'))?field(value,'verificationReason'):null,
    snapshotBoundary:trackingTime(field(value,'snapshotBoundary'))};
}

/** Private evidence only. This function neither emits a model result nor writes a file.
 * omitted_count counts omitted records, chain nodes and retry candidates; path truncation is
 * separately marked with original UTF-16 length and UTF-8 byte length. */
export function encodeTrackingFailure(value,maxBytes=24000){
  if(!Number.isSafeInteger(maxBytes)||maxBytes<=0)throw new RangeError('Invalid tracking diagnostic byte budget');
  const rawDetails=field(value,'details'),source=Array.isArray(rawDetails)?rawDetails:[];
  const at=field(value,'at'),generation=field(value,'generation');
  const record={event:'cu_process_tracking_failure',
    at:typeof at==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)?at:null,
    generation:Number.isSafeInteger(generation)&&generation>0?generation:null,
    stage:trackingStages.has(field(value,'stage'))?field(value,'stage'):'unknown',
    failure:trackingCode(field(value,'failure')),root:trackingIdentity(field(value,'root')),
    details:[],truncated:source.length>8,omitted_count:Math.max(0,source.length-8)};
  if(Number.isInteger(field(value,'snapshot_attempts'))&&value.snapshot_attempts>=1&&value.snapshot_attempts<=3){
    record.first_reason=source.length?trackingCode(field(source[0],'code')):record.failure;
    record.snapshot_attempts=value.snapshot_attempts;record.snapshot_retries=[];
    const retries=field(value,'snapshot_retries');
    if(Array.isArray(retries)&&retries.length>2){record.truncated=true;record.omitted_count+=retries.length-2;}
    for(const raw of (Array.isArray(retries)?retries:[]).slice(0,2)){
      const attempt=field(raw,'attempt'),rawCandidates=field(raw,'candidates');
      if(!Number.isInteger(attempt)||attempt<1||attempt>2||!Array.isArray(rawCandidates))continue;
      const omitted=field(raw,'omitted_count');
      const omitted_count=(Number.isSafeInteger(omitted)&&omitted>=0?omitted:0)+Math.max(0,rawCandidates.length-4);
      record.snapshot_retries.push({attempt,candidates:rawCandidates.slice(0,4).map(trackingIdentity),omitted_count});
      if(omitted_count){record.truncated=true;record.omitted_count+=omitted_count;}
    }
  }
  for(const raw of source.slice(0,8)){
    const rawChain=field(raw,'chain'),chain=Array.isArray(rawChain)?rawChain:[];
    const omitted=Math.max(0,chain.length-8);
    record.details.push({code:trackingCode(field(raw,'code')),process:trackingIdentity(field(raw,'process')),
      chain:chain.slice(0,8).map(trackingIdentity),
      chainEnd:trackingChainEnds.has(field(raw,'chainEnd'))?field(raw,'chainEnd'):'unknown',chain_omitted_count:omitted});
    record.omitted_count+=omitted;if(omitted)record.truncated=true;
  }
  const identities=()=>[record.root,...record.details.flatMap(detail=>[detail.process,...detail.chain]),
    ...(record.snapshot_retries??[]).flatMap(retry=>retry.candidates)];
  if(identities().some(identity=>identity.executable_truncated))record.truncated=true;
  let line=JSON.stringify(record)+'\n';
  const oversized=()=>Buffer.byteLength(line,'utf8')>maxBytes;
  const update=()=>{record.truncated=true;line=JSON.stringify(record)+'\n';};
  // Retry evidence is bounded and secondary to the actual first failure.
  while(oversized()){
    const retry=record.snapshot_retries?.findLast(item=>item.candidates.length>0);if(!retry)break;
    retry.candidates.pop();retry.omitted_count++;record.omitted_count++;update();
  }
  // Drop duplicate ancestry before dropping any trigger identity. Preserve at
  // least the first trigger, even when every other detail has to be omitted.
  while(oversized()){
    const detail=record.details.findLast(item=>item.chain.length>0);if(!detail)break;
    detail.chain.pop();detail.chain_omitted_count++;record.omitted_count++;update();
  }
  while(oversized()&&record.details.length>1){record.details.pop();record.omitted_count++;update();}
  for(let pathBytes=1024;oversized();pathBytes=Math.floor(pathBytes/2)){
    for(const identity of identities())if(identity.executable!==null){
      const prefix=trackingPathPrefix(identity.executable,pathBytes);
      if(prefix!==identity.executable){identity.executable=prefix;identity.executable_truncated=true;}
    }
    update();if(pathBytes===0)break;
  }
  if(oversized())throw new RangeError('Tracking diagnostic byte budget cannot retain the minimum identity record');
  return line;
}

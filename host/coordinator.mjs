import {EventEmitter} from 'node:events';
import {ScriptLibrary} from './script_library.mjs';
import {RoleWatch} from './role_watch.mjs';
import {RoleActivity} from './role_activity.mjs';
import {NotebookRetrieval,ragRead} from './rag_client.mjs';
import {existsSync,readFileSync} from 'node:fs';
import {mkdir,stat,readdir} from 'node:fs/promises';
import {basename,dirname,delimiter,resolve,join,relative,isAbsolute} from 'node:path';
import {Worker} from 'node:worker_threads';
import {homedir,tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {CodexPlayerDriver,spawnAppServer,safeErrorMetadata} from './codex_player_driver.mjs';
import {connectLeanPlayer,nativeCleanupConfirmed} from './lean_player_transport.mjs';
import {PlayerInformationState,encodeInformationInput,compactInformationForModel,isAttackLocationAlert,normalizeAttackLocationMessages} from './player_information_state.mjs';
import {readPlayerReference,minimapToolResult} from './player_reference.mjs';
import {ROLES,NEIGHBORS,GAME_ACTIONS,roleTools,rolePrompt,ISOLATED_CONFIG,toolResult} from './protocol.mjs';
import {TacticsMacroDigest,TACTICS_IMMEDIATE_SOURCES,TACTICS_RECOVERY_SOURCES,TACTICS_DROPPED_SOURCES,
  TACTICS_IMMEDIATE_DROPPED_EVENT_KINDS,tacticsAttackLocation} from './tactics_macro_digest.mjs';
import {EventStore} from './event_store.mjs';
import {TacticsWait} from './tactics_wait.mjs';
import {RoleDelivery,projectDelivery} from './role_delivery.mjs';
import {withContextWindows,contextStatus} from './context_window.mjs';
import {ChatGPTLoginSession} from './login_session.mjs';
import {startCodexLoopbackProxy} from './codex_loopback_proxy.mjs';
import {apiRoot,gameExecutable,gameStateRoot,sameGamePath} from './game_api.mjs';
import {prepareComputerUse} from './computer_use.mjs';
import {windowsProcessDriver} from './computer_use_lifecycle.mjs';
import {SessionSupervisor} from './session_supervisor.mjs';
import {createNativeGamePreparation,recoverNativeGamePreparation,gamePython,nativeGameTarget} from './native_game_host.mjs';
import {createNativeWorkerEvidence} from './native_worker_evidence.mjs';
import {
  SaveContextStore,
  scanSaveFiles,
  detectNewOrUpdatedSave,
  STALE_REFERENCE_WARNING,
} from './save_context_store.mjs';

const REPOSITORY=resolve(import.meta.dirname,'..');
const clone=value=>structuredClone(value);
const rejected=reason=>({status:'rejected',reason,automatic_retry:false});
const reviewRole={interaction:'交流组',tactics:'战术组',operator:'操作组'};
const reviewStatus={completed:'已完成复盘',failed:'复盘失败',interrupted:'复盘中断',unavailable:'无法复盘'};
const reviewProblem={write_failed:'经验写入失败',write_outcome_unconfirmed:'经验写入结果未确认',
  review_thread_retired:'该角色的会话已结束',review_delivery_superseded:'复盘请求未能送达',
  role_unavailable:'角色不可用',review_turn_incomplete:'复盘回合未正常完成',
  read_failed:'经验读取失败',review_id_missing:'先前的写入缺少复盘编号，尚未确认补交成功'};
const reviewCorrection='This write was rejected before storage. To correct it, keep the original operation, entry_id and content unchanged (keep omitted fields omitted). Add the exact review_id from the matching host_experience_finalize and scope:"global" in this same role turn. Never guess the ID. A different write cannot correct the rejected one. Never replay an unknown outcome.';
// Render the same notice for older desktops and the audit log. Only fixed UI
// phrases and public counters go to the localizer, never the lesson itself.
const reviewText=parts=>parts.map(([phrase,values])=>phrase.replace(/\{(\w+)\}/g,(_,key)=>values[key])).join('');
const text=value=>typeof value==='string'&&value.trim().length>0;
// A replacement worker can reuse both the public run reference and delivery IDs.
const feedbackScope=owner=>({episode_id:owner.session?.episodeId??null,
  run_ref:owner.runRef??null,route_epoch:owner.routeEpoch});
function tacticalLoadFromText(value){
  const input=value.trim();
  const directive=/^(?:(?:tactical[_ -])?checkpoint\s+)?action\s*[:=]\s*["']?load["']?(?:\s*[,;，；]\s*|\s+)(.+)$/isu;
  const english=/^(?:(?:please\s+)?(?:load|reload)\s+(?:(?:tactical\s+)?(?:checkpoint|save(?:d game)?)(?:\s+|\s*[:：]\s*))?|checkpoint[_ -]load\s*[:：]?\s+)(.+)$/isu;
  const chinese=/^(?:请|请求\s*)?(?:(?:重新)?(?:读取|加载|载入)存档|读档(?:到|至)?)\s*[:：]?\s*(.+)$/su;
  const command=directive.exec(input)??english.exec(input)??chinese.exec(input);
  if(!command)return null;
  const target=/^(?:save_name\s*[:=]\s*)?(?:"([^"]+)"|'([^']+)'|`([^`]+)`|“([^”]+)”|「([^」]+)」|([\p{L}\p{N}_.-]+?))(?:[\s,，;；]+(?:profile_name\s*[:=]\s*|profile\s+)(?:"([^"]+)"|'([^']+)'|([\p{L}\p{N}_.-]+?))|\s*\(([\p{L}\p{N}_.-]+)\))?(?:[.!。！](?:\s.*)?|\s*)$/isu.exec(command[1]);
  if(!target)return null;
  const save_name=target.slice(1,7).find(text)?.trim();
  const profile_name=target.slice(7).find(text)?.trim();
  return save_name?{action:'load',save_name,...(profile_name?{profile_name}:{})}:null;
}
const OBJECTIVE_BULLET_PREFIX=/^[-*:：\s]+/;
const OBJECTIVE_RESIDUE=/^(?:[sS]|(?:NEW\s+)?MISSION\s+OBJECTIVES?[:\s]*|OBJECTIVES?[:\s]*)$/i;
const OBJECTIVE_HEADER=/NEW\s+MISSION\s+OBJECTIVES?\b/i;
const cleanedObjectiveLine=value=>{
  if(typeof value!=='string')return '';
  const trimmed=value.trim();
  if(!trimmed)return '';
  const cleaned=trimmed.replace(OBJECTIVE_BULLET_PREFIX,'').trim();
  return cleaned&&!OBJECTIVE_RESIDUE.test(cleaned)?cleaned:'';
};
const CONTROL_CHARACTERS=/[\u0000-\u001f\u007f]/;
// Streaming opening information can arrive in several batches after the handoff
// health call. Retry only a bounded number of times, and never treat a missing or
// non-advancing delivery barrier as progress.
const MAX_PENDING_DELIVERY_RETRIES=8;
const MAX_TRACKED_ROLE_CALLS=256;
const MAX_EXPERIENCE_TURNS_PER_THREAD=4;
// These stages cannot invalidate an otherwise verified Stop. Their failure is
// reported as a non-fatal warning; the owned runtime and native worker still
// reach their authoritative exit receipts.
const NON_CRITICAL_STOP_STAGES=new Set([
  'interaction_interrupt','tactics_interrupt','login','stop_record',
]);
const deliveryBarrierOf=result=>Number.isSafeInteger(result?.delivery_barrier)?result.delivery_barrier:-1;
const pendingStartupDelivery=result=>result?.status==='rejected'&&result.reason==='startup_information_delivery_pending';
const invalidSaveContextKey=value=>{
  if(typeof value!=='string'||!value.trim()||Buffer.byteLength(value,'utf8')>256||
    value.includes('\\')||value.includes('..')||CONTROL_CHARACTERS.test(value))return true;
  const parts=value.trim().split('/');
  if(parts.length!==1&&parts.length!==2)return true;
  return parts.some(part=>{
    const trimmed=part.trim();
    return !trimmed||trimmed==='.'||trimmed==='..';
  });
};
const plainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
  (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
const inside=(path,parent)=>{const rel=relative(resolve(parent),resolve(path));return rel===''||(!rel.startsWith('..')&&!isAbsolute(rel));};
const forbiddenModel=model=>/^gpt-5[.-]6(?:-|$)/.test(model)||model==='gpt-6-sol';
const OFFLINE_EXPERIENCE_TIMEOUT_MS=10000;
const OFFLINE_EXPERIENCE_MAX_OUTPUT=4*1024*1024;
const offlineExperienceUnavailable=()=>({status:'unavailable',reason:'offline_experience_unavailable'});

// Offline role experience is a host-owned CLI operation, never a role choice.
// Only one JSON object crosses back; helper stderr and failures stay private.
function runOfflineExperienceCli({python,script,role,knowledgeMode,runRef,sharedExperienceDir,args,helperArgs=[],
  timeoutMs=OFFLINE_EXPERIENCE_TIMEOUT_MS}){
  return new Promise(resolveResult=>{
    let child,settled=false,timer=null,output='',outputBytes=0,failed=false;
    const decoder=new StringDecoder('utf8');
    const finish=value=>{if(settled)return;settled=true;if(timer!==null)clearTimeout(timer);resolveResult(value);};
    const fail=()=>{if(settled||failed)return;failed=true;try{child?.kill();}catch{}};
    try{
      child=spawn(python,['-E','-B',script,...helperArgs,'--role',role,'--knowledge-mode',knowledgeMode,'--run-ref',runRef,
        ...(knowledgeMode==='official_standard'?['--shared-experience-dir',sharedExperienceDir]:[])],
      {stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false});
    }catch{finish(offlineExperienceUnavailable());return;}
    timer=setTimeout(fail,Number.isSafeInteger(timeoutMs)&&timeoutMs>0?timeoutMs:OFFLINE_EXPERIENCE_TIMEOUT_MS);
    timer.unref?.();
    child.on('error',fail);
    child.stdout.on('error',fail);
    child.stderr.on('error',fail);
    child.stderr.resume();
    child.stdout.on('data',chunk=>{
      const value=Buffer.isBuffer(chunk)?chunk:Buffer.from(String(chunk),'utf8');
      outputBytes+=value.length;
      if(failed||outputBytes>OFFLINE_EXPERIENCE_MAX_OUTPUT){fail();return;}
      output+=decoder.write(value);
    });
    child.on('close',()=>{
      if(settled)return;
      if(failed){finish({...offlineExperienceUnavailable(),outcome_unknown:true});return;}
      output+=decoder.end();
      const line=output.trim().split(/\r?\n/).filter(Boolean).at(-1);
      let value;try{value=JSON.parse(line);}catch{value=null;}
      if(value===null||typeof value!=='object'||Array.isArray(value))
        finish({...offlineExperienceUnavailable(),outcome_unknown:true});
      else finish(value);
    });
    try{child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(args)+'\n');}
    catch{fail();}
  });
}

export const INTERACTION_ALLOWED_SOURCES=Object.freeze([
  'events','objectives','menu_status','lifecycle_status','experience',
]);
export const INTERACTION_EVENT_KINDS=new Set([
  'text','research_completed','upgrade_completed','building_completed',
  'nuclear_launch_warning','nuclear_marker_seen','nuclear_marker_no_longer_current',
]);
export {TACTICS_IMMEDIATE_SOURCES,TACTICS_RECOVERY_SOURCES,TACTICS_DROPPED_SOURCES,
  TACTICS_IMMEDIATE_DROPPED_EVENT_KINDS};

// Use the same role policy for single events and journal pages. Preserve
// non-event records and the source batch used for the Operator receipt.
export function filterEventKinds(messages,predicate,project=null){
  if(typeof predicate!=='function')throw new TypeError('event kind predicate required');
  const list=Array.isArray(messages)?messages:messages==null?[]:[messages];
  const selected=[];
  for(const message of list){
    if(!message||!Array.isArray(message.records)){selected.push(message);continue;}
    const records=[];
    for(const record of message.records){
      if(record?.source!=='events'){records.push(record);continue;}
      if(!Array.isArray(record.result?.events)){
        const event=record.result;
        if(typeof event?.kind!=='string')records.push(record);
        else if(predicate(event.kind,event,message))records.push(project?{...record,result:project(event)}:record);
        continue;
      }
      let events=record.result.events.filter(event=>predicate(event?.kind,event,message));
      if(project)events=events.map(project);
      if(!events.length)continue;
      const result={...record.result,events};
      if(Object.hasOwn(record.result,'event_count'))result.event_count=events.length;
      records.push({...record,result});
    }
    if(!records.length)continue;
    selected.push({...message,records});
  }
  return selected;
}

export function filterExperienceRecordForRole(record,role){
  if(record?.source!=='experience')return record;
  const result=record.result??{};
  const owns=entry=>role==='operator'?entry.author_role==='operator'||!entry.author_role||entry.author_role==='legacy_unassigned':
    entry.author_role===role;
  if(Array.isArray(result.entries)){
    const entries=result.entries.filter(owns);
    return entries.length?{...record,result:{...result,entries}}:null;
  }
  if(result.author_role!==undefined&&!owns(result))return null;
  return record;
}

const learningNameKey=value=>{
  const name=typeof value?.name==='string'?value.name.trim():'';
  if(name)return name.toLowerCase();
  const token=typeof value?.token==='string'?value.token:'';
  if(token.startsWith('name:')){
    const fallback=token.slice(5).trim();
    return fallback?fallback.toLowerCase():null;
  }
  return null;
};
const mergeLearningFields=(target,source)=>{
  if(!target||!source||typeof source!=='object')return target;
  for(const [key,value] of Object.entries(source)){
    if(key==='token'||key==='name'||key==='learning_status'||value===undefined)continue;
    if(target[key]===undefined||target[key]===null)target[key]=clone(value);
    else if(key==='learned_summary'&&target[key]&&typeof target[key]==='object'&&
      value&&typeof value==='object'){
      const merged=clone(target[key]);
      for(const [nested,nestedValue] of Object.entries(value))
        if(merged[nested]===undefined||merged[nested]===null)merged[nested]=clone(nestedValue);
      target[key]=merged;
    }
  }
  return target;
};

export function validateComputerUseApproval(schema,value){
  if(!schema||typeof schema!=='object'||Array.isArray(schema))throw new Error('Computer Use approval schema unavailable');
  const supported=new Set(['type','enum','properties','required','additionalProperties','items','description','title',
    'default','$schema','format','minimum','maximum','minLength','maxLength','minItems','maxItems']);
  if(Object.keys(schema).some(key=>!supported.has(key)))throw new Error('unsupported Computer Use approval schema');
  const types=Array.isArray(schema.type)?schema.type:[schema.type];
  const matches=type=>type==='null'?value===null:type==='array'?Array.isArray(value):type==='object'?
    value!==null&&typeof value==='object'&&!Array.isArray(value):type==='integer'?Number.isSafeInteger(value):
      type==='number'?typeof value==='number'&&Number.isFinite(value):['string','boolean'].includes(type)&&typeof value===type;
  if(!types.length||!types.every(type=>['null','array','object','integer','number','string','boolean'].includes(type))||!types.some(matches))
    throw new Error('Computer Use approval content has an invalid type');
  if(schema.enum&&!schema.enum.some(item=>JSON.stringify(item)===JSON.stringify(value)))throw new Error('Computer Use approval content is outside its enum');
  if(value!==null&&typeof value==='object'&&!Array.isArray(value)){
    const properties=schema.properties??{};
    if((schema.required??[]).some(key=>!Object.hasOwn(value,key)))throw new Error('Computer Use approval content is missing a required field');
    for(const [key,item] of Object.entries(value)){
      if(Object.hasOwn(properties,key))validateComputerUseApproval(properties[key],item);
      else if(schema.additionalProperties===false)throw new Error('Computer Use approval content contains an unknown field');
      else if(schema.additionalProperties&&typeof schema.additionalProperties==='object')validateComputerUseApproval(schema.additionalProperties,item);
    }
  }
  if(Array.isArray(value)){
    if(schema.minItems!==undefined&&value.length<schema.minItems||schema.maxItems!==undefined&&value.length>schema.maxItems)
      throw new Error('Computer Use approval content has an invalid item count');
    if(schema.items)for(const item of value)validateComputerUseApproval(schema.items,item);
  }
  if(typeof value==='number'&&(schema.minimum!==undefined&&value<schema.minimum||schema.maximum!==undefined&&value>schema.maximum))
    throw new Error('Computer Use approval content is outside its number range');
  if(typeof value==='string'&&(schema.minLength!==undefined&&[...value].length<schema.minLength||schema.maxLength!==undefined&&[...value].length>schema.maxLength))
    throw new Error('Computer Use approval content has an invalid string length');
}

export async function findCodexExecutable(explicit){
  if(explicit){const path=resolve(explicit);if(!(await stat(path)).isFile())throw new Error('Codex executable not found');return path;}
  const base=join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'OpenAI','Codex','bin');
  const rows=[];
  try{for(const item of await readdir(base,{withFileTypes:true}))if(item.isDirectory()){
    const path=join(base,item.name,'codex.exe');try{const s=await stat(path);if(s.isFile())rows.push({path,time:s.mtimeMs});}catch{}}}catch{}
  rows.sort((a,b)=>b.time-a.time);if(rows[0])return rows[0].path;
  for(const directory of (process.env.PATH??'').split(delimiter).filter(isAbsolute)){
    const path=join(directory,process.platform==='win32'?'codex.exe':'codex');
    if((await stat(path).catch(()=>null))?.isFile())return path;
  }
  throw new Error('Supply the installed Codex executable path.');
}
export function isolatedEnvironment(runtimeHome,source=process.env){
  const allowed=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|HOMEDRIVE|HOMEPATH|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  const env=Object.fromEntries(Object.entries(source).filter(([key])=>allowed.test(key)));
  env.CODEX_HOME=runtimeHome;return env;
}
export function verifyIsolatedConfig(response){
  if(!response?.config||!Array.isArray(response.layers))throw new Error('effective configuration sources unavailable');
  for(const key of ['instructions','developer_instructions','compact_prompt'])
    if(response.config[key]!=null&&response.config[key]!=='')throw new Error('unexpected inline runtime instruction: '+key);
  for(const [key,value] of Object.entries(ISOLATED_CONFIG)){
    const actual=key.split('.').reduce((item,part)=>item?.[part],response.config);
    if(actual!==value)throw new Error('isolated runtime setting not effective: '+key);
  }
}

// All three model roles share the existing single game worker. Ordinary calls
// serialize here; context control bypasses this queue and keeps its priority lane.
const selectionTicketFields=['pid','process_creation','epoch','generation','count'];
function mapSelectionTickets(value,visit){
  if(Array.isArray(value))return value.map(item=>mapSelectionTickets(item,visit));
  if(!plainObject(value))return value;
  if(selectionTicketFields.every(key=>Object.hasOwn(value,key)))return visit(value);
  return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,mapSelectionTickets(item,visit)]));
}
const scopeSelectionTickets=(value,scope)=>mapSelectionTickets(value,ticket=>({...ticket,host_ticket_scope:scope}));
export class SerializedTransport {
  constructor(base,{ticketScope=null}={}){this.base=base;this.ticketScope=ticketScope;this.queue=[];this.busy=false;this.closing=false;}
  get child(){return this.base.child;}
  get exitPromise(){return this.base.exitPromise;}
  request(request,{guard=null,signal}={}){
    if(this.closing)return Promise.reject(new Error('game transport closing'));
    if(this.ticketScope&&GAME_ACTIONS.includes(request.op)){
      let stale=false;
      const args=mapSelectionTickets(request.args,({host_ticket_scope,...ticket})=>{
        if(host_ticket_scope!==this.ticketScope)stale=true;
        return ticket;
      });
      if(stale)return Promise.resolve({result:{...rejected('stale_episode_ticket'),command_sent:false}});
      if(request.args!==undefined)request={...request,args};
    }
    return new Promise((resolve,reject)=>{this.queue.push({request,resolve,reject,guard,signal,
      priority:GAME_ACTIONS.includes(request.op)?0:request.op==='reference_read'?1:2});this.drain();});
  }
  async drain(){
    if(this.busy||this.closing)return;this.busy=true;
    try{while(this.queue.length&&!this.closing){this.queue.sort((a,b)=>a.priority-b.priority);const entry=this.queue.shift();
      try{entry.resolve(entry.guard&&!entry.guard()?{result:rejected('stale_experience_review')}:
        this.scopeResponse(await this.base.request(entry.request,{signal:entry.signal})));}catch(error){entry.reject(error);}}}
    finally{this.busy=false;}
  }
  control(...args){return this.base.control(...args);}
  sessionControl(...args){return this.base.sessionControl(...args);}
  roleProtectionControl(...args){return this.base.roleProtectionControl(...args);}
  deliveredThrough(...args){return this.base.deliveredThrough(...args);}
  inputBeforeResult(id){return this.base.inputBeforeResult?.(id)??null;}
  scopeResponse(response){return this.ticketScope?scopeSelectionTickets(response,this.ticketScope):response;}
  result(){return this.scopeResponse(this.base.result?.());}
  endInput(){if(!this.closeTask){this.closing=true;for(const item of this.queue.splice(0))item.reject(new Error('game transport closing'));
    this.closeTask=this.base.endInput();}return this.closeTask;}
}

// A real app-server acceptance is the receipt. Persisting a message locally is
// only queueing, never model acceptance. Unknown input is retained, never retried.
export class RoleInput {
  constructor(owner,role,threadId,{compactModelInput=false}={}){this.owner=owner;this.role=role;this.threadId=threadId;this.activeTurn=null;
    this.compactModelInput=compactModelInput;
    this.tail=Promise.resolve();this.information=new PlayerInformationState();this.phase='active';this.seen=new Set();
    this.acceptedAttackRun=null;this.acceptedAttackSequence=0;
    if(role==='tactics'){
      this.delivery=new RoleDelivery();
      this.digestRevision=0;
      if(owner.tacticsDigest)owner.tacticsDigest.delivery=this.delivery;
      this.tacticsWait=new TacticsWait(this);
    }
    this.retired=false;}
  retire(){
    // Retirement is synchronous and final. Releasing compaction lets any
    // queued delivery wake up and observe the retired gate before it can issue
    // another turn on this thread.
    this.tacticsWait?.reset('role_retired');
    this.retired=true;this.phase='stopped';this.releaseCompaction();
  }
  releaseCompaction(){
    const value=this.compaction;
    this.compaction=null;
    if(!value)return null;
    if(value.timer!==null&&value.timer!==undefined)clearTimeout(value.timer);
    try{value.release?.();}catch{}
    return value;
  }
  requestModelInput(method,params){
    if(typeof this.owner.requestRoleModelInput==='function')return this.owner.requestRoleModelInput(method,params);
    return this.owner.rpc.request(method,params);
  }
  deliver(messages,{rebase=false,guard=null,activeOnly=false,appendTacticsDigest=null,restore=null}={}){
    if(this.retired)return Promise.reject(new Error('role input retired'));
    let revision=this.delivery?.revision;
    const scope=feedbackScope(this.owner);
    const id=randomUUID(),original=clone(projectDelivery(messages,this.delivery)),copy=normalizeAttackLocationMessages(original,
      {tacticsImmediate:this.role==='tactics'});
    if(messages.length&&!copy.length&&!appendTacticsDigest&&!restore&&this.delivery&&!this.delivery.allEnabled)
      return Promise.resolve({status:'filtered_by_role'});
    const wait=this.tacticsWait;
    const peer=wait&&copy.some(m=>m.type==='role_message');
    if(peer)wait.pendingPeers=(wait.pendingPeers??0)+1;
    if(wait)wait.pending++;
    const delivery=this.tail.then(async()=>{
      if(guard&&!guard())return {status:'superseded'};
      if(activeOnly&&!this.activeTurn)return {status:'no_active_turn'};
      if(this.retired)throw new Error('role input retired');
      if(this.owner.stopped||this.failed||this.phase==='unavailable')throw new Error('role input unavailable');
      if(copy!==original&&!copy.length)return {status:'filtered_role_events'};
      if(!appendTacticsDigest&&!restore)await this.owner.record('input_queued',{role:this.role,input_id:id,messages:copy});
      if(guard&&!guard())return {status:'superseded'};
      if(this.retired)throw new Error('role input retired');
      while(this.compaction){await this.compaction.promise;
        if(guard&&!guard())return {status:'superseded'};
        if(this.retired)throw new Error('role input retired');
        if(this.owner.stopped||this.failed||this.phase==='unavailable')throw new Error('role input stopped');}
      if(guard&&!guard())return {status:'superseded'};
      if(this.retired)throw new Error('role input retired');
      let inputMessages=copy;
      const run=this.owner.runRef;
      if(restore){
        const records=restore();
        if(!records.length)return {status:'no_cached_state'};
        inputMessages=[{type:'information',run_ref:run,records}];
        await this.owner.record('input_queued',{role:this.role,input_id:id,messages:inputMessages});
        if(guard&&!guard())return {status:'superseded'};
      }
      let attackSequence=this.acceptedAttackRun===run?this.acceptedAttackSequence:0;
      let hasAttack=false;
      if(this.role==='tactics'&&copy.some(message=>message.records?.some(record=>
        record.source==='events'&&record.result?.events?.some(isAttackLocationAlert)))){
        // The role tail serializes duplicate deliveries. Stage a cursor here
        // and commit it only after this thread's actual start/steer receipt.
        inputMessages=filterEventKinds(copy,(_kind,event,message)=>{
          if(!isAttackLocationAlert(event))return true;
          if(message.historical===true||message.replayed===true||message.run_ref!==run||
             !Number.isSafeInteger(event.sequence)||event.sequence<=attackSequence)return false;
          hasAttack=true;attackSequence=event.sequence;
          return true;
        });
        if(!inputMessages.length&&!appendTacticsDigest)return {status:'filtered_attack_replay'};
      }
      // A throttled request can begin while a recovery waits on this role's
      // tail. Keep its readiness and discrete baselines, but let the normal
      // digest accumulator supply the world snapshot when sampling ends.
      let tacticsDigestDeferred=false;
      if(this.role==='tactics'&&inputMessages.some(message=>message.type==='role_recovery')&&
        this.owner.holdsTacticsDigest?.()){
        inputMessages=inputMessages.map(message=>{
          if(message.type!=='role_recovery'||!message.records?.some(record=>record.source==='tactics_macro_digest'))return message;
          tacticsDigestDeferred=true;
          return {...message,records:message.records.filter(record=>record.source!=='tactics_macro_digest')};
        });
      }
      // Materialize a periodic digest only at the actual publication gate. A
      // preceding role input, compaction, or log write may have let a retry
      // start since the original observation arrived.
      // The discrete rows were queued earlier than the staged digest.
      // Only the latter may include observations from newly reopened feeds.
      if(appendTacticsDigest&&revision!==this.delivery?.revision){
        inputMessages=projectDelivery(inputMessages,this.delivery.since(revision));
        revision=this.delivery.revision;
      }
      let digest=appendTacticsDigest?.();
      if(appendTacticsDigest){
        const candidate=digest?[...inputMessages,digest.message]:inputMessages;
        if(!candidate.length)return {status:'filtered_role_events'};
        await this.owner.record('input_queued',{role:this.role,input_id:id,messages:candidate});
        if(guard&&!guard())return {status:'superseded'};
        if(digest?.current())inputMessages=candidate;
        else if(digest){tacticsDigestDeferred=true;digest=null;}
      }
      if(tacticsDigestDeferred){
        await this.owner.record('input_queued_revision',{role:this.role,input_id:id,messages:inputMessages,
          reason:'tactics_digest_deferred'});
        if(!inputMessages.length)return {status:'tactics_digest_deferred'};
      }
      // Re-check at publication, after queued work, audit writes and compaction.
      // A close followed by a reopen must not revive any of that backlog.
      let token,prepared,modelText,input,receipt;
      const prepareInput=()=>{
        inputMessages=projectDelivery(inputMessages,this.delivery?.since(revision));
        if(!inputMessages.length)return false;
        token=wait?.stamp(inputMessages);
        prepared=this.information.prepare(encodeInformationInput(inputMessages),{rebase});
        const changedBaseline=this.delivery&&this.digestRevision!==this.delivery.revision;
        modelText=this.compactModelInput?compactInformationForModel(prepared.text,
          rebase||changedBaseline?null:this.information):prepared.text;
        input=[{type:'text',text:modelText}];
        return true;
      };
      const muted=async()=>{
        await this.owner.record('input_filtered',{role:this.role,input_id:id,reason:'role_delivery'});
        return {status:'filtered_by_role'};
      };
      try{
        if(this.retired)throw new Error('role input retired');
        if(guard&&!guard())return {status:'superseded'};
        if(this.owner.stopped||this.failed||this.phase==='unavailable')throw new Error('role input stopped before publication');
        if(!prepareInput())return muted();
        if(this.retired)throw new Error('role input retired');
        if(this.activeTurn){try{receipt=await this.requestModelInput('turn/steer',{threadId:this.threadId,expectedTurnId:this.activeTurn,input});}
          catch(error){if(error.outcomeUnknown||!Number.isInteger(error.code)||!this.owner.isInactiveTurn(error))throw error;
            if(this.retired)throw new Error('role input retired');
            if(guard&&!guard())return {status:'superseded'};
            this.activeTurn=null;
            if(activeOnly)return {status:'no_active_turn'};
            if(this.delivery?.revision!==revision&&!prepareInput())return muted();
            receipt=await this.start(input);}}
        else if(activeOnly)return {status:'no_active_turn'};
        else receipt=await this.start(input);
      }catch(error){
        if(guard&&!guard())return {status:'superseded'};
        await this.owner.record('input_unresolved',{role:this.role,input_id:id,error:safeErrorMetadata(error)});
        if(guard&&!guard())return {status:'superseded'};
        throw error;
      }
      if(guard&&!guard())return {status:'superseded'};
      prepared.commit();
      if(prepared.deliveredSources.includes('tactics_macro_digest'))this.digestRevision=revision;
      // Receipt and generation checks precede draining any staged changes.
      digest?.commit();
      if(this.role==='tactics')for(const message of inputMessages){
        const digestState=this.owner.tacticsDigest;
        if((message.type!=='role_recovery'&&!restore)||!digestState||message.run_ref!==digestState.runRef)continue;
        const snapshot=message.records?.find(r=>r.source==='tactics_macro_digest')?.result;
        // A deferred recovery leaves the next accepted digest owing a full table.
        // Compare subsequent updates to exactly what this role actually received.
        digestState.acceptRecovery(snapshot,{refresh:!!restore});
      }
      if(hasAttack){this.acceptedAttackRun=run;this.acceptedAttackSequence=attackSequence;}
      const turn_id=receipt.turnId??receipt.turn?.id;
      this.feedbackInput={...scope,turn_id,role_input_id:id};
      const accepted=projectDelivery(inputMessages,this.delivery?.since(revision));
      if(accepted.length){
        wait?.accepted(token,turn_id,accepted);
        this.owner.watch?.observe(this.role,this.delivery?.revision===revision?modelText:
          encodeInformationInput(projectDelivery(JSON.parse(modelText),this.delivery.since(revision))));
      }
      await this.owner.record('input_accepted',{role:this.role,input_id:id,turn_id,
        ...(token?{tactics_input:token.id}:{})});
      return receipt;
    });
    const task=wait?delivery.finally(()=>{wait.pending--;if(peer)wait.pendingPeers--;}):delivery;
    this.tail=task.catch(error=>{
      if(activeOnly||guard&&!guard())return;
      // A retired role must not escalate its own shutdown into a client fault.
      if(this.retired)throw error;
      this.failed=error;this.owner.roleUnavailable(this.role,error);throw error;
    });
    this.tail.catch(()=>{});return task;
  }
  async start(input){
    if(this.owner.stopped)throw new Error('client stopped');
    if(this.retired)throw new Error('role input retired');
    let result;
    try{result=await this.requestModelInput('turn/start',{threadId:this.threadId,input});}
    catch(error){if(this.owner.stopped)throw new Error('client stopped during model start',{cause:error});throw error;}
    if(this.owner.stopped||this.retired){
      // Stop/rotation may have run before turn/start supplied an ID. Never
      // resurrect the role from that late receipt; the owned runtime is also
      // closed or retired by the caller.
      if(text(result?.turn?.id))try{await this.owner.interruptTurn(this.threadId,result.turn.id);}catch{}
      throw new Error(this.owner.stopped?'client stopped during model start':'role input retired');
    }
    this.activeTurn=this.lastCompleted===result.turn.id?null:result.turn.id;return result;
  }
  beginCompaction(itemId,turnId=this.activeTurn){
    if(this.owner.stopped||this.retired||this.failed||this.phase==='unavailable'||
      !text(itemId)||this.seen.has(itemId)||this.compaction?.itemId===itemId)return false;
    if(this.compaction){this.owner.roleUnavailable(this.role,new Error('overlapping context compactions'));return false;}
    this.tacticsWait?.cancel('compaction');
    this.recovery=null;
    let release;const promise=new Promise(done=>{release=done;});
    const compaction={itemId,turnId,generation:randomUUID(),episodeId:this.owner.session?.episodeId,
      promise,release,timer:null};
    this.compaction=compaction;this.phase='compacting';
    this.watchCompaction(compaction);
    return true;
  }
  watchCompaction(compaction){
    const current=()=>!this.owner.stopped&&!this.retired&&this.compaction===compaction;
    // Elapsed time is only a reason to check the exact turn. Query a bounded
    // page without items so long histories and ongoing compactions stay cheap.
    compaction.timer=setTimeout(async()=>{
      if(!current())return;
      try{
        if(text(compaction.turnId)){
          const {data}=await this.owner.rpc.request('thread/turns/list',
            {threadId:this.threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
          if(current())this.owner.finishRoleCompactionTurn(this.role,this,data?.[0]);
        }
      }catch(error){
        // An unknown read outcome does not establish that the turn failed.
      }finally{
        if(current())this.watchCompaction(compaction);
      }
    },this.owner.compactionTimeoutMs);
    compaction.timer.unref?.();
  }
  finishCompaction(itemId){
    if(this.owner.stopped||this.retired||this.phase==='unavailable'||this.seen.has(itemId))return null;
    if(!this.compaction)this.beginCompaction(itemId);
    if(this.compaction?.itemId!==itemId)return null;
    const value=this.releaseCompaction();
    if(!value)return null;
    this.seen.add(itemId);
    this.recovery={generation:value.generation,episodeId:value.episodeId,run:this.owner.runRef??'not-connected',accepted:false};
    this.phase='recovering';return this.recovery;
  }
  close(){this.retire();}
}

export class ThreeRoleClient extends EventEmitter {
  constructor({rpc=null,store=null,connectHost=connectLeanPlayer,root=apiRoot()??REPOSITORY,computerUse=null,computerUseApprovalTimeoutMs=300000,
    stopTimeoutMs=12000,runtimeCloseTimeoutMs=5000,compactionTimeoutMs=45000,tacticsDigestIntervalMs=15000,minEventDigestGapMs=3000,routeAckTimeoutMs=20000,
    createGamePreparation=createNativeGamePreparation,saveContextDir,saveDir=gameExecutable()?resolve(gameExecutable(),'..','save'):null,
    tacticalSaveCooldownMs=300000,
    saveContextStore=null,sharedExperienceDir=null,sharedKnowledgePath=null,scriptStateRoot=gameStateRoot(null),
    pythonExecutable=null,offlineExperienceRunner=null,loopbackProxyFactory=null,gamePredecessor=null,
    snapshotGameProcesses=()=>windowsProcessDriver().snapshot()}={}){
    super();this.rpc=rpc;this.store=store;this.connectHost=connectHost;this.root=root;
    this.loopbackProxy=null;
    this.loopbackProxyFactory=loopbackProxyFactory??(rpc?null:startCodexLoopbackProxy);
    this.retryStatusUpdates=new Map();
    this.spawnAppServerFactory=spawnAppServer;
    this.prepareComputerUseFactory=prepareComputerUse;
    this.sharedExperienceDir=sharedExperienceDir||null;this.sharedKnowledgePath=sharedKnowledgePath||null;
    this.pythonExecutable=pythonExecutable||null;
    this.offlineExperienceRunner=offlineExperienceRunner;
    this.offlineExperienceTail=Promise.resolve();
    this.scripts=new ScriptLibrary(scriptStateRoot,{onFailure:()=>{
      if(!this.stopped)this.publish('diagnostic',{type:'script_store_unavailable'});
    }});
    this.watch=new RoleWatch(this);
    this.activity=new RoleActivity(this);
    this.notebookEpoch=Object.create(null);
    this.notebookRun=null;
    this.notebooks=new NotebookRetrieval({onDiagnostic:({event,role,scope,count,service,reason})=>{
      if(!this.stopped)this.record('notebook_retrieval',{event,role,scope,count,service,reason}).catch(()=>{});
    }});
    this.createGamePreparation=createGamePreparation;
    this.gamePredecessor=gamePredecessor;
    this.snapshotGameProcesses=snapshotGameProcesses;
    this.saveDir=saveDir;this.tacticalSaveCooldownMs=tacticalSaveCooldownMs;
    this.saveContextStore=saveContextStore??new SaveContextStore({baseDir:saveContextDir});
    this.saveContextDir=saveContextDir??this.saveContextStore.baseDir;
    this.recentPlayerChat=[];this.recentRoleComms=[];
    this.episodeBriefing={briefing_text:'',objectives_text:'',in_game_objectives:[]};
    this._pendingObjectiveHeader=null;
    this.preSaveScan=null;this.pendingLoadBundle=null;this.carryForwardProfileDirs=[];this.pendingInGameReload=false;this.activeSaveProfile=null;
    this.tacticalCheckpointRequests=new Map();
    this.currentMissionSaves=new Map();
    // Rolling auto-save state is deliberately separate from the current episode
    // id: an empty Menu session must never replace a real last-ended snapshot.
    this.episodeAutoSaveActive=false;this.episodeAutoSaveEpisodeId=null;this.episodeAutoSaveRunRoot=null;
    this.episodeAutoSaveStopping=false;this.episodeAutoSaveRetiring=false;this.lastAutoSavedEpisode=null;
    this.bindings=new Map();this.roles={};this.goalVersion=0;this.actionSeq=0;this.mode='normal';
    this.plans=new Map();this.calls=new Map();this.callTail=Promise.resolve();this.observed=new Map();this.knownFullyKnown=new Set();this.queueSeq=0;
    this.learningPageRun=null;this.durableCatalog=null;this.durableCatalogByToken=new Map();this.learningSeenTokens=new Set();
    this.learningLegacyRows=new Map();this.learningTypeNames=new Map();
    this.selectionTail=Promise.resolve();this.modelLock={locked:false,phase:'setup'};
    this.knowledgeMode='official_standard';
    this.computerUse=computerUse;this.computerUseApprovals=new Map();this.computerUseTurnEnd=null;
    if(!Number.isSafeInteger(computerUseApprovalTimeoutMs)||computerUseApprovalTimeoutMs<1)throw new Error('invalid Computer Use approval timeout');
    this.computerUseApprovalTimeoutMs=computerUseApprovalTimeoutMs;
    for(const value of [stopTimeoutMs,runtimeCloseTimeoutMs,routeAckTimeoutMs])if(!Number.isSafeInteger(value)||value<1)throw new Error('invalid stop timeout');
    this.stopTimeoutMs=stopTimeoutMs;this.runtimeCloseTimeoutMs=runtimeCloseTimeoutMs;this.routeAckTimeoutMs=routeAckTimeoutMs;
    if(!Number.isSafeInteger(compactionTimeoutMs)||compactionTimeoutMs<1)throw new Error('invalid compaction timeout');
    this.compactionTimeoutMs=compactionTimeoutMs;
    this.runRef=null;this.lastCompletedRunRef=null;this.lastCompletedRunOrigin=null;this.terminalRunRef=null;
    this.retiredEpisodeNotes=null;
    this.experienceFinalize=null;this.experienceFinalizes=new Map();this.experienceReviewTurns=new Map();
    this.experienceReviewStarts=new Map();
    this.terminalExperienceWrites=new Set();
    this.stopSettled=false;this.stopSettledError=false;this.stopSettledSuccess=false;
    this.stopTaskRef=null;this.stopWarnings=[];this.stopPersistence=null;
    if(!Number.isSafeInteger(tacticsDigestIntervalMs)||tacticsDigestIntervalMs<1)throw new Error('invalid tactics digest interval');
    if(!Number.isSafeInteger(minEventDigestGapMs)||minEventDigestGapMs<0)throw new Error('invalid tactics event digest gap');
    this.tacticsDigestIntervalMs=tacticsDigestIntervalMs;this.minEventDigestGapMs=minEventDigestGapMs;
    this.tacticsDigest=new TacticsMacroDigest({digestIntervalMs:tacticsDigestIntervalMs,minEventDigestGapMs});
    this.routeTimers=new Map();this.compactionPendingRoutes=new Map();this.routeEpoch=0;this.rotationTask=null;
    // Per-episode/per-run receipt state for the visual opening-dialogue relay.
    // It prevents a retried bind from replaying an already accepted role input
    // while a failed second delivery still retries the missing recipient.
    this.openingDialogueDelivery=null;
  }
  // Experience writes may only bind to a live worker. A worker that already
  // emitted its terminal receipt can never be addressed again even if the
  // transport object has not been cleared yet.
  get connected(){
    return !this.stopped&&!!this.operator?.transport&&text(this.runRef)&&
      this.terminalRunRef!==this.runRef;
  }
  noteRunCompleted(runRef=this.runRef){
    if(!text(runRef))return;
    this.notebookRun=null;
    for(const role of ROLES)this.invalidateNotebook(role,true);
    this.lastCompletedRunRef=runRef;
    this.lastCompletedRunOrigin=this.session?.episodeId?`terminal:${this.session.episodeId}:${runRef}`:runRef;
    this.terminalRunRef=runRef;
  }
  noteRunStarted(runRef=this.runRef){
    if(!text(runRef))return;
    this.lastCompletedRunRef=null;this.lastCompletedRunOrigin=null;this.terminalRunRef=null;
    this.retiredEpisodeNotes=null;
    const binding=this.nativeGamePreparation??this.operator?.transport;
    if(binding&&this.notebookRun?.binding===binding&&this.notebookRun.runRef===runRef)return;
    this.notebookRun={binding,runRef};
    for(const role of ROLES){
      this.invalidateNotebook(role,true);
      if(this.roles[role]&&this.notebooks.worker)void this.warmNotebook(role);
    }
  }
  publish(event,data={}){this.emit('event',{event,...data,...(event==='status'?{model_lock:{...this.modelLock},
    game_binding_retry_available:this.gameBindingRetryAvailable===true}:{})});}
  publishPlayerNotice(source,message,reviewParts,savePause){
    if(this.stopped)return;
    const notice={role:'interaction',phase:'final_answer',source,text:message,
      ...(reviewParts?{review_parts:reviewParts}:{}),...(savePause?{save_pause:savePause}:{})};
    this.publish('assistant',notice);
    this.record('assistant',notice).catch(error=>this.publish('diagnostic',{
      type:'player_notice_record_failed',source,error:safeErrorMetadata(error)}));
  }
  publishRoleCompactionNotice(role,episodeId,recovered){
    if(!episodeId||this.session?.episodeId!==episodeId||this.session.stopped)return;
    const label=role==='tactics'?'战术组':role==='interaction'?'交流角色':null;
    if(label)this.publishPlayerNotice('role_compaction',`${label}${recovered?'已完成上下文整理并恢复就绪。':'正在整理上下文。'}`);
  }
  playerSessionStatus(){
    return {session:this.session?.status?.()??null,gameplay_roles:Object.fromEntries(
      ['operator','tactics'].map(role=>[role,this.roles[role]?.phase??'unavailable'])),
      ...(this.operatorCompactionPause&&this.operatorCompactionPause.session===this.session&&this.operatorCompactionPause.run===this.runRef&&
        this.operatorCompactionPause.sessionGeneration===this.session?.generation&&
        this.session?.phase==='playing'?{operator_compaction_pause_confirmed:true}:{})};
  }
  refreshInteractionSessionStatus(boundary){
    const role=this.roles.interaction,session=this.session;
    if(this.stopped||!role?.activeTurn||!session||
        boundary.episode_id!==session.episodeId||boundary.generation!==session.generation||boundary.phase!==session.phase)return;
    const run=session.runRef;
    const current=()=>!this.stopped&&this.session===session&&this.roles.interaction===role&&
      boundary.episode_id===session.episodeId&&boundary.generation===session.generation&&boundary.phase===session.phase&&run===session.runRef;
    role.deliver([{type:'host_session_status',boundary_event:boundary.event,...this.playerSessionStatus()}],
      {guard:current,activeOnly:true}).catch(()=>{});
  }
  setBindingRetryAvailability(available){
    const value=available===true&&(this.canConnectObservedGame()||this.canRetryUninstalledGameBinding()||this.canRepairReadonlyObservation());
    if(this.gameBindingRetryAvailable===value)return;
    this.gameBindingRetryAvailable=value;
    this.publish('status',{phase:value?'game_binding_retry_available':'game_binding_retry_unavailable',session:this.session?.status?.()});
  }
  canConnectObservedGame(){
    return !this.stopped&&!this.configurationUncertain&&!this.noInstallRecoveryTask&&!this.roleIncident&&
      this.nativeGamePreparation?.canceled!==true&&this.session?.canConnectObservedGame?.()===true;
  }
  canRetryUninstalledGameBinding(){
    const boundary=this.session?.lastBoundary;
    return !this.stopped&&!this.noInstallRecoveryTask&&!!this.session?.canRetryBinding?.()&&!this.runRef&&
      !this.operator?.transport&&!this.operator?.transportReady&&!this.roleIncident&&!!this.nativeGamePreparation&&!this.configurationUncertain&&
      boundary?.event==='fault_protection'&&boundary.cu_cleanup?.state==='released'&&boundary.cu_cleanup.admission===false;
  }
  canRepairReadonlyObservation(){
    const session=this.session,boundary=session?.lastBoundary,incident=this.roleIncident,protection=boundary?.protection;
    return !this.stopped&&!this.configurationUncertain&&this.mode==='protected'&&session?.phase==='fault'&&
      (session.faultReason??boundary?.reason)==='native_menu_state_unconfirmed'&&
      boundary?.event==='fault_protection'&&boundary.reason==='native_menu_state_unconfirmed'&&
      text(this.runRef)&&session.runRef===this.runRef&&!!this.operator?.transport&&!this.operator.failed&&
      session.validHealth(session.health)&&
      ROLES.every(role=>{const state=this.roles[role];return state?.threadId&&state.phase==='active'&&!state.failed;})&&
      !!incident&&incident.run_ref===this.runRef&&incident.thread_id===this.roles.operator.threadId&&
      protection?.pause_confirmed===true&&protection.protection_owned===true&&
      protection.run_ref===incident.run_ref&&protection.generation===incident.generation&&protection.incident_id===incident.incident_id&&
      boundary.cu_cleanup?.state==='released'&&boundary.cu_cleanup.admission===false&&
      this.readonlyObservationRecovery?.incident!==incident.incident_id;
  }
  record(type,data={}){return this.store?.append(type,data)??Promise.resolve({type,...data});}
  observeRateLimit(event){
    const role=this.bindings.get(event.thread_id)??null;
    const summary=event.kind==='summary';
    const transportAttempt=event.kind==='transport_attempt';
    // Every upstream rejection goes to the local evidence file. Only the
    // counters and the local request identity belong on the paired desktop.
    this.record(summary?'provider_429_summary':transportAttempt?'provider_transport_retry':'provider_429_attempt',{...event,role}).catch(()=>{
      if(this.retryLogWriteFailed)return;
      this.retryLogWriteFailed=true;
      this.publish('diagnostic',{type:'provider_retry_log_write_failed'});
    });
    if(!this.stopped&&role==='tactics'&&(event.retrying||summary)){
      this.updateTacticsDigestRetry({role,threadId:event.thread_id,turnId:event.turn_id,
        requestId:event.request_id,...event.context,phase:summary?(event.sampling_complete?'sampling_ended':'aborted'):'retrying'});
    }
    // A cold request that only reset its transport has no 429 attempt to show.
    // Publishing here would surface a false "429 rejected 0 times" banner.
    if((transportAttempt||summary)&&!(event.attempt>0)&&!this.retryStatusUpdates.has(event.request_id))return;
    if(!summary&&(!event.retrying||this.stopped))return;
    const phase=summary?(event.outcome==='recovered'?'recovered':event.outcome==='aborted'?'aborted':'failed'):'waiting';
    const status={role,request_id:event.request_id,attempt:event.attempt,elapsed_ms:Math.round(event.elapsed_ms),phase};
    const pending=this.retryStatusUpdates.get(event.request_id);
    if(summary){
      clearTimeout(pending?.timer);
      this.retryStatusUpdates.delete(event.request_id);
      this.publish('provider_retry_status',status);
      return;
    }
    if(!pending){
      this.retryStatusUpdates.set(event.request_id,{lastSent:performance.now(),timer:null,status});
      this.publish('provider_retry_status',status);
      return;
    }
    pending.status=status;
    if(pending.timer)return;
    const delay=Math.max(0,750-(performance.now()-pending.lastSent));
    pending.timer=setTimeout(()=>{
      pending.timer=null;
      if(this.stopped||this.retryStatusUpdates.get(event.request_id)!==pending)return;
      pending.lastSent=performance.now();
      this.publish('provider_retry_status',pending.status);
    },delay);
    pending.timer.unref();
  }
  createSessionSupervisor(){
    if(this.session)return;
    const sessionControl=async(phase,args={},{allowRejectedReasons=null}={})=>{
      if(this.stopped||!this.operator?.transport)throw new Error('current game host unavailable');
      const run=args.run_ref??this.runRef,generation=args.generation??this.session.generation;
      if(!text(run))throw new Error('current game run unconfirmed');
      const result=await this.operator.transport.sessionControl({phase,run_ref:run,generation,...args});
      const tolerated=result.status==='rejected'&&Array.isArray(allowRejectedReasons)&&
        allowRejectedReasons.includes(result.reason);
      if(['rejected','unavailable','failed'].includes(result.status)&&!tolerated)
        throw new Error(result.reason??'session_control_failed');
      if(Number.isSafeInteger(result.delivery_barrier))await this.operator.transport.deliveredThrough(result.delivery_barrier);
      return result;
    };
    const guardedControl=async(phase,{guard=null,allowRejectedReasons=null,...args}={},options=null)=>{
      const token=this.session.operationToken();
      const current=()=>!this.stopped&&!this.session.stopped&&this.session.current(token)&&(!guard||guard());
      if(!current())throw new Error('session_control_superseded');
      const result=await sessionControl(phase,args,
        {allowRejectedReasons:options?.allowRejectedReasons??allowRejectedReasons});
      if(!current())throw new Error('session_control_superseded');
      return result;
    };
    const lifecycle=this.computerUse.lifecycle;
    this.session=new SessionSupervisor({cu:{enable:async args=>{const result=await lifecycle.enable(args.savePauseId?
        {...args,savePauseCheck:event=>this.checkSavePauseClick(event)}:args);
        this.computerUseGeneration=result.generation;
        this.computerUseReady=result.state==='ready'&&result.admission===true;return result;},status:()=>lifecycle.status(),
      release:async args=>{this.computerUseReady=false;const errors=this.cancelComputerUseApprovals();const result=await lifecycle.release(args);
        if(errors.length)throw errors[0];return result;}},
      cuPrompts:this.computerUse?.prompts??null,
      roles:role=>({threadId:this.roles[role]?.threadId,unavailable:!this.roles[role]||
        ['unavailable','stopped'].includes(this.roles[role].phase)||!!this.roles[role].failed,
        preparing:['compacting','recovering'].includes(this.roles[role]?.phase)}),
      deliver:(role,messages,options)=>role==='operator'?this.operator.deliver(encodeInformationInput(messages),options):this.roles[role].deliver(messages,options),
      notify:message=>this.publishPlayerNotice('session_supervisor',message),
      onExperienceFinalize:signal=>this.startExperienceFinalize(signal),
      hasActiveWorker:()=>!!(this.operator?.transport||this.operator?.transportReady),
      // Readiness handoff carries the live host watermark so Tactics never has
      // to interrogate Operator for an action sequence it already owns.
      actionSeq:()=>this.actionSeq,
      goalVersion:()=>this.goalVersion,
      onPlayerControl:({source,episode_id}={})=>{
        const notes=this.retiredEpisodeNotes;
        if(source==='load_save'&&notes?.session===this.session&&this.session.episodeId===episode_id&&
          this.retiredGameEpisode?.episodeId===notes.sourceEpisode&&this.pendingNextGame?.nextFrom===notes.runRoot&&
          !this.operator?.transport)notes.replacementEpisode=episode_id;
        this.capturePlayerSaveBaseline(source);
      },
      onBeforeHandoffReady:async({checkpointHandoff=false,episode_id,run_ref,defeatRecovery,tacticalSave,missionRestart}={})=>{
        const tactics=this.roles.tactics,threadId=tactics?.threadId,session=this.session;
        const current=()=>!this.stopped&&!session.stopped&&this.session===session&&
          session.episodeId===episode_id&&this.runRef===run_ref;
        const checkpoint=checkpointHandoff?{current,tacticsCurrent:()=>current()&&
          this.roles.tactics===tactics&&tactics?.threadId===threadId}:null;
        const loaded=defeatRecovery?.decision==='load'?defeatRecovery:tacticalSave??this.pendingLoadBundle;
        if(loaded&&current()){
          const {file}=this.findDefeatSave(this.defeatSaveFiles(),loaded.save_name,loaded.profile_name);
          if(file){
            if(!this.currentMissionSaves.has(file.save_key))this.currentMissionSaves.clear();
            this.rememberMissionSave(file);
          }
        }
        await this.deliverRestoredSaveContext(checkpoint);
        await this.deliverPendingOpeningDialogues(checkpoint);
        if(missionRestart&&checkpoint){
          this.carryForwardProfileDirs=[];
          const message={type:'mission_restart_bound',...missionRestart,episode_id,run_ref,action_seq:this.actionSeq,goal_version:this.goalVersion,
            instruction:'当前关已从头重开。既有任务、角色线程和已学经验延续。旧局动作、计划、单位令牌、位置、选择与就绪均已失效，请使用新局基线。'};
          this.queueCheckpointTacticsNotice(checkpoint,message.type,options=>tactics.deliver([message],options));
        }
        if(defeatRecovery&&checkpoint)this.queueCheckpointTacticsNotice(checkpoint,'defeat_recovery_bound',options=>
          tactics.deliver([{type:'defeat_recovery_bound',...defeatRecovery,episode_id,run_ref,action_seq:this.actionSeq,
            instruction:'同关恢复后已取得本次API基线。旧局位置、动作和计划引用无效，请根据新局状态调整计划。'}],options));
        const recovery=this.retainedTacticsRecovery;
        if(recovery?.state===tactics&&current()){
          Object.assign(recovery,{episodeId:episode_id,run:run_ref,current:()=>current()&&
            this.roles.tactics===tactics&&tactics?.threadId===threadId});
          this.resumeRetainedTacticsRecovery();
        }
      },
      onBriefingFinished:({briefing_text:briefingText})=>{
        if(!text(briefingText))return;
        this.episodeBriefing={...this.episodeBriefing,briefing_text:briefingText};
      },
      record:async(type,data)=>{
        if(type==='session_boundary'){
          const wait=this.roles.tactics?.tacticsWait;
          if(wait?.active&&!wait.current(wait.active.token))wait.cancel('session_changed');
          this.watch.check();
        }
        const result=await this.record(type,data);
        if(type==='session_boundary'){
          this.setBindingRetryAvailability(true);
          // Every committed supervisor boundary is the authoritative live phase
          // snapshot for deterministic UI controls. The existing fault event is
          // already that snapshot, so do not duplicate it.
          const faultStatus=data.event==='fault_protection'&&!this.stopped&&this.session?.phase==='fault';
          if(!this.stopped&&this.session&&!faultStatus)
            this.publish('status',{phase:'session_phase_updated',boundary_event:data.event,session:this.session.status()});
          if(faultStatus)
            this.publish('status',{phase:'fault',reason:data.reason,session:this.session.status()});
          this.activity.episode(this.session?.episodeId);
          if(faultStatus||data.event==='api_handoff_completed')this.refreshInteractionSessionStatus(data);
        }
        return result;},
      onFault:()=>this.setBindingRetryAvailability(false),
      onPlayerCommand:(command,delivery)=>this.acceptPlayerDirective(command,delivery),
      tacticalSaveCooldownMs:this.tacticalSaveCooldownMs,
      onPlayerStart:async()=>{
        this.modelLock={locked:true,phase:'starting'};
        this.publish('status',{phase:'game_starting'});
        await this.selectionTail;
        if(this.stopped||this.configurationUncertain)throw new Error('game_model_configuration_unconfirmed');
      },
      onLoad:async({guard=null,keep_cu=false,episode_id,restart_from_episode}={})=>{
        if(this.stopped)throw new Error('game_preparation_stopped');
        const token=this.session.operationToken();
        const current=()=>!this.stopped&&!this.session.stopped&&this.session.current(token,['binding'])&&(!guard||guard());
        this.modelLock={locked:true,phase:'preparing'};
        await this.selectionTail;
        if(!current())throw new Error('game_preparation_superseded');
        if(this.configurationUncertain)throw new Error('model configuration is unconfirmed; create a fresh session');
        if(keep_cu){await this.operator.suspendNativeControl?.();
          if(!current())throw new Error('game_preparation_superseded');}
        const inheritKnowledgeFrom=[];
        for(const candidate of [this.pendingLoadBundle?.snapshots_dir,...this.carryForwardProfileDirs]){
          if(typeof candidate!=='string'||!candidate.trim()||!existsSync(candidate))continue;
          const absolute=resolve(candidate);
          if(!inheritKnowledgeFrom.includes(absolute))inheritKnowledgeFrom.push(absolute);
        }
        const loadBundle=this.pendingLoadBundle;
        if(loadBundle&&!this.session.briefing){
          const restored=loadBundle.objectives_text||loadBundle.briefing_text;
          if(typeof restored==='string'&&restored.trim()){
            this.session.briefing=restored;
            this.episodeBriefing={briefing_text:loadBundle.briefing_text??'',objectives_text:loadBundle.objectives_text??'',
              in_game_objectives:Array.isArray(loadBundle.in_game_objectives)?loadBundle.in_game_objectives:[]};
          }
        }
        // A newly observed scene may arrive after the existing pipe attached.
        // Reuse that attachment and verify it through health; never reinject.
        if(restart_from_episode&&(this.retiredGameEpisode?.episodeId!==restart_from_episode||
          !this.pendingNextGame||this.operator.transport||this.operator.transportReady))
          throw new Error('restart_mission_worker_retirement_unconfirmed');
        if(this.operator.transport)return;
        if(!this.preparedGame||this.preparedGame.automatic===true){
          const sharedKnowledgePath=this.knowledgeMode==='official_standard'?
            this.sharedKnowledgePath??join(gameStateRoot(this.root),'knowledge','official-standard.sqlite3'):null;
          if(!this.nativeGamePreparation){
            const predecessor=this.pendingNextGame??(this.gamePredecessor?await this.currentGamePredecessor():null);
            if(!current())throw new Error('game_preparation_superseded');
            this.nativeGamePreparation??=this.createGamePreparation({root:this.root,runtimeRoot:this.runtimeRoot,
              python:this.preparedGame?.python,...(predecessor??{}),inheritKnowledgeFrom,
              ...(this.knowledgeMode==='isolated_scope'?{knowledgeMode:'isolated_scope'}:
                {knowledgeMode:'official_standard'}),
              ...(sharedKnowledgePath?{sharedKnowledgePath}:{}),
              ...(this.sharedExperienceDir?{sharedExperienceDir:this.sharedExperienceDir}:{}),
              attached:()=>!!(this.operator?.transport||this.operator?.transportReady)});
            // A preparation can change the resident inventory before a worker
            // attaches. Only a new proven withdrawal can replace this receipt.
            this.gamePredecessor=null;
          }
          let prepared;
          try{prepared=await this.nativeGamePreparation.start();}
          catch(error){this.publish('diagnostic',{error:safeErrorMetadata(error)});throw error;}
          if(this.nativeGamePreparation.canceled||!current()){
            await this.nativeGamePreparation.stop();throw new Error('game_preparation_stopped');}
          this.preparedGame={config:prepared.config,episode:prepared.episode,python:prepared.python};
        }
        if(!current())throw new Error('game_preparation_stopped');
        await this.attachPreparedGame(this.preparedGame);
        if(restart_from_episode){
          const connected=this.currentGameEvidence;
          if(connected?.episodeId!==episode_id||connected.transport!==this.operator.transport||
            connected.preparation!==this.nativeGamePreparation||connected.preparation.runRoot===this.pendingNextGame?.nextFrom)
            throw new Error('restart_mission_new_worker_unconfirmed');
        }
        if(current())this.pendingNextGame=null;
      },
      game:{
        defeatRecoveryOptions:args=>this.defeatRecoveryOptions(args),
        operatorCompactionActive:()=>this.operator?.blocksTacticalCheckpoint?.()===true,
        reserveTacticalCheckpoint:action=>{
          if(action==='load')this.pendingLoadBundle=null;
          else if(this.operator?.blocksTacticalCheckpoint?.())return false;
          return true;
        },
        tacticalCompactionDeferred:()=>this.operator?.tacticalCompactionDeferred?.()===true,
        health:async({guard=null,keep_cu=false}={})=>{
          const token=this.session.operationToken(),run=this.runRef,generation=this.session.generation;
          const current=()=>!this.stopped&&!this.session.stopped&&this.session.current(token)&&(!guard||guard());
          const bound={run_ref:run,generation,guard:current},key=run+':'+generation;
          const bindingChanged=this.sessionBinding!==key;
          let held=null;
          if(bindingChanged){held=await guardedControl('hold',bound);
            if(!current())throw new Error('session_health_superseded');
            this.sessionBinding=key;}
          if(!keep_cu&&(bindingChanged||this.operator.nativeControlSuspended===true)){await this.operator.resumeNativeControl?.();
            if(!current())throw new Error('session_health_superseded');}
          let health=await guardedControl('health',bound);
          let lastBarrier=deliveryBarrierOf(health),lastHasBarrier=Number.isSafeInteger(health.delivery_barrier),attempt=0;
          while(health.information_pending===true&&attempt<MAX_PENDING_DELIVERY_RETRIES){
            attempt++;
            if(!current())throw new Error('session_health_superseded');
            health=await guardedControl('health',bound);
            const nextBarrier=deliveryBarrierOf(health),nextHasBarrier=Number.isSafeInteger(health.delivery_barrier);
            // D-027 legacy workers may omit delivery_barrier entirely. A missing
            // barrier is not proof of non-advancement, so use the bounded retry
            // budget to drain the queued delivery instead of breaking on -1<=-1.
            if(attempt>0&&lastHasBarrier&&nextHasBarrier&&nextBarrier<=lastBarrier)break;
            lastBarrier=nextBarrier;lastHasBarrier=nextHasBarrier;
          }
          if(health.handoff_pause_owned===undefined&&held?.handoff_pause_owned!==undefined)
            health={...health,paused:held.paused,menu_open:held.menu_open,
              handoff_pause_owned:held.handoff_pause_owned};
          return {...health,role_protection_blocked:health.role_protection_blocked===true||!!this.roleIncident};
        },
        observePlayerControl:args=>guardedControl('player_control_observe',args),
        inspectHandoff:args=>guardedControl('health',args),
        hold:args=>guardedControl('hold',args),freeze:async args=>{
          const token=this.session.operationToken();
          await this.operator?.suspendNativeControl?.();
          if(this.stopped||this.session.stopped||!this.session.current(token))throw new Error('session_control_superseded');
          return guardedControl('freeze',args);
        },briefing:args=>guardedControl('briefing',args),
        resume:async({guard=null}={})=>{
          if(this.stopped||this.session.stopped||guard&&!guard())throw new Error('session_control_superseded');
          const result=await this.operator.resumeNativeControl?.();
          if(this.stopped||this.session.stopped||guard&&!guard())throw new Error('session_control_superseded');
          return result;
        },
        release:async ({guard=null,allowRejectedReasons:_callerAllowRejectedReasons=null,...args}={})=>{
          const token=this.session.operationToken();
          const run=args.run_ref??this.runRef,generation=args.generation??this.session.generation;
          const current=()=>!this.stopped&&!this.session.stopped&&this.session.current(token)&&(!guard||guard());
          const controlArgs={...args,run_ref:run,generation,guard:current};
          const options={allowRejectedReasons:['startup_information_delivery_pending']};
          let result=await guardedControl('release',controlArgs,options);
          let lastBarrier=deliveryBarrierOf(result),attempt=0;
          while(pendingStartupDelivery(result)&&attempt<MAX_PENDING_DELIVERY_RETRIES){
            attempt++;
            if(!current())throw new Error('session_control_superseded');
            if(!Number.isSafeInteger(result.delivery_barrier)){
              // Legacy workers rejected before naming the barrier they still owe.
              // One probe health call awaits the current barrier; it is not a loop.
              const probe=await guardedControl('health',{run_ref:run,generation,guard:current});
              if(probe.startup_complete!==true)break;
              const probeBarrier=deliveryBarrierOf(probe);
              if(attempt>0&&probe.information_pending===true&&Number.isSafeInteger(probe.delivery_barrier)&&
                Number.isSafeInteger(lastBarrier)&&probeBarrier<=lastBarrier)break;
              lastBarrier=probeBarrier;
            }
            if(!current())throw new Error('session_control_superseded');
            result=await guardedControl('release',controlArgs,options);
            if(Number.isSafeInteger(result.delivery_barrier)){
              const nextBarrier=result.delivery_barrier;
              if(attempt>0&&nextBarrier<=lastBarrier)break;
              lastBarrier=nextBarrier;
            }
          }
          if(['rejected','unavailable','failed'].includes(result.status))
            throw new Error(result.reason??'session_control_failed');
          if(result.gameplay_allowed===true)this.startPhaseObservation();
          return result;
        },
        protect:args=>this.protectRoleFailure(args.reason),
        recover:async({guard=null}={})=>{
          if(!this.roleIncident)throw new Error('no_bound_role_incident');
          const token=this.session.operationToken(),incident=this.roleIncident;
          const current=()=>!this.stopped&&!this.session.stopped&&this.session.current(token)&&this.roleIncident===incident&&(!guard||guard());
          if(!current())throw new Error('session_recovery_superseded');
          const result=await this.operator.transport.roleProtectionControl({...incident,phase:'ready',ready:true});
          if(!current())throw new Error('session_recovery_superseded');
          if(result.native_resume_confirmed===true){this.roleIncident=null;this.mode='normal';}return result;
        },
        endEpisode:args=>this.endGameEpisode(args),
      }});
  }
  async protectRoleFailure(reason){
    this.mode='protected';this.plans.clear();
    const transport=this.operator?.transport;
    if(!transport||!text(this.runRef))return {pause_confirmed:false,reason:'api_protection_unavailable',gameplay_allowed:false};
    this.roleIncident??={thread_id:this.roles.operator.threadId,run_ref:this.runRef,
      generation:randomUUID(),incident_id:randomUUID(),reason};
    try{return await transport.roleProtectionControl({...this.roleIncident,phase:'start'});}
    catch{return {pause_confirmed:false,reason:'api_protection_unavailable',gameplay_allowed:false};}
  }
  async observeSessionPhase(){
      if(this.stopped||!['playing','outcome_pause_wait'].includes(this.session?.phase)||this.phasePollRunning)return;
      this.phasePollRunning=true;
      const token=this.session.operationToken?.();
      const current=()=>!this.stopped&&(typeof this.session.current==='function'?
        this.session.current(token,['playing','outcome_pause_wait']):
        ['playing','outcome_pause_wait'].includes(this.session?.phase));
      try{
        if(this.session.phase==='outcome_pause_wait'){await this.session.resumeOutcome();return;}
        const result=await this.operator.transport.sessionControl({phase:'observe',run_ref:this.runRef,generation:this.session.generation});
        if(!current())return;
        if(result.status==='pending'&&result.observation_fresh===false)return;
        if(['failed','unavailable','rejected'].includes(result.status)){await this.session.fault(result.reason??'phase_observation_failed');return;}
        const phase=result.visible_phase;
        if(phase?.available===true&&phase.fresh===true&&phase.phase==='defeat_visible')
          await this.session.probeOutcome(result,{nativeDefeat:true});
        else if(phase?.available===true)await this.session.nativePhase({...phase,run_ref:result.run_ref,session:result.session,
          capture_generation:result.capture_generation});
        else {
          if(!this.phaseLimitationReported){this.phaseLimitationReported=true;
            this.publish('diagnostic',{type:'visible_phase_unavailable',reason:phase?.reason??'native_observer_unavailable'});
            await this.record('session_limitation',{reason:phase?.reason??'native_observer_unavailable',victory_verified:false});}
          if(current())await this.session.probeOutcome(result);
        }
      }catch(error){if(current())await this.session.fault('phase_observation_transport_failed');}
      finally{this.phasePollRunning=false;}
  }
  startPhaseObservation(){
    if(this.phaseTimer||!this.session)return;
    this.phaseTimer=setInterval(()=>{this.observeSessionPhase().catch(error=>this.fatal(error));},1000);this.phaseTimer.unref?.();
  }
  async endGameEpisode({guard=null,reason=null,execution_id=null,preserveMissionCheckpoints=false,...args}={}){
    const preparation=this.nativeGamePreparation,transport=this.operator?.transport,binding=this.currentGameEvidence;
    const token=this.session.operationToken(),episodeId=this.session.episodeId;
    const current=()=>!this.stopped&&!this.session.stopped&&this.session.current(token)&&(!guard||guard());
    if(!current())throw new Error('episode_retirement_superseded');
    this.roles.tactics?.tacticsWait?.reset('episode_retired');
    this.watch.cancel('episode_retired');
    this.activity.reset();
    const keepMissionContext=reason==='load_save'||reason==='restart_mission';
    if(reason!=='load_save')this.retiredEpisodeNotes=null;
    const retired=this.retiredGameEpisode;
    if(retired?.episodeId===episodeId&&this.pendingNextGame&&!transport&&!preparation)return retired.result;
    if(!transport||!preparation?.runRoot||binding?.transport!==transport||binding.preparation!==preparation)
      throw new Error('episode_original_worker_evidence_unavailable');
    const runRef=text(this.runRef)?this.runRef:(text(args.run_ref)?args.run_ref:binding.runRef);
    let notes=null;
    if(reason==='load_save'&&isAbsolute(preparation.runRoot)&&text(runRef)){
      notes={session:this.session,sourceEpisode:episodeId,transport,runRef,retiring:true,
        runRoot:preparation.runRoot,knowledgeMode:this.knowledgeMode,
        sharedExperienceDir:this.sharedExperienceDir??join(gameStateRoot(this.root),'knowledge','experience'),
        tail:Promise.resolve()};
      this.retiredEpisodeNotes=notes;
    }
    // Native withdrawal, actual worker exit, and original evidence are separate
    // obligations. No new native preparation or menu navigation precedes them.
    let ended;
    try{
      ended=await transport.sessionControl({phase:'end',run_ref:this.runRef,generation:this.session.generation,...args});
      if(['rejected','unavailable','failed'].includes(ended.status))throw new Error(ended.reason??'episode_end_failed');
    }catch(error){
      if(notes)notes.retiring=false;
      throw error;
    }
    if(Number.isSafeInteger(ended.delivery_barrier))await transport.deliveredThrough(ended.delivery_barrier);
    // Once end was sent, withdrawal is irreversible. A new command cancels
    // navigation, not the obligation to retire and remember this actual worker.
    const owned=()=>!this.stopped&&!this.session.stopped&&this.session.episodeId===episodeId&&
      this.nativeGamePreparation===preparation&&this.currentGameEvidence===binding;
    if(!owned())throw new Error('episode_retirement_superseded');
    // This is an intentional retirement, so the raw worker-close hook must not
    // compete with the explicit normal episode capture below.
    this.episodeAutoSaveRetiring=true;
    try{await this.operator.retireGameHost({transport});}
    finally{this.episodeAutoSaveRetiring=false;}
    // The worker is already retired, so publish its completed-run receipt
    // before waiting for slower writers. Terminal experience can fall back to
    // the offline global notebook during this window.
    this.noteRunCompleted(text(this.runRef)?this.runRef:(text(args.run_ref)?args.run_ref:binding?.runRef));
    const completion=await binding.evidence.completion;
    if(!owned())throw new Error('episode_retirement_superseded');
    // The retired episode is abandoned before any later rotation/log failure:
    // a staged load bundle from it must never leak into the next episode.
    if(reason!=='load_save')this.pendingLoadBundle=null;
    // Capture before the briefing/chat/worker state is cleared. endGameEpisode
    // proves this was a real episode even if attachment was not observed.
    this.markEpisodeAutoSaveActive({episodeId,runRoot:preparation.runRoot});
    this.captureLastEndedContext({reason:'episode_ended',outcome:'normal',workerClosed:true,
      runRootOverride:preparation.runRoot});
    this.episodeAutoSaveActive=false;
    if(keepMissionContext){
      // Same-mission replacement carries the retired profile into the new worker.
      const profileDir=join(preparation.runRoot,'profile');
      if(!this.carryForwardProfileDirs.includes(profileDir))this.carryForwardProfileDirs.push(profileDir);
      this.pendingInGameReload=reason==='load_save';
    }
    this.pendingNextGame={nextFrom:preparation.runRoot,nextCleanup:completion.nextCleanup};
    if(reason==='restart_mission')this.requireMissionTicketScope=true;
    this.gamePredecessor=this.pendingNextGame;
    this.nativeCleanupExit=completion.proof.worker_exit;
    this.currentGameEvidence=null;this.nativeGamePreparation=null;
    this.preparedGame={automatic:true,python:this.preparedGame?.python};
    this.runRef=null;this.sessionBinding=null;this.roleIncident=null;this.phaseLimitationReported=false;
    this.openingDialogueDelivery=null;
    this._pendingObjectiveHeader=null;
    this.plans.clear();this.observed.clear();this.knownFullyKnown.clear();this.learningPageRun=null;
    const tactics=this.roles.tactics;
    const retainRecovery=keepMissionContext&&['compacting','recovering'].includes(tactics?.phase);
    this.retainedTacticsRecovery=retainRecovery?{state:tactics}:null;
    this.mode=retainRecovery?'autonomous':'normal';
    // A replacement worker has fresh runtime state even when its public run_ref is reused.
    this.routeEpoch++;
    this.clearRouteTimers('episode_retired');
    for(const [id,request] of this.tacticalCheckpointRequests??[]){
      if(reason!=='load_save'||!request.loadStarted)this.tacticalCheckpointRequests.delete(id);
    }
    if(!preserveMissionCheckpoints)this.currentMissionSaves.clear();
    this.durableCatalog=null;this.durableCatalogByToken=new Map();this.learningSeenTokens=new Set();
    this.learningLegacyRows=new Map();this.learningTypeNames=new Map();
    // action_seq is a per-episode watermark. This retired worker's actions are
    // no longer lawful evidence, and no test or consumer expects cross-episode
    // monotonicity, so a new episode starts at 0 with no stale last_action.
    this.actionSeq=0;this.lastAction=null;
    this.apiErrorNotices=null;this.operatorCompactionPause=null;
    this.tacticsDigest.reset(null);
    if(tactics){tactics.acceptedAttackRun=null;tactics.acceptedAttackSequence=0;}
    for(const role of ['interaction','tactics']){
      if(this.roles[role]){this.roles[role].information=new PlayerInformationState();this.roles[role].recovery=null;}
    }
    if(!keepMissionContext){
      this.requireMissionTicketScope=false;
      this.recentPlayerChat=[];this.recentRoleComms=[];
      this.episodeBriefing={briefing_text:'',objectives_text:'',in_game_objectives:[]};
      this.pendingLoadBundle=null;this.carryForwardProfileDirs=[];this.pendingInGameReload=false;
    }
    if(!keepMissionContext){
      const hasLiveGameplayThreads=this.rpc&&this.operator&&
        this.roles?.tactics?.threadId&&typeof this.roles.tactics.retire==='function'&&
        this.roles?.operator?.threadId;
      if(hasLiveGameplayThreads)await this.rotateGameplayThreads();
      if(typeof this.store?.rotateCommunication==='function'){
        const rotated=await this.store.rotateCommunication();
        if(!text(rotated?.communication_id)||!text(rotated?.previous_communication_id))
          throw new Error('communication_log_rotation_unconfirmed');
        // Paths and cursor keys remain host-private. Only the stable log
        // identities and the episode that just retired cross the status event.
        this.publish('status',{phase:'communication_log_rotated',
          communication_id:rotated.communication_id,
          previous_communication_id:rotated.previous_communication_id,
          episode_id:this.session?.episodeId??null});
      }
    }
    const result={native_cleanup_verified:true,worker_exit_verified:true,next_episode_prepared:true};
    this.retiredGameEpisode={episodeId,result};
    // Native retirement, worker exit and thread/log rotation are already proven.
    // A best-effort audit write must never turn that success into cleanup_blocked.
    try{
      await this.record('episode_worker_retired',{run_ref:args.run_ref??binding.runRef,reason,
        worker_exit_proof:completion.workerExitProofPath,next_cleanup:completion.nextCleanup});
    }catch(error){
      try{this.publish('diagnostic',{type:'episode_worker_retired_log_failed',
        error:safeErrorMetadata(error)});}catch{}
    }
    return result;
  }
  // Browsing the save list can move preSaveScan. A CU save must always compare
  // against the snapshot taken before that execution's first menu input.
  saveSnapshot({beforeSave=false}={}){
    const unreadable=[];
    const files=scanSaveFiles(this.saveDir,{onError:(profile,error,name)=>{
      // A player's first save can create the root. A missing root after a
      // click, a disappearing profile or a failed stat is not evidence to retry.
      if(beforeSave&&!profile&&name===undefined&&error?.code==='ENOENT')return;
      unreadable.push({profile:profile.toLowerCase(),name:name?.toLowerCase()});
    }});
    return {files,unreadable};
  }
  capturePlayerSaveBaseline(source){
    this.saveBaseline=null;
    const snapshot=this.saveSnapshot({beforeSave:true}),session=this.session,runRef=this.runRef,transport=this.operator?.transport;
    this.preSaveScan=snapshot.files;
    const execution=session?.currentExecution();
    if(source!=='player_control'||!execution||!session.executionOwnsCu()||
      session.playerControl.observation_only===true||!text(runRef)||session.runRef!==runRef||!transport)return;
    this.saveBaseline={session,execution,episodeId:session.episodeId,runRef,transport,profile:this.activeSaveProfile,...snapshot};
  }
  currentSaveBaseline(){
    const b=this.saveBaseline,s=this.session;
    return b&&s===b.session&&!this.stopped&&!s.stopped&&s.phase==='player_control'&&s.episodeId===b.episodeId&&
      s.runRef===b.runRef&&this.runRef===b.runRef&&s.currentExecution()===b.execution&&
      (!b.execution.tactical_action||s.tacticalCheckpoint?.execution_id===b.execution.id)&&
      this.operator?.transport===b.transport&&s.executionOwnsCu()&&s.playerControl.ready===true?b:null;
  }
  inspectSave(b,name,profile,options){
    const after=this.saveSnapshot(options),key=profile.toLowerCase();
    const affectsTarget=issue=>(!key||!issue.profile||issue.profile===key)&&
      (issue.name===undefined||issue.name===name.toLowerCase());
    if(b.unreadable.some(affectsTarget)||after.unreadable.some(affectsTarget))
      return {error:'save_scan_failed'};
    const matches=row=>row.save_name.toLowerCase()===name.toLowerCase()&&
      (!key||row.profile_name.toLowerCase()===key);
    const old=b.files.filter(matches),now=after.files.filter(matches);
    if(old.length>1||now.length>1)return {error:'ambiguous_save_profile'};
    if(old.length&&old[0].save_key!==now[0]?.save_key)return {error:'save_target_changed'};
    const file=now[0];
    if(file&&!file.sng_size)return {error:'save_file_incomplete'};
    return {files:after.files,file,written:!!file&&!!detectNewOrUpdatedSave(b.files,[file])};
  }
  // This callback is private to the current CU grant. It receives receipts
  // from the proxy, never a model assertion that the click or pause worked.
  async checkSavePauseClick(event){
    const b=this.currentSaveBaseline(),s=b?.session,menu=s?.playerMenu,request=b?.execution.save_and_pause;
    const current=()=>!!request&&!!menu&&this.currentSaveBaseline()===b&&s.playerMenu===menu&&s.playerMenuOwnsCu()&&
      !menu.returning&&!menu.suspended&&b.execution.id===event.execution_id&&event.episodeId===b.episodeId&&
      event.generation===s.cuGeneration&&!this.roleIncident;
    if(!current())return rejected('stale_save_pause_grant');
    const name=this.tacticalCheckpointSaveName(request.save_name),sameName=value=>
      this.tacticalCheckpointSaveName(value).toLowerCase()===name.toLowerCase();
    const observe=async()=>{
      const state=await s.observeFrozenMenu(menu,current),native=state.menu_state,visible=state.visible_phase;
      // The optional modal observer can be unavailable on 1.05. The current
      // worker's active, identity-bound menu/control reading is mandatory.
      if(!current()||state.handoff_pause_owned!==false||native?.active!==true||native.control!==state.control||
        native.paused!==state.paused||native.menu_open!==state.menu_open||
        visible?.available===true&&(!visible.fresh||!['playing','paused'].includes(visible.phase)))
        throw new Error('save_pause_scene_unconfirmed');
      // The API recognizes only the Game Menu root. Save and overwrite
      // dialogs may still be paused after that root was replaced.
      if(state.control==='paused'&&state.paused===true)
        return state.menu_open===true?'menu':state.menu_open===false?'dialog':null;
      if(state.control==='player'&&state.paused===false&&state.menu_open===false)return 'playing';
      throw new Error('save_pause_scene_unconfirmed');
    };
    if(event.stage==='prepare'){
      const mark=event.mark,prior=b.pause;
      const profile=(request.profile_name??b.profile??'').trim()||prior?.profile||mark?.profile_name?.trim()||'';
      if(!mark||mark.execution_id!==event.execution_id||!sameName(mark.save_name)||
        !['save_game','overwrite_confirmation'].includes(mark.scene)||
        (mark.scene==='save_game'||mark.dialog_save_name!==undefined)&&!sameName(mark.dialog_save_name)||
        [mark.profile_name,b.profile,prior?.profile].some(value=>value&&value.trim().toLowerCase()!==profile.toLowerCase()))
        return rejected('save_pause_target_mismatch');
      if(prior?prior.next!==mark.scene||prior.observation!==mark.observation_id:mark.scene!=='save_game')
        return rejected('save_pause_click_not_authorized');
      const cu=await s.cu.status(),image=cu.lastImageReceipt;
      if(!current()||cu.savePauseId!==b.execution.id||cu.state!=='ready'||!cu.admission||
          cu.generation!==s.cuGeneration||cu.episodeId!==b.episodeId||!image?.has_image||
          image.generation!==cu.generation||image.id!==mark.observation_id||image.id===b.execution.previousImageId)
        return rejected('fresh_cu_image_required');
      if(!['menu','dialog'].includes(await observe())||!current()||b.pause!==prior||s.game.operatorCompactionActive())
        return rejected('save_pause_menu_unconfirmed');
      const before=this.inspectSave(b,name,profile,{beforeSave:true});
      if(before.error||before.written||mark.scene==='overwrite_confirmation'&&!before.file)
        return rejected(before.error??'save_pause_target_changed');
      b.pause={clickId:event.clickId,profile,stage:'clicked',scene:mark.scene};
      return {status:'authorized',target:{pid:menu.session.pid,process_creation:menu.session.process_creation}};
    }
    const attempt=b.pause;
    if(!attempt||attempt.clickId!==event.clickId||attempt.receipt||
        (event.stage!=='unknown'&&event.stage!==attempt.stage))return rejected('stale_save_pause_click');
    attempt.stage='checking';
    const finish=(reason,paused=false)=>{
      if(!current()||b.pause!==attempt)return rejected('stale_save_pause_grant');
      const saved=!!attempt.file,receipt=attempt.receipt={status:saved&&paused?'paused':'unconfirmed',
        save_name:name,save_confirmed:saved,pause_confirmed:paused,automatic_retry:false,...(reason?{reason}:{})};
      const message=saved&&paused?'已确认保存「'+name+'」并暂停游戏。等待你的继续指令。':
        (saved?'已确认存档「'+name+'」写入。':'尚未确认存档「'+name+'」写入。')+
        (paused?'游戏已暂停。':'游戏暂停未确认。')+'未自动重复输入。';
      this.publishPlayerNotice('session_supervisor',message,undefined,
        {save_name:name,save_confirmed:saved,pause_confirmed:paused});
      this.record('player_save_pause',{...receipt,execution_id:b.execution.id,cu_generation:event.generation,
        episode_id:b.episodeId,run_ref:b.runRef,click_id:event.clickId}).catch(()=>{});
      return receipt;
    };
    if(event.stage==='unknown')return finish('save_pause_input_unknown');
    if(event.stage==='clicked'&&!event.confirmed)return finish('save_click_unconfirmed');
    try{
      if(event.stage==='verify'){
        const paused=await observe()==='menu';
        return finish(event.confirmed&&event.captured&&paused?null:'menu_key_unconfirmed',paused);
      }
      let change=this.inspectSave(b,name,attempt.profile);
      if(change.written)attempt.file=change.file;
      let scene=await observe();
      // The save closes its dialog asynchronously. Re-read only the facts
      // still in transition, never replay the click or toggle an open menu.
      for(let i=0;i<6&&current()&&!change.error&&(!change.written||scene!=='playing');i++){
        await new Promise(resolve=>setTimeout(resolve,40));
        if(!current())return rejected('stale_save_pause_grant');
        if(!change.written){
          change=this.inspectSave(b,name,attempt.profile);
          if(change.written)attempt.file=change.file;
        }
        scene=await observe();
      }
      if(!current())return rejected('stale_save_pause_grant');
      if(change.error)return finish(change.error,scene==='menu');
      if(!change.written&&['menu','dialog'].includes(scene)&&event.captured){
        attempt.stage='check_save';
        return {status:'check_save',save_confirmed:false,pause_confirmed:scene==='menu',automatic_retry:false};
      }
      if(!change.written)return finish('save_file_not_updated');
      if(scene==='menu')return finish(null,true);
      if(scene!=='playing'||!event.captured)return finish('save_pause_scene_unconfirmed');
      // Revalidate after file IO, immediately before permitting the key.
      scene=await observe();
      if(scene==='menu')return finish(null,true);
      if(scene!=='playing'||!current())return finish('save_pause_superseded');
      attempt.stage='verify';
      return {status:'open_menu'};
    }catch{return finish('save_pause_scene_unconfirmed');}
  }
  async checkSave(args,tactical){
    const b=this.currentSaveBaseline(),name=this.tacticalCheckpointSaveName(args.save_name);
    if(!['save_game','overwrite_confirmation','other'].includes(args.scene)||
      (args.profile_name!==undefined&&!text(args.profile_name)))return rejected('invalid_save_check');
    if(!b||b.execution.id!==args.execution_id||!name||!!b.execution.tactical_action!==tactical||
      (tactical&&(b.execution.tactical_action!=='save'||
        b.execution.tactical_save_name.toLowerCase()!==name.toLowerCase())))
      return rejected('stale_or_unbound_save');
    const profile=text(args.profile_name)?args.profile_name.trim():b.pause?.profile||b.profile||this.activeSaveProfile||'';
    if(b.profile&&b.profile.toLowerCase()!==profile.toLowerCase())return rejected('save_profile_mismatch');
    const generation=b.session.cuGeneration;
    const cu=await b.session.cu.status(),image=cu.lastImageReceipt;
    if(this.currentSaveBaseline()!==b||!cu.admission||cu.state!=='ready'||cu.episodeId!==b.episodeId||
      cu.generation!==generation||generation!==b.session.cuGeneration||!image?.has_image||image.generation!==cu.generation||
      !text(args.observation_id)||image.id!==args.observation_id||image.id===b.execution.previousImageId)
      return rejected('fresh_cu_image_required');
    const change=this.inspectSave(b,name,profile);
    if(change.error)return rejected(change.error);
    const result={status:'observed',save_name:name,file_updated:change.written,automatic_retry:false};
    if(change.written)return {...result,next:'saved'};
    const pause=b.pause;
    if(b.execution.save_and_pause&&(!pause||pause.stage!=='check_save'||pause.next||
        pause.scene!=='save_game'||image.confirmed_click_id!==pause.clickId||
        name.toLowerCase()!==this.tacticalCheckpointSaveName(b.execution.save_and_pause.save_name).toLowerCase()||
        pause.profile.toLowerCase()!==profile.toLowerCase()))return {...result,next:'stop_retry'};
    if(args.scene==='overwrite_confirmation'){
      if(pause)Object.assign(pause,{next:args.scene,observation:args.observation_id});
      return {...result,next:'verify_overwrite'};
    }
    // Interaction reads the actual dialog. A click receipt alone cannot confirm a save.
    if(args.scene!=='save_game'||!text(image.confirmed_click_id)||
      this.tacticalCheckpointSaveName(args.dialog_save_name).toLowerCase()!==name.toLowerCase()||b.retryIssued)
      return {...result,next:'stop_retry'};
    b.retryIssued=true;
    if(pause)Object.assign(pause,{next:args.scene,observation:args.observation_id});
    return {...result,next:'retry_save',instruction:'Click Save once more on this same confirmed dialog, then verify the new screen and file. Do not double-click or cancel first.'};
  }
  tacticalCheckpointRequest(requestMessageId){
    const request=this.tacticalCheckpointRequests?.get(requestMessageId);
    return request&&request.consumed!==true&&request.checkpoint?.action!=='load'?request:null;
  }
  tacticalCheckpointSaveName(value){
    return typeof value==='string'?value.trim().replace(/\.sng$/i,''):'';
  }
  rememberMissionSave(file){
    this.currentMissionSaves.set(file.save_key,{size:file.sng_size,mtime:file.sng_mtime_ns});
  }
  defeatSaveFiles(){
    const profile=String(this.activeSaveProfile??'').toLowerCase();
    try{return scanSaveFiles(this.saveDir).filter(file=>!profile||file.profile_name.toLowerCase()===profile);}
    catch{return [];}
  }
  findDefeatSave(files,name,profile){
    const saveName=this.tacticalCheckpointSaveName(name).toLowerCase();
    const requestedProfile=String(profile??'').toLowerCase();
    const matches=files.filter(file=>file.save_name.toLowerCase()===saveName&&
      (!requestedProfile||file.profile_name.toLowerCase()===requestedProfile));
    return {file:matches.length===1?matches[0]:null,ambiguous:matches.length>1};
  }
  defeatRecoveryOptions({episode_id,run_ref,previous_load}={}){
    const files=this.defeatSaveFiles();
    const previous=[...this.tacticalCheckpointRequests.values()].reverse().find(request=>
      !request.consumed&&request.episode_id===episode_id&&request.run_ref===run_ref&&
      request.goal_version===this.goalVersion&&request.checkpoint?.action==='load');
    const target=previous_load??previous?.checkpoint;
    const {file}=target?this.findDefeatSave(files,target.save_name,target.profile_name):{};
    const publicSave=({save_name,profile_name})=>({save_name,profile_name});
    const missionSaves=files.filter(row=>{
      const saved=this.currentMissionSaves.get(row.save_key);
      return saved&&saved.size===row.sng_size&&saved.mtime===row.sng_mtime_ns;
    });
    return {save_files:missionSaves.slice(0,64).map(publicSave),save_count:missionSaves.length,
      ...(file?{prior_save:publicSave(file)}:{})};
  }
  async defeatRecoveryDecision(role,args){
    if(role!=='tactics')return rejected('tactics_defeat_recovery_only');
    if(!this.session)return rejected('session_supervisor_unavailable');
    if(!args||typeof args!=='object'||Array.isArray(args)||
      Object.keys(args).some(key=>!['recovery_id','decision','save_name','profile_name'].includes(key))||
      !text(args.recovery_id)||!['restart','load'].includes(args.decision))return rejected('invalid_defeat_recovery_decision');
    if(!this.session.currentDefeatRecovery(args.recovery_id))return rejected('stale_defeat_recovery');
    if(args.decision==='restart')return this.session.decideDefeatRecovery(args);
    if(!text(args.save_name)||(args.profile_name!==undefined&&!text(args.profile_name)))
      return rejected('invalid_defeat_recovery_decision');
    const {file,ambiguous}=this.findDefeatSave(this.defeatSaveFiles(),args.save_name,args.profile_name);
    if(!file)return rejected(ambiguous?'defeat_save_profile_required':'save_file_not_found');
    return this.session.decideDefeatRecovery({recovery_id:args.recovery_id,decision:'load',
      save_name:file.save_name,profile_name:file.profile_name});
  }
  async tacticalCheckpoint(role,args){
    if(role!=='interaction')return rejected('interaction_tactical_checkpoint_only');
    if(args?.action==='check_save')return this.checkSave(args,true);
    if(!args||typeof args!=='object'||Array.isArray(args)||
      !['save','complete_save','cancel_save','load'].includes(args.action))
      return rejected('invalid_tactical_checkpoint_action');
    if(Object.keys(args).some(key=>!['action','request_message_id','save_name','execution_id','profile_name'].includes(key)))
      return rejected('invalid_tactical_checkpoint_arguments');
    for(const key of ['request_message_id','save_name','execution_id','profile_name'])
      if(args[key]!==undefined&&!text(args[key]))return rejected('invalid_tactical_checkpoint_arguments');
    if(['save','load'].includes(args.action)&&!text(args.request_message_id))
      return rejected('invalid_tactical_checkpoint_arguments');
    if(['save','complete_save','load'].includes(args.action)&&!text(args.save_name))
      return rejected('invalid_tactical_checkpoint_arguments');
    if(['complete_save','cancel_save'].includes(args.action)&&!text(args.execution_id))
      return rejected('invalid_tactical_checkpoint_arguments');
    const explicitProfile=text(args.profile_name)?args.profile_name.trim():'';
    const boundProfile=args.action==='complete_save'?this.currentSaveBaseline()?.profile:null;
    const profile=explicitProfile||boundProfile||this.activeSaveProfile||'';
    try{
      if(args.action==='save')return await this.tacticalCheckpointSave(args,profile);
      if(args.action==='complete_save')return await this.tacticalCheckpointCompleteSave(args,profile);
      if(args.action==='cancel_save')return await this.tacticalCheckpointCancelSave(args);
      return await this.tacticalCheckpointLoad(args,profile);
    }catch(error){
      return {status:'unavailable',reason:'tactical_checkpoint_failed',
        error:safeErrorMetadata(error),automatic_retry:false};
    }
  }
  async tacticalCheckpointSave(args,profile){
    const session=this.session;
    if(!session)return rejected('session_supervisor_unavailable');
    const request=this.tacticalCheckpointRequest(args.request_message_id);
    if(!request)return rejected('stale_or_unbound_tactical_request');
    if(session.phase!=='playing')return rejected('tactical_save_requires_playing_phase');
    if(!text(this.runRef)||request.run_ref!==this.runRef)return rejected('stale_or_unbound_tactical_request');
    const cooldown=typeof session.checkTacticalSaveCooldown==='function'?session.checkTacticalSaveCooldown():null;
    if(cooldown&&cooldown.ready!==true)
      return {...rejected(cooldown.reason??'tactical_save_cooldown_active'),remaining_ms:cooldown.remaining_ms??null};
    const saveName=this.tacticalCheckpointSaveName(args.save_name);
    if(!saveName)return rejected('invalid_tactical_save_name');
    request.consumed=true;
    const result=await session.startTacticalSave({request_message_id:args.request_message_id,
      save_name:saveName,task_text:text(request.text)?request.text:'Tactical checkpoint save: '+saveName});
    if(result?.status==='control_authorized'&&profile){
      this.activeSaveProfile=profile;
      const b=this.currentSaveBaseline();
      if(b?.execution.id===result.execution_id)b.profile=profile;
    }
    try{
      await this.record('tactical_checkpoint_save_started',{request_message_id:args.request_message_id,
        save_name:saveName,profile_name:profile??'',execution_id:result?.execution_id??null,
        status:result?.status??null,reason:result?.reason??null});
    }catch{}
    return result;
  }
  async tacticalCheckpointCompleteSave(args,profile){
    if(!this.session)return rejected('session_supervisor_unavailable');
    const saveName=this.tacticalCheckpointSaveName(args.save_name),executionId=args.execution_id;
    if(!saveName||!text(executionId))return rejected('invalid_tactical_save_completion');
    const execution=this.session.currentExecution?.(executionId);
    if(!execution||execution.tactical_action!=='save'||
      this.tacticalCheckpointSaveName(execution.tactical_save_name).toLowerCase()!==saveName.toLowerCase())
      return rejected('stale_or_unbound_tactical_save');
    const baseline=this.currentSaveBaseline();
    if(!baseline)return rejected('stale_or_unbound_tactical_save');
    if(baseline.profile&&profile.toLowerCase()!==baseline.profile.toLowerCase())return rejected('save_profile_mismatch');
    const {files:afterScan,file:matched,written,error}=this.inspectSave(baseline,saveName,profile);
    if(error)return rejected(error);
    if(!matched)return rejected('save_file_not_found');
    if(!written)return rejected('save_file_not_updated');
    const beforeScan=this.preSaveScan;
    const session=this.session,episodeId=session.episodeId;
    const result=await session.completeTacticalSave({execution_id:executionId,save_name:matched.save_name});
    if(result?.save_confirmed===true&&!this.stopped&&this.session===session&&session.episodeId===episodeId){
      if(this.preSaveScan===beforeScan)this.preSaveScan=afterScan;
      this.rememberMissionSave(matched);
    }
    try{
      await this.record('tactical_checkpoint_saved',{execution_id:executionId,save_key:matched.save_key,
        save_name:matched.save_name,profile_name:matched.profile_name??'',sng_size:matched.sng_size,
        sng_mtime_ns:matched.sng_mtime_ns,save_confirmed:result?.save_confirmed===true,
        status:result?.status??null,reason:result?.reason??null});
    }catch{}
    return result;
  }
  async tacticalCheckpointCancelSave(args){
    if(!text(args.execution_id))return rejected('invalid_tactical_save_cancellation');
    if(!this.session)return rejected('session_supervisor_unavailable');
    const result=await this.session.cancelTacticalSave({execution_id:args.execution_id});
    try{
      await this.record('tactical_checkpoint_save_cancelled',{execution_id:args.execution_id,
        status:result?.status??null,reason:result?.reason??null});
    }catch{}
    return result;
  }
  async tacticalCheckpointLoad(args,profile){
    const session=this.session;
    if(!session)return rejected('session_supervisor_unavailable');
    if(this.stopped||session.stopped)return rejected('session_stopped');
    const request=this.tacticalCheckpointRequests?.get(args.request_message_id);
    if(request?.checkpoint?.action!=='load')return rejected('stale_or_unbound_tactical_request');
    const saveName=this.tacticalCheckpointSaveName(args.save_name);
    if(!saveName)return rejected('invalid_tactical_load_name');
    const requestedProfile=request.checkpoint.profile_name?.trim();
    if(this.tacticalCheckpointSaveName(request.checkpoint.save_name).toLowerCase()!==saveName.toLowerCase()||
      (requestedProfile&&args.profile_name&&requestedProfile.toLowerCase()!==args.profile_name.trim().toLowerCase()))
      return rejected('tactical_checkpoint_request_target_mismatch');
    const currentEpisode=request.episode_id===session.episodeId;
    if(request.loadStarted){
      const activeId=session.currentExecution?.()?.id;
      if(request.loadResult?.execution_id&&request.loadResult.execution_id!==activeId&&!currentEpisode)
        return rejected('stale_or_unbound_tactical_request');
      return request.loadResult??{status:'queued',request_message_id:args.request_message_id};
    }
    if(!currentEpisode||request.run_ref!==(this.runRef??'not-connected')||
      request.goal_version!==this.goalVersion||request.consumed)
      return rejected('stale_or_unbound_tactical_request');
    request.loadStarted=true;
    const result=await this.startTacticalCheckpointLoad(session,request,saveName,requestedProfile||profile)
      .catch(error=>({status:'unavailable',reason:'tactical_checkpoint_failed',
        error:safeErrorMetadata(error),automatic_retry:false}));
    request.loadResult=result;
    return result;
  }
  async startTacticalCheckpointLoad(session,request,saveName,profile){
    let rows;
    try{rows=scanSaveFiles(this.saveDir);}
    catch{return {status:'unavailable',reason:'save_scan_failed',automatic_retry:false};}
    const {file:matched,ambiguous}=this.findDefeatSave(rows,saveName,profile);
    if(!matched)return rejected(ambiguous?'tactical_save_profile_required':'save_file_not_found');
    request.checkpoint={action:'load',save_name:matched.save_name,profile_name:matched.profile_name};
    const result=await session.startTacticalLoad({request_message_id:request.message_id,
      save_name:matched.save_name,profile_name:matched.profile_name,task_text:request.text});
    if(['control_authorized','already_active','waiting_for_human_control_release','accepted'].includes(result?.status)){
      request.consumed=true;
      this.activeSaveProfile=matched.profile_name;
    }
    try{
      await this.record('tactical_checkpoint_load_started',{request_message_id:request.message_id,
        save_key:matched.save_key,save_name:matched.save_name,profile_name:matched.profile_name??'',
        execution_id:result?.execution_id??null,status:result?.status??null,reason:result?.reason??null});
    }catch{}
    return result;
  }
  deliverRole(role,messages,options){
    const state=this.roles[role];
    if(!state?.threadId)throw new Error(role+'_role_unavailable');
    return role==='operator'?this.operator.deliver(encodeInformationInput(messages),options):state.deliver(messages,options);
  }
  queueCheckpointTacticsNotice(checkpoint,type,deliver){
    const guard=checkpoint.tacticsCurrent;
    if(!guard())return;
    // RoleInput owns ordered delivery and records acceptance after compaction.
    // Operator proceeds on its own delivery receipt.
    deliver({guard}).catch(error=>{
      if(guard())this.record('checkpoint_handoff_notice_failed',{role:'tactics',notice_type:type,
        error:safeErrorMetadata(error)}).catch(()=>{});
    });
  }
  async deliverRestoredSaveContext(checkpoint=null){
    const bundle=this.pendingLoadBundle,inGameReload=this.pendingInGameReload;
    const episodeId=this.session?.episodeId;
    if(!bundle&&!inGameReload)return;
    const deliver=async(role,options)=>{
      const payload=bundle?this.saveContextStore.formatRoleContext(bundle,role):{
        type:'restored_save_context',role,restored_from_save:false,historical_runtime_tokens_valid:false,
        stale_reference_warning:STALE_REFERENCE_WARNING,
        message:'The previous episode worker was retired for an explicit load_save. Learned knowledge, experience notes and profile snapshots were preserved; all old run references, entity tokens, selections and action sequences are invalid. Rely on fresh live observations.',
      };
      return this.deliverRole(role,[{...payload,...(episodeId?{episode_id:episodeId}:{}),in_game_reload:inGameReload,
        knowledge_and_notes_preserved:true}],options);
    };
    for(const role of checkpoint?['interaction','operator']:ROLES){
      if(checkpoint&&!checkpoint.current())throw new Error('restored_save_context_delivery_superseded');
      const receipt=await deliver(role,checkpoint?{guard:checkpoint.current}:undefined);
      if(checkpoint&&receipt?.status==='superseded')throw new Error('restored_save_context_delivery_superseded');
    }
    if(checkpoint){
      if(!checkpoint.current())throw new Error('restored_save_context_delivery_superseded');
      this.queueCheckpointTacticsNotice(checkpoint,'restored_save_context',options=>deliver('tactics',options));
    }
    if(!checkpoint||this.pendingLoadBundle===bundle)this.pendingLoadBundle=null;
    this.carryForwardProfileDirs=[];this.pendingInGameReload=false;
  }
  openingDialoguePayload(records,runRef){
    return {type:'information',run_ref:runRef,records:[{
      source:'host_opening_dialogue_visual',update:'replace',
      result:{status:'observed',source:'host_opening_dialogue_visual',
        capture_basis:'cu_handoff_screenshot_visual',
        entries:records.map(record=>({...record}))}}]};
  }
  // Relay the supervisor's verbatim CU handoff capture as ordinary public
  // information. It is deliberately not an `events` record: it must never be
  // mistaken for a native event hook or merged into mission objectives.
  async deliverPendingOpeningDialogues(checkpoint=null){
    const session=this.session;
    if(!session)return;
    if(checkpoint&&!checkpoint.current())throw new Error('opening_dialogue_delivery_superseded');
    const records=typeof session.peekPendingOpeningDialogues==='function'?
      session.peekPendingOpeningDialogues():[];
    if(!records.length)return;
    if(!text(this.runRef))throw new Error('opening_dialogue_run_ref_unavailable');
    const episodeId=session.episodeId,runRef=this.runRef;
    let pending=this.openingDialogueDelivery;
    if(!pending||pending.episodeId!==episodeId||pending.runRef!==runRef){
      pending={episodeId,runRef,records:records.map(record=>({...record})),delivered:new Set()};
      this.openingDialogueDelivery=pending;
    }else for(const record of records){
      if(!pending.records.some(item=>item.text===record.text))pending.records.push({...record});
    }
    const deliver=async(role,options)=>{
      if(pending.delivered.has(role)||options?.guard&&!options.guard())return;
      const payload=this.openingDialoguePayload(pending.records,runRef);
      const roleInput=this.roles[role] instanceof RoleInput;
      const input_id=randomUUID(),scope=feedbackScope(this),state=this.roles[role];
      if(!roleInput)await this.record('input_queued',{role,input_id,messages:clone([payload])});
      let receipt;
      try{receipt=await this.deliverRole(role,clone([payload]),options);}
      catch(error){
        if(!roleInput)await this.record('input_unresolved',{role,input_id,error:safeErrorMetadata(error)});
        throw error;
      }
      if(receipt?.status==='superseded')throw new Error('opening_dialogue_delivery_superseded');
      if(options?.guard&&!options.guard())return;
      if(!roleInput&&receipt?.status==='filtered_by_role'){
        await this.record('input_filtered',{role,input_id,reason:'role_delivery'});
      }else if(!roleInput){
        const turn_id=receipt?.turnId??receipt?.turn?.id??null;
        if(state&&state===this.roles[role])state.feedbackInput={...scope,turn_id,role_input_id:input_id};
        await this.record('input_accepted',{role,input_id,turn_id});
      }
      pending.delivered.add(role);
    };
    if(checkpoint){
      await deliver('operator',{guard:checkpoint.current});
      if(!checkpoint.current())throw new Error('opening_dialogue_delivery_superseded');
      this.queueCheckpointTacticsNotice(checkpoint,'opening_dialogue',options=>deliver('tactics',options));
    }else{
      for(const role of ['tactics','operator'])await deliver(role);
    }
    session.consumePendingOpeningDialogues();
    this.openingDialogueDelivery=null;
  }
  missionObjectiveStrings(value,out){
    if(typeof value==='string'){
      // Match the plural header as one token. Splitting on the singular stem
      // leaves a lone "S" when the game reports "NEW MISSION OBJECTIVES".
      const header=/NEW MISSION OBJECTIVES?\b[:\s]*/gi,matches=[...value.matchAll(header)];
      for(let index=0;index<matches.length;index++){
        const block=value.slice(matches[index].index+matches[index][0].length,
          index+1<matches.length?matches[index+1].index:value.length);
        const lines=block.split(/\r?\n/).map(cleanedObjectiveLine).filter(Boolean);
        if(!lines.length)continue;
        // A plural header introduces a bullet list; a singular header keeps the
        // historical one-objective-per-occurrence behavior.
        if(/\bOBJECTIVES\b/i.test(matches[index][0]))out.push(...lines);
        else out.push(lines[0]);
      }
      return;
    }
    if(Array.isArray(value)){for(const item of value)this.missionObjectiveStrings(item,out);return;}
    if(value&&typeof value==='object')for(const item of Object.values(value))this.missionObjectiveStrings(item,out);
  }
  captureEventMissionObjectives(events,out){
    let index=0;
    while(index<events.length){
      const event=events[index];
      if(event?.kind!=='text'||typeof event.text!=='string'){index++;continue;}
      const tick=Number.isSafeInteger(event.observed_tick_ms)?event.observed_tick_ms:null;
      const texts=[event.text];
      let next=index+1;
      if(tick!==null){
        // StarCraft 1.05 emits the header and the first bullet as separate rows
        // at one observed tick. Join consecutive text rows of that tick before
        // parsing so the bullet is seen as part of the header block.
        while(next<events.length&&events[next]?.kind==='text'&&
          Number.isSafeInteger(events[next].observed_tick_ms)&&
          events[next].observed_tick_ms===tick&&typeof events[next].text==='string'){
          texts.push(events[next].text);next++;
        }
      }
      const joined=texts.join('\n');
      if(OBJECTIVE_HEADER.test(joined)){
        const plural=/\bOBJECTIVES\b/i.test(joined);
        // A header can land on one events page and its bullet on the next. Keep
        // the tick so a later same-tick text row is still captured as the list.
        if(tick!==null)this._pendingObjectiveHeader={tick,plural};
        this.missionObjectiveStrings(joined,out);
      }else{
        const pending=this._pendingObjectiveHeader;
        if(pending&&tick!==null&&pending.tick===tick){
          const lines=[];
          for(const value of texts){
            for(const line of value.split(/\r?\n/)){
              const cleaned=cleanedObjectiveLine(line);
              if(cleaned)lines.push(cleaned);
            }
          }
          if(lines.length)out.push(...(pending.plural?lines:[lines[0]]));
        }
      }
      index=next;
    }
  }
  captureMissionObjectives(messages){
    const found=[],records=[];
    for(const message of Array.isArray(messages)?messages:messages==null?[]:[messages]){
      if(Array.isArray(message?.records))records.push(...message.records);
      else if(message!==null&&typeof message==='object')records.push(message);
    }
    for(const record of records){
      if(!['events','objectives','menu_status'].includes(record?.source))continue;
      if(record.source==='events'&&Array.isArray(record?.result?.events)){
        this.captureEventMissionObjectives(record.result.events,found);
        // Preserve any objective fields beside result.events without reparsing
        // the rows that were just coalesced.
        this.missionObjectiveStrings({...record,result:{...record.result,events:[]}},found);
        continue;
      }
      this.missionObjectiveStrings(record,found);
    }
    const current=Array.isArray(this.episodeBriefing?.in_game_objectives)?
      this.episodeBriefing.in_game_objectives:[];
    const existing=current.map(item=>cleanedObjectiveLine(typeof item==='string'?item:
      (typeof item?.text==='string'?item.text:''))).filter(Boolean);
    const currentText=typeof this.episodeBriefing?.objectives_text==='string'?
      this.episodeBriefing.objectives_text:'';
    const cleanedText=currentText.split(/\r?\n/).map(cleanedObjectiveLine)
      .filter(Boolean).join('\n');
    if(!found.length){
      if(existing.length!==current.length||cleanedText!==currentText)
        this.episodeBriefing={...this.episodeBriefing,in_game_objectives:existing,
          objectives_text:cleanedText};
      return;
    }
    const merged=[...new Set([...existing,...found])].slice(-16);
    this.episodeBriefing={...this.episodeBriefing,in_game_objectives:merged,objectives_text:merged.join('\n')};
  }
  profileManifest(runRootOverride=null){
    const runRoot=runRootOverride??this.nativeGamePreparation?.runRoot;
    if(typeof runRoot!=='string'||!isAbsolute(runRoot))return null;
    const file=join(runRoot,'profile-manifest.json');
    try{
      if(!existsSync(file))return null;
      const value=JSON.parse(readFileSync(file,'utf8'));
      return plainObject(value)?value:null;
    }catch{return null;}
  }
  snapshotFilesForSave(runRootOverride=null){
    const runRoot=runRootOverride??this.nativeGamePreparation?.runRoot;
    const result={};
    if(typeof runRoot!=='string'||!isAbsolute(runRoot))return result;
    const profileDir=join(runRoot,'profile');
    for(const [key,name] of [
      ['experience_interaction','experience-interaction.sqlite3'],
      ['experience_tactics','experience-tactics.sqlite3'],
      ['experience_operator','experience-operator.sqlite3'],
      ['panel','panel.sqlite3'],
      ['buildings','buildings.sqlite3'],
    ]){
      const file=join(profileDir,name);
      if(existsSync(file))result[key]=file;
    }
    // Global knowledge is written by the native worker outside the episode
    // profile. Snapshot the exact official-standard database and each role's
    // shared notebook at the stop moment instead of only the episode copies.
    const manifest=this.profileManifest(runRoot);
    if(this.knowledgeMode==='official_standard'){
      const official=this.sharedKnowledgePath??this.nativeGamePreparation?.sharedKnowledgePath??
        manifest?.shared_knowledge_path;
      if(typeof official==='string'&&isAbsolute(official)&&existsSync(official))
        result.official_standard=official;
      const sharedPaths=plainObject(manifest?.shared_experience_paths)?manifest.shared_experience_paths:null;
      const sharedDir=this.sharedExperienceDir??this.nativeGamePreparation?.sharedExperienceDir??null;
      for(const role of ['interaction','tactics','operator']){
        const candidate=sharedPaths?.[role]??(typeof sharedDir==='string'&&isAbsolute(sharedDir)?
          join(sharedDir,role+'.sqlite3'):null);
        if(typeof candidate==='string'&&isAbsolute(candidate)&&existsSync(candidate))
          result['global_experience_'+role]=candidate;
      }
    }
    return result;
  }
  async saveContext(role,args){
    if(role!=='interaction')return rejected('interaction_save_context_only');
    if(args?.action==='check_save')return this.checkSave(args,false);
    if(!args||typeof args!=='object'||Array.isArray(args)||
      !['list_saves','record_save','prepare_load'].includes(args.action))return rejected('invalid_save_context_action');
    try{
      const explicitProfile=typeof args.profile_name==='string'&&args.profile_name.trim()?args.profile_name.trim():'';
      const save=args.action==='record_save'?this.currentSaveBaseline():null;
      if(explicitProfile&&!save?.execution.save_and_pause)this.activeSaveProfile=explicitProfile;
      const boundProfile=save?.pause?.profile||save?.profile;
      const effectiveProfile=explicitProfile||boundProfile||this.activeSaveProfile||'';
      if(args.action==='list_saves'){
        const allFiles=scanSaveFiles(this.saveDir);
        this.preSaveScan=allFiles;
        const save_files=effectiveProfile?allFiles.filter(row=>String(row.profile_name??'').toLowerCase()===effectiveProfile.toLowerCase()):allFiles;
        const listed=this.saveContextStore.listBundles({limit:args.limit??50,query:args.query??''});
        const entries=effectiveProfile?listed.entries.filter(row=>String(row.profile_name??'').toLowerCase()===effectiveProfile.toLowerCase()):listed.entries;
        return {status:'ok',active_profile:this.activeSaveProfile,save_files,
          context_bundles:{...listed,total:entries.length,entries}};
      }
      if(args.action==='record_save'){
        const playerSave=save;
        if((args.execution_id!==undefined||playerSave?.execution.save_and_pause)&&
            (!playerSave||playerSave.execution.id!==args.execution_id))return rejected('stale_or_unbound_save');
        if(playerSave?.execution.tactical_action)return rejected('player_save_required');
        if(playerSave?.profile&&playerSave.profile.toLowerCase()!==effectiveProfile.toLowerCase())
          return rejected('save_profile_mismatch');
        const beforeScan=playerSave?.files??this.preSaveScan;
        const requestedName=this.tacticalCheckpointSaveName(args.save_name);
        const requestedProfile=effectiveProfile.toLowerCase();
        let selected,afterScan;
        if(playerSave&&requestedName){
          const change=this.inspectSave(playerSave,requestedName,requestedProfile);
          if(change.error)return rejected(change.error);
          if(change.file&&!change.written)return rejected('save_file_not_updated');
          selected=change.file;
          afterScan=change.files;
        }else{
          afterScan=scanSaveFiles(this.saveDir);
          selected=requestedName?afterScan.find(row=>row.save_name.toLowerCase()===requestedName.toLowerCase()&&
            (!requestedProfile||row.profile_name.toLowerCase()===requestedProfile)):
            detectNewOrUpdatedSave(beforeScan,afterScan);
        }
        if(!selected){
          this.preSaveScan=afterScan;
          return {status:'not_found',reason:'save_file_not_observed_on_disk'};
        }
        if(playerSave?.execution.save_and_pause){
          const file=playerSave.pause?.file;
          if(!file||file.save_key!==selected.save_key||file.sng_size!==selected.sng_size||
              file.sng_mtime_ns!==selected.sng_mtime_ns)return rejected('save_pause_target_changed');
        }
        const saved=this.saveContextStore.saveBundle({
          save_name:selected.save_name,
          profile_name:selected.profile_name||effectiveProfile,
          sng_path:selected.sng_path,
          sng_size:selected.sng_size,
          sng_mtime_ns:selected.sng_mtime_ns,
          episode_id:this.session?.episodeId??null,
          run_root:this.nativeGamePreparation?.runRoot??null,
          briefing:this.episodeBriefing.briefing_text||this.session?.briefing||'',
          objectives:this.episodeBriefing.objectives_text||'',
          in_game_objectives:this.episodeBriefing.in_game_objectives,
          player_chat:this.recentPlayerChat,
          role_comms:this.recentRoleComms,
          mission_summary:args.mission_summary??this.episodeBriefing.objectives_text??null,
          snapshot_files:this.snapshotFilesForSave(),
        });
        if(saved.profile_name)this.activeSaveProfile=saved.profile_name;
        this.preSaveScan=afterScan;
        const recorded={status:'recorded',save_key:saved.save_key,save_name:saved.save_name,
          ...(playerSave?.pause?.receipt?{save_and_pause:playerSave.pause.receipt}:{}),
          profile_name:saved.profile_name,sng_path:saved.sng_path,sng_size:saved.sng_size,
          has_snapshots:saved.snapshot_count>0};
        await this.record('save_context_recorded',{...recorded,slot_dir:saved.dir_name});
        if(playerSave&&this.currentSaveBaseline()===playerSave&&detectNewOrUpdatedSave(playerSave.files,[selected])){
          playerSave.execution.savedGame=true;
          this.rememberMissionSave(selected);
        }
        return recorded;
      }
      const bundle=this.saveContextStore.loadBundle({save_name:args.save_name,
        ...(effectiveProfile?{profile_name:effectiveProfile}:{})});
      if(bundle?.status==='ambiguous'){this.pendingLoadBundle=null;return bundle;}
      if(bundle){
        if(bundle.profile_name)this.activeSaveProfile=bundle.profile_name;
        const snapshotsDir=typeof bundle.bundle_dir==='string'?join(bundle.bundle_dir,'snapshots'):null;
        bundle.snapshots_dir=snapshotsDir&&existsSync(snapshotsDir)?snapshotsDir:null;
        this.pendingLoadBundle=bundle;
        return {status:'ok',found:true,save_key:bundle.save_key,save_name:bundle.save_name,
          profile_name:bundle.profile_name,fingerprint_matched:bundle.fingerprint_matched,
          has_briefing:Boolean(bundle.briefing_text||bundle.objectives_text),
          has_snapshots:Object.keys(bundle.snapshot_paths??bundle.snapshots??{}).length>0};
      }
      this.pendingLoadBundle=null;
      return {status:'ok',found:false,reason:'no_saved_context_bundle'};
    }catch(error){
      this.pendingLoadBundle=null;
      return {status:'unavailable',reason:'save_context_failed',error:safeErrorMetadata(error),automatic_retry:false};
    }
  }
  listSaveContexts({limit=200,offset=0,query=''}={}){
    const listed=this.saveContextStore.listManagedBundles({
      saveDir:this.saveDir,limit,offset,query,
    });
    // Only this explicit allowlist crosses the host boundary. Bundle directory,
    // .sng path and run root stay inside SaveContextStore.
    const entries=listed.entries.map(entry=>({
      save_key:entry.save_key??null,
      save_name:entry.save_name??null,
      profile_name:entry.profile_name??'',
      saved_at_utc:entry.saved_at_utc??null,
      updated_at_utc:entry.updated_at_utc??null,
      sng_exists:entry.sng_exists===true,
      fingerprint_matched:entry.fingerprint_matched??false,
      snapshot_count:Number.isSafeInteger(entry.snapshot_count)&&entry.snapshot_count>=0?
        entry.snapshot_count:(Array.isArray(entry.snapshot_names)?entry.snapshot_names.length:0),
      snapshot_names:Array.isArray(entry.snapshot_names)?[...entry.snapshot_names]:[],
      mission_summary:entry.mission_summary??null,
      briefing_preview:typeof entry.briefing_preview==='string'?entry.briefing_preview:'',
      staged_for_load:this.pendingLoadBundle!=null&&this.pendingLoadBundle.save_key===entry.save_key,
    }));
    return {status:'ok',total:listed.total,has_more:listed.has_more,entries};
  }
  async deleteSaveContext({save_key}={}){
    if(invalidSaveContextKey(save_key))return {status:'rejected',reason:'invalid_save_key'};
    let result;
    try{
      result=await this.saveContextStore.deleteBundle(save_key);
    }catch{
      // Filesystem error text can embed an absolute path, so it must not cross
      // the host boundary; the gateway renders its own generic failure.
      return {status:'unavailable',reason:'save_context_delete_failed',automatic_retry:false};
    }
    if(result?.deleted===true&&this.pendingLoadBundle?.save_key===result.save_key)
      this.pendingLoadBundle=null;
    if(result?.deleted===true){
      // Logging is best effort: a stopped/unavailable EventStore must not undo
      // a deletion that already reached the filesystem and index.
      try{
        await this.record('save_context_deleted',{save_key:result.save_key,
          save_name:result.save_name??null,profile_name:result.profile_name??''});
      }catch{}
    }
    return result;
  }
  markEpisodeAutoSaveActive({episodeId=null,runRoot=null}={}){
    this.episodeAutoSaveActive=true;
    // A new attach/retirement owns a fresh identity; never inherit a stale run
    // root or episode id from the previous episode.
    this.episodeAutoSaveEpisodeId=episodeId??null;
    this.episodeAutoSaveRunRoot=runRoot??null;
  }
  captureLastEndedContext({reason=null,outcome=null,workerClosed=false,runRootOverride=null,
    openingDialogue=null}={}){
    // Capture is best effort: a broken context store, snapshot or event log must
    // never prevent Stop, episode retirement, or native cleanup from completing.
    try{
      if(this.episodeAutoSaveActive!==true)return {status:'skipped',reason:'no_active_episode'};
      const episodeId=this.session?.episodeId??this.episodeAutoSaveEpisodeId??null;
      const runRoot=runRootOverride??this.nativeGamePreparation?.runRoot??this.episodeAutoSaveRunRoot??null;
      const closed=workerClosed===true;
      const last=this.lastAutoSavedEpisode;
      if(last&&last.episodeId===episodeId&&last.runRoot===runRoot&&last.workerClosed===true)
        return {status:'skipped',reason:'already_captured_closed'};
      const briefing=this.episodeBriefing??{};
      const briefingText=typeof briefing.briefing_text==='string'&&briefing.briefing_text?
        briefing.briefing_text:(typeof this.session?.briefing==='string'?this.session.briefing:'');
      const objectivesText=typeof briefing.objectives_text==='string'?briefing.objectives_text:'';
      const inGame=Array.isArray(briefing.in_game_objectives)?briefing.in_game_objectives:undefined;
      const playerChat=Array.isArray(this.recentPlayerChat)?this.recentPlayerChat:[];
      const roleComms=[...(Array.isArray(this.recentRoleComms)?this.recentRoleComms:[])];
      // Opening briefing-room dialogue is a real stop-moment artifact even when
      // the player never reaches gameplay. Preserve it as a role/dialogue record
      // without inventing a gameplay command or replayable observation.
      const opening=[];
      for(const record of Array.isArray(openingDialogue)?openingDialogue:[]){
        if(typeof record?.text==='string'&&record.text.trim())opening.push(record);
      }
      for(const record of this.pendingOpeningDialogueRecords())opening.push(record);
      const seenDialogue=new Set();
      for(const record of opening){
        if(seenDialogue.has(record.text))continue;
        seenDialogue.add(record.text);
        roleComms.push({from:'opening_dialogue',to:'player',kind:'opening_dialogue',
          text:record.text,...(typeof record.at_utc==='string'?{created_at_utc:record.at_utc}:{})});
      }
      const result=this.saveContextStore.saveAutoLast({
        reason,outcome,worker_closed:closed,episode_id:episodeId,run_root:runRoot,
        briefing:briefingText,objectives:objectivesText,in_game_objectives:inGame,
        player_chat:playerChat,role_comms:roleComms,mission_summary:objectivesText||null,
        snapshot_files:this.snapshotFilesForSave(runRoot),
      });
      // Only a committed slot (or an already-closed prior slot) becomes the
      // idempotency marker. Empty-context skips must allow a later upgrade.
      if(result?.status==='saved')
        this.lastAutoSavedEpisode={episodeId,runRoot,workerClosed:closed};
      else if(result?.status==='skipped'&&result.reason==='already_captured_closed')
        this.lastAutoSavedEpisode={episodeId,runRoot,workerClosed:true};
      return result;
    }catch(error){
      try{this.publish('diagnostic',{type:'auto_save_context_failed',error:safeErrorMetadata(error)});}catch{}
      return {status:'unavailable',reason:'auto_save_capture_failed',automatic_retry:false};
    }
  }
  trackWorkerExit(transport,runRoot=null){
    const exit=transport?.exitPromise;
    if(!exit||typeof exit.then!=='function')return;
    exit.then(value=>{
      // A resolved original exitPromise is an actual child close. Some host
      // receipts only carry code/signal, so do not require the richer proof flag.
      if(value&&typeof value==='object'&&value.not_started!==true&&value.worker_exit_observed!==false)
        this.handleWorkerExit({runRoot,transport});
    }).catch(()=>{});
  }
  handleWorkerExit({runRoot=null,transport=null}={}){
    const currentTransport=this.operator?.transport??this.currentGameEvidence?.transport;
    if(transport&&currentTransport&&transport!==currentTransport)return;
    // The raw close is authoritative for this run's terminal boundary. Keep it
    // even when the episode auto-save hook is not active (for example a worker
    // that exits after victory or outside a persisted episode context).
    const completedRun=text(this.runRef)?this.runRef:
      (text(this.currentGameEvidence?.runRef)?this.currentGameEvidence.runRef:null);
    if(completedRun)this.noteRunCompleted(completedRun);
    // Explicit Stop and intentional endGameEpisode write their own final
    // receipt; a raw child close must not race them into a different reason.
    if(this.episodeAutoSaveStopping||this.episodeAutoSaveRetiring||this.episodeAutoSaveActive!==true)return;
    const abnormal=this.session?.phase==='fault'||ROLES.some(role=>{
      const state=this.roles[role];return state?.phase==='unavailable'||state?.failed;
    });
    this.captureLastEndedContext({reason:'worker_exit',outcome:abnormal?'abnormal':'normal',
      workerClosed:true,runRootOverride:runRoot??this.nativeGamePreparation?.runRoot??
        this.episodeAutoSaveRunRoot??null});
  }
  autoSaveContextStatus({limit=200,offset=0,query=''}={}){
    if(!Number.isSafeInteger(limit)||limit<0)throw new Error('limit must be a non-negative integer');
    if(!Number.isSafeInteger(offset)||offset<0)throw new Error('offset must be a non-negative integer');
    if(typeof query!=='string'||Buffer.byteLength(query,'utf8')>256)
      throw new Error('invalid save context query');
    const files=this.saveContextStore.listManagedSaveFiles({saveDir:this.saveDir,limit,offset,query});
    // Both halves are already explicit allowlists: auto_context never contains
    // run_root/auto directory/source paths, and save_files never contains sng_path.
    return {auto_context:this.saveContextStore.getAutoLastSummary(),
      save_files:files.entries,save_files_total:files.total};
  }
  async bindAutoSaveContext({save_key}={}){
    if(invalidSaveContextKey(save_key))
      return {status:'rejected',reason:'invalid_save_key'};
    let result;
    try{
      result=await this.saveContextStore.bindAutoLastToSave({save_key,saveDir:this.saveDir});
    }catch{
      // Filesystem error text can embed an absolute path; only a stable reason
      // crosses the host boundary.
      return {status:'unavailable',reason:'save_context_bind_failed',automatic_retry:false};
    }
    if(result?.status==='bound'&&this.pendingLoadBundle?.save_key===result.save_key)
      this.pendingLoadBundle=null;
    if(result?.status==='bound'){
      try{
        // Log only allowlisted bundle fields; the binding result itself carries
        // no host path, but the event row stays intentionally narrow.
        await this.record('save_context_auto_bound',{save_key:result.save_key,
          save_name:result.save_name??null,profile_name:result.profile_name??'',
          snapshot_count:Number.isSafeInteger(result.snapshot_count)?result.snapshot_count:0,
          overwrote_existing:result.overwrote_existing===true});
      }catch{}
    }
    return result;
  }
  isInactiveTurn(error){return /no active turn|no turn is active|turn.*(mismatch|does not match|not active)|not.*active.*turn/i.test(error.message);}
  loginSession(){
    if(!this.auth)this.auth=new ChatGPTLoginSession({rpc:this.rpc,isStopped:()=>this.stopped,
      record:(type,data)=>this.record(type,data),onState:state=>this.publish('auth',{
        ...state,phase:state.phase==='canceled'?'signed_out':state.phase,
        ...(state.error?.message?{message:state.error.message}:{})}),
      onAccount:state=>{this.loggedIn=state.logged_in;this.publish('account',state);}});
    return this.auth;
  }
  initialize(args={}){
    if(this.initialized)return Promise.reject(new Error('client already initialized'));
    if(this.initializeTask)return this.initializeTask;
    this.initializeTask=this.initializeRuntime(args);return this.initializeTask;
  }
  async initializeRuntime({runtime_dir,codex_executable}={}){
    if(this.initialized)throw new Error('client already initialized');
    this.runtimeRoot=resolve(runtime_dir??join(process.env.LOCALAPPDATA??tmpdir(),'SCAPI','prototype',randomUUID()));
    if(inside(this.runtimeRoot,this.root)||inside(this.runtimeRoot,REPOSITORY))throw new Error('runtime directory must be outside the development project');
    this.runtimeHome=join(this.runtimeRoot,'codex-home');this.workspace=join(this.runtimeRoot,'workspace');
    await mkdir(this.runtimeHome,{recursive:true});await mkdir(this.workspace,{recursive:true});
    if(this.stopped)throw new Error('client stopped during initialization');
    // Reusing a runtime directory must not import an old config, memory, or chat.
    if((await readdir(this.runtimeHome)).length||(await readdir(this.workspace)).length)
      throw new Error('fresh empty runtime home and workspace required');
    if(this.stopped)throw new Error('client stopped during initialization');
    if(!this.store){this.store=new EventStore(join(this.runtimeRoot,'logs'));await this.store.start();}
    if(this.stopped)throw new Error('client stopped during initialization');
    let startedLoopbackProxy=false;
    try{
      if(this.loopbackProxyFactory){
        this.loopbackProxy=await this.loopbackProxyFactory({
          onRateLimit:event=>this.observeRateLimit(event),
          getRequestContext:()=>({runRef:this.runRef,episodeId:this.session?.episodeId}),
        });
        startedLoopbackProxy=true;
      }
      if(this.stopped)throw new Error('client stopped during initialization');
      if(!this.rpc){const exe=await findCodexExecutable(codex_executable);if(this.stopped)throw new Error('client stopped during initialization');
        this.computerUse=await this.prepareComputerUseFactory({runtimeHome:this.runtimeHome});
        if(this.stopped){await this.computerUse?.lifecycle?.close();throw new Error('client stopped during initialization');}
        const args=['--no-daemon'];for(const [key,value] of Object.entries(ISOLATED_CONFIG))args.push('-c',key+'='+JSON.stringify(value));
        if(this.loopbackProxy?.baseUrl)
          args.push('-c',`openai_base_url=${JSON.stringify(this.loopbackProxy.baseUrl)}`);
        this.rpc=this.spawnAppServerFactory(exe,{args,cwd:this.workspace,
          env:{...isolatedEnvironment(this.runtimeHome),...this.computerUse.processEnv}});}
      this.loginSession();
      this.rpc.on('message',message=>this.receive(message));this.rpc.on('failure',error=>this.fatal(error));
      await this.rpc.initialize();if(this.stopped)throw new Error('client stopped during initialization');
      const config=await this.rpc.request('config/read',{cwd:this.workspace,includeLayers:true});verifyIsolatedConfig(config);
      if(this.stopped)throw new Error('client stopped during initialization');
      await this.record('runtime_isolation_checked',{workspace:this.workspace,runtime_home:this.runtimeHome,
        config_sources:config.layers.map(layer=>({type:layer.name?.type,disabled:layer.disabledReason!=null}))});
      if(this.stopped)throw new Error('client stopped during initialization');
      const account=await this.account();if(this.stopped)throw new Error('client stopped during initialization');
      this.initialized=true;return {runtime_dir:this.runtimeRoot,log:this.store.path??null,...account};
    }catch(error){
      if(startedLoopbackProxy||this.loopbackProxy)try{await this.closeLoopbackProxy();}catch{}
      throw error;
    }
  }
  async account(){if(this.stopped)throw new Error('client stopped before account read');
    const result=await this.rpc.request('account/read',{refreshToken:false});
    if(this.stopped)throw new Error('client stopped during account read');
    const logged_in=result?.account?.type==='chatgpt';this.loggedIn=logged_in;
    const state={logged_in,authMode:result?.account?.type??null,planType:result?.account?.planType??null};
    this.publish('account',state);return state;}
  login(options){if(!this.initialized)throw new Error('initialize first');
    if(this.loggedIn)return {status:'ignored',phase:'signed_in'};
    return this.loginSession().start(options);}
  cancelLogin(){return this.auth?.cancel()??Promise.resolve({status:'canceled',phase:'signed_out'});}
  async models(){
    const rows=[];let cursor;
    for(let page=0;page<20;page++){const result=await this.rpc.request('model/list',{includeHidden:false,limit:100,...(cursor?{cursor}:{})});
      rows.push(...(result.data??[]));if(!result.nextCursor){
        const visible=rows.filter(row=>!row.hidden&&!forbiddenModel(row.model??row.id??row.slug??''));
        const models=await withContextWindows(visible,this.runtimeHome);
        this.catalog=new Map(models.map(row=>[row.model??row.id??row.slug,row]));
        return {data:[...this.catalog.values()]};}
      if(cursor===result.nextCursor)throw new Error('model catalog cursor repeated');cursor=result.nextCursor;}
    throw new Error('model catalog incomplete');
  }
  selection(value){
    if(!value||!text(value.model)||!text(value.effort)||forbiddenModel(value.model))throw new Error('choose an allowed model and effort for each role');
    const model=this.catalog?.get(value.model);if(!model)throw new Error('refresh models and select a catalog model');
    const efforts=(model.supportedReasoningEfforts??model.supported_reasoning_efforts??[]).map(row=>typeof row==='string'?row:row.reasoningEffort??row.reasoning_effort);
    if(!efforts.includes(value.effort))throw new Error('reasoning effort is not advertised for this model');
    if(value.use_max_context!==undefined&&typeof value.use_max_context!=='boolean')
      throw new Error('invalid maximum context selection');
    if(value.use_max_context&&!model.contextWindowRange)
      throw new Error('maximum context unavailable for this model; refresh models');
    return {model:value.model,effort:value.effort,
      ...(value.use_max_context?{use_max_context:true,contextWindowRange:model.contextWindowRange}:{})};
  }
  removeCallsForThread(threadId){
    if(!text(threadId))return;
    this.watch.check();
    this.loopbackProxy?.finishTurn?.(threadId,null,'aborted');
    this.experienceReviewTurns.delete(threadId);
    this.experienceReviewStarts.delete(threadId);
    for(const finalize of this.experienceFinalizes.values())for(const [role,entry] of Object.entries(finalize.roles)){
      if(entry.thread_id===threadId)this.terminalExperienceRole(finalize,role,'interrupted','review_thread_retired');
    }
    const prefix=threadId+':';
    for(const key of this.calls.keys())if(key.startsWith(prefix))this.calls.delete(key);
  }
  trackCall(key,entry){
    this.calls.set(key,entry);
    if(entry?.task&&typeof entry.task.then==='function'){
      entry.task.then(()=>{entry.settled=true;this.pruneCalls();},
        ()=>{entry.settled=true;this.pruneCalls();});
    }else entry.settled=true;
    this.pruneCalls();
    return entry;
  }
  pruneCalls(){
    if(this.calls.size<=MAX_TRACKED_ROLE_CALLS)return;
    // Map insertion order is oldest-first. Only settled tasks may be evicted:
    // an in-flight tool call must keep its duplicate-protection entry.
    for(const [key,entry] of this.calls){
      if(this.calls.size<=MAX_TRACKED_ROLE_CALLS)break;
      if(entry?.settled)this.calls.delete(key);
    }
  }
  async startRoleThread(role,selection){
    if(!ROLES.includes(role)||!selection)throw new Error('invalid role thread selection');
    const started=await this.rpc.request('thread/start',{cwd:this.workspace,runtimeWorkspaceRoots:[],environments:[],
      model:selection.model,config:{...ISOLATED_CONFIG,
        ...(this.loopbackProxy?.baseUrl?{openai_base_url:this.loopbackProxy.baseUrl}:{}),
        ...(role==='interaction'?this.computerUse?.config:{}),model_reasoning_effort:selection.effort,
        // Leave the automatic compaction limit to Codex and the model catalog.
        ...(selection.use_max_context?{model_context_window:selection.contextWindowRange.max}:{})},
      experimentalRawEvents:true,
      ephemeral:false,approvalPolicy:role==='interaction'&&this.computerUse?'on-request':'never',sandbox:'read-only',
      baseInstructions:rolePrompt(role)+(role==='interaction'&&this.computerUse?'\n'+this.computerUse.instructions:''),
      developerInstructions:'',dynamicTools:roleTools(role)});
    if(this.stopped)throw new Error('client stopped during role creation');
    if(!text(started?.thread?.id)||!Array.isArray(started.instructionSources)||started.instructionSources.length||this.bindings.has(started.thread.id))
      throw new Error('role identity or instruction-source isolation check failed');
    if(started.model!==selection.model||started.reasoningEffort!==selection.effort)
      throw new Error('effective model/effort does not match the explicit UI selection');
    return started;
  }
  createOperatorBinding(started,selection){
    // Driver inputs are serialized. Keep only the last accepted batch and
    // its submission scope, never the model text or a pending delivery.
    let inputScope;
    const facade=new EventEmitter();facade.request=(method,params)=>{
      if(params?.threadId&&params.threadId!==started.thread.id)throw new Error('wrong operator RPC thread');
      if(method==='turn/start'||method==='turn/steer')inputScope=feedbackScope(this);
      return this.requestRoleModelInput(method,params);};
    facade.respond=(id,result)=>{
      this.activity.endTool('operator',started.thread.id,id,result);
      return this.rpc.respond(id,result);
    };facade.send=value=>this.rpc.send(value);
    facade.child={stdin:{end(){}}};facade.initialize=async()=>{};
    const driver=new CodexPlayerDriver(facade,{ownsRpc:false,compactModelInput:true,
      tacticalOwnsMenu:()=>{
        const session=this.session,execution=session?.currentExecution?.();
        if(session?.playerMenuOwnsCu?.())return true;
        return (execution?.source.kind==='tactical_checkpoint'||execution?.lifecycle_action==='restart_mission')&&
          (session.executionOwnsCu()||((execution.tactical_action==='load'||execution.restart)&&session.phase==='ending_episode'));
      },
      connectHost:options=>this.openHost(options),onHostNotice:notice=>this.hostNotice(notice)});
    driver.adoptThread(started,{expectedInstructionSources:[]});
    driver.onWaitStart=action=>{if(this.operator===driver)this.watch.interruptWait(action);};
    driver.onAcceptedInput=value=>{if(this.operator===driver)this.watch.observe('operator',value);};
    driver.on('delivered',({turnId,delivery_ids})=>{
      if(this.operator!==driver||this.stopped||this.roles.operator?.threadId!==driver.threadId)return;
      this.roles.operator.feedbackInput={...inputScope,turn_id:turnId,delivery_ids};
    });
    // Every callback is pinned to this exact driver. A driver replaced by a
    // next-mission rotation must never mutate the new operator's state.
    driver.on('failure',error=>{
      if(this.operator!==driver)return;
      if(driver.transport)this.roleUnavailable('operator',error);else this.fatal(error);
    });
    driver.on('diagnostic',event=>{
      if(this.operator!==driver)return;
      // Script sources and tool arguments must not be copied to the main event log.
      if(event.kind==='public_tool_code')return;
      this.record('operator_diagnostic',event).catch(error=>this.fatal(error));
      if(event.kind==='host_exit')this.handleWorkerExit();
      if(event.kind==='action_resolution'){
        this.actionSeq++;this.lastAction={...event,action_seq:this.actionSeq};
        this.reportActionFailure(event,driver.gameHostBinding);
      }
    });
    driver.on('hostNotice',notice=>{
      if(this.operator!==driver||this.stopped)return;
      if(notice.type!=='compaction_protection')return;
      if(['resumed','externally_resumed'].includes(notice.result?.status)&&
          notice.result.native_resume_confirmed===true&&notice.result.gameplay_allowed===true){
        this.roles.operator.phase='active';
        if(this.session)this.session.rolePrepared().catch(error=>this.session.fault(error.message));
      }
      this.publishStatus('operator',this.roles.operator.phase,
        {protection_phase:notice.phase,protection:notice.result});
      this.reportOperatorCompaction(notice.result);
    });
    return {facade,driver,role:{threadId:started.thread.id,phase:'active',selection}};
  }
  reportActionFailure(result,binding){
    if(this.stopped||!binding||result.id==null||(this.session&&this.session.phase!=='playing'))return;
    if(this.apiErrorNotices?.binding!==binding)
      this.apiErrorNotices={binding,rejections:new Map(),reported:new Set(),lastId:null};
    const notices=this.apiErrorNotices;
    if(notices.lastId===result.id)return;
    notices.lastId=result.id;
    const status=result.failed_status??result.status,op=result.failed_op??result.op;
    if(!GAME_ACTIONS.includes(op))return;
    const reason=typeof result.reason==='string'&&/^[a-z0-9_]{1,96}$/i.test(result.reason)?result.reason:null;
    const reasonText=[status,reason].filter(Boolean).join('/');
    const errorText=result.error_text;
    const rejectedByGame=status==='rejected'&&reason==='not_applied';
    const priorNativeError=notices.rejections.get(op);
    if(rejectedByGame)notices.rejections.set(op,!!errorText||priorNativeError===true);
    else notices.rejections.delete(op);
    const repeatedWithoutError=rejectedByGame&&priorNativeError===false;
    const apiFailure=['error','failed','unavailable','outcome_unknown'].includes(status);
    if(!apiFailure&&!(rejectedByGame&&(errorText||repeatedWithoutError)))return;
    const key=JSON.stringify([op,reasonText,errorText??null]);
    if(notices.reported.has(key))return;
    notices.reported.add(key);
    if(notices.reported.size>64)notices.reported.delete(notices.reported.values().next().value);
    const detail=errorText?`（${errorText}）`:'';
    const scope=result.status==='partial'&&Number.isSafeInteger(result.failed_step)?`，动作链停在第 ${result.failed_step+1} 步`:'';
    const impact=status==='outcome_unknown'?'执行结果未确认':rejectedByGame?'此动作未生效':'此调用未成功完成';
    this.publishPlayerNotice('game_api',`游戏 API 的 ${op} 返回 ${reasonText}${detail}${scope}，${impact}。`);
  }
  reportOperatorCompaction(result){
    if(this.stopped||!this.runRef||result?.run_ref!==this.runRef||!text(result.generation)||
        (this.session&&this.session.phase!=='playing'))return;
    const previous=this.operatorCompactionPause;
    const current=previous?.generation===result.generation&&previous.run===this.runRef&&previous.session===this.session&&
      previous.sessionGeneration===this.session?.generation;
    if(result.pause_confirmed===true&&result.protection_owned===true&&result.gameplay_allowed===false){
      if(current)return;
      this.operatorCompactionPause={generation:result.generation,run:this.runRef,session:this.session,
        sessionGeneration:this.session?.generation};
      this.publishPlayerNotice('role_compaction','操作组正在整理上下文，主机已确认游戏暂停。');
    }else if(current&&result.native_resume_confirmed===true&&result.gameplay_allowed===true){
      this.operatorCompactionPause=null;
      this.publishPlayerNotice('role_compaction','操作组已恢复，主机已确认游戏继续。');
    }
  }
  async recordRoleBinding(role,started){
    this.activity.bind(role,started.thread.id);
    const context=contextStatus(this.roles[role]);
    if(context)this.publish('role_context',{role,thread_id:started.thread.id,context});
    await this.record('role_bound',{role,thread_id:started.thread.id,instruction_sources:started.instructionSources,
      model:started.model,effort:started.reasoningEffort,...(context?{context}:{})});
  }
  observeContextWindow(role,state,params){
    const {threadId,turnId,tokenUsage}=params;
    const actual=tokenUsage?.modelContextWindow;
    if(!text(turnId)||(state.contextTurnId!==undefined&&turnId!==state.contextTurnId)||
        !Number.isSafeInteger(actual)||actual<=0||actual===state.effectiveContextWindow)return;
    state.effectiveContextWindow=actual;
    const receipt={role,thread_id:threadId,turn_id:turnId,context:contextStatus(state)};
    this.publish('role_context',receipt);
    this.record('role_context',receipt).catch(error=>this.publish('diagnostic',{
      type:'role_context_record_failed',role,error:safeErrorMetadata(error)}));
  }
  async rotateGameplayThreads(){
    if(this.rotationTask)return this.rotationTask;
    const task=(async()=>{
      await this.selectionTail;
      if(this.stopped||this.roleIncident)throw new Error('gameplay_thread_rotation_not_ready');
      if(this.operator?.transport||this.operator?.transportReady)
        throw new Error('gameplay_thread_rotation_transport_attached');
      const oldTactics=this.roles?.tactics,oldOperator=this.roles?.operator,oldDriver=this.operator;
      if(!this.rpc||!oldTactics?.threadId||typeof oldTactics.retire!=='function'||
          !oldOperator?.threadId||!oldDriver)throw new Error('gameplay_threads_not_bound');
      const tacticsSelection=oldTactics.selection,operatorSelection=oldOperator.selection;
      if(!tacticsSelection||!operatorSelection)throw new Error('gameplay_thread_selection_unavailable');
      if(oldTactics.activeTurn)try{await this.interruptTurn(oldTactics.threadId,oldTactics.activeTurn);}
      catch(error){throw new Error('tactics_thread_interrupt_failed',{cause:error});}
      oldTactics.retire();
      await oldTactics.tail.catch(()=>{});
      if(this.stopped)throw new Error('gameplay_thread_rotation_stopped');
      // The retired identities cannot receive or answer old-mission work once
      // the replacements exist.
      this.bindings.delete(oldTactics.threadId);this.removeCallsForThread(oldTactics.threadId);
      const startedTactics=await this.startRoleThread('tactics',tacticsSelection);
      const tactics=new RoleInput(this,'tactics',startedTactics.thread.id,{compactModelInput:true});
      tactics.selection=tacticsSelection;
      this.bindings.set(startedTactics.thread.id,'tactics');this.roles.tactics=tactics;
      // Build the operator replacement only after the old native transport has
      // already been retired by endGameEpisode. Its own listener set is bound
      // to the fresh driver identity before the synchronous public swap.
      oldDriver.removeAllListeners();
      try{await oldDriver.close();}catch(error){throw new Error('operator_thread_retirement_failed',{cause:error});}
      this.bindings.delete(oldOperator.threadId);this.removeCallsForThread(oldOperator.threadId);
      const startedOperator=await this.startRoleThread('operator',operatorSelection);
      const operator=this.createOperatorBinding(startedOperator,operatorSelection);
      this.bindings.set(startedOperator.thread.id,'operator');
      this.roles.operator=operator.role;
      this.operatorRpc=operator.facade;
      this.operator=operator.driver;
      await this.recordRoleBinding('tactics',startedTactics);
      await this.recordRoleBinding('operator',startedOperator);
      return {tactics_thread_id:startedTactics.thread.id,operator_thread_id:startedOperator.thread.id};
    })();
    this.rotationTask=task;
    task.finally(()=>{if(this.rotationTask===task)this.rotationTask=null;}).catch(()=>{});
    return task;
  }
  async startRoles({selections}={}){
    if(!this.initialized||!this.loggedIn)throw new Error('sign in with ChatGPT first');
    if(this.bindings.size||this.creationAttempted)throw new Error('role creation already attempted; no automatic replay');
    const chosen=Object.fromEntries(ROLES.map(role=>[role,this.selection(selections?.[role])]));this.creationAttempted=true;
    try{if(this.computerUse?.lifecycle){this.createSessionSupervisor();await this.session.begin();}
      if(this.stopped)throw new Error('client stopped before role binding');
      for(const role of ROLES){const select=chosen[role];
      const started=await this.startRoleThread(role,select);
      this.bindings.set(started.thread.id,role);
      if(role==='interaction'&&this.computerUse){
        const serverName=this.computerUse.serverName??'node_repl';
        const requiredTools=this.computerUse.requiredTools??['js','js_reset','turn_ended'];
        const inventory=await this.rpc.request('mcpServerStatus/list',{threadId:started.thread.id,serverName});
        const server=inventory?.data?.find(value=>value.name===serverName);
        const names=new Set(Object.entries(server?.tools??{}).flatMap(([key,value])=>[key,value?.name]));
        if(server?.runtimeStatus!=='connected'||server.toolsError||!requiredTools.every(name=>
          [...names].some(value=>typeof value==='string'&&(value===name||value.endsWith('__'+name)))))
          throw new Error('interaction Computer Use MCP runtime or required tools unavailable');
        if(this.computerUse.lifecycle){const state=await this.computerUse.lifecycle.status();
          if(state.state!=='ready'||state.admission!==true)throw new Error('original Computer Use lifecycle readiness unconfirmed');
          this.computerUseGeneration=state.generation;}
        this.computerUseReady=true;
      }
      if(role==='operator'){
        const operator=this.createOperatorBinding(started,select);
        this.operatorRpc=operator.facade;
        this.operator=operator.driver;
        this.roles[role]=operator.role;
      }else{this.roles[role]=new RoleInput(this,role,started.thread.id,{compactModelInput:role==='tactics'});this.roles[role].selection=select;}
      await this.recordRoleBinding(role,started);
    }
      if(this.stopped)throw new Error('client stopped during role binding');
      // Warm real notebooks, never start a model for a brand-new empty profile.
      if(this.knowledgeMode==='official_standard'){
        const dir=this.sharedExperienceDir??join(gameStateRoot(this.root),'knowledge','experience');
        for(const role of ROLES){
          void stat(join(dir,role+'.sqlite3')).then(info=>{
            if(info.isFile()&&info.size>0&&!this.stopped)void this.warmNotebook(role);
          },()=>{});
        }
      }
      if(this.session)await this.session.announceInitialMenu();
      if(this.stopped)throw new Error('client stopped during initial menu notification');
    }catch(error){await this.stop('role_creation_failed');throw error;}
    this.publish('status',{phase:'roles_ready',roles:this.status(),mode:this.mode});return {roles:this.status()};
  }
  status(){return Object.fromEntries(Object.entries(this.roles).map(([role,state])=>[role,{thread_id:state.threadId,phase:state.phase,
    selection:state.selection,...(state.selection?.use_max_context?{context:contextStatus(state)}:{}),
    ...(role==='interaction'?{computer_use:{available:this.computerUseReady===true,
      host:'agent_host',runtime:this.computerUse?.runtime??null}}:{})}]));}
  async publishGameTarget(){
    if(typeof this.nativeGamePreparation?.gameTarget!=='function')return null;
    const process=await this.nativeGamePreparation.gameTarget();
    this.publish('game_target',{process});return process;
  }
  async currentGamePredecessor(){
    const predecessor=this.gamePredecessor;
    if(!predecessor)return null;
    const previous=await nativeGameTarget({runRoot:predecessor.nextFrom});
    const rows=await this.snapshotGameProcesses();
    const candidates=rows.filter(row=>sameGamePath(row.executable,gameExecutable()));
    if(candidates.length!==1||candidates[0].verified!==true||
        !Number.isSafeInteger(candidates[0].pid)||candidates[0].pid<1||
        typeof candidates[0].created!=='string'||!/^[1-9][0-9]*$/.test(candidates[0].created)||
        rows.some(row=>row.pid===previous.pid&&row.verified!==true))
      throw new Error('native_game_replacement_target_unconfirmed');
    const target=candidates[0];
    return target.pid===previous.pid&&target.created===previous.creation_time_filetime?predecessor:null;
  }
  retiredGamePredecessor(){
    return this.stopped?this.gamePredecessor:null;
  }
  handleComputerUseApproval(message){
    const p=message.params??{},role=this.bindings.get(p.threadId);
    if(this.stopped||!this.computerUse||role!=='interaction'||p.serverName!==(this.computerUse.serverName??'node_repl')){
      this.rpc.respond(message.id,{action:'cancel',content:null,_meta:null});return;
    }
    if([...this.computerUseApprovals.values()].some(value=>value.id===message.id))return;
    const metadata=p._meta&&typeof p._meta==='object'?p._meta:{};
    if(this.computerUse.lifecycle&&(this.computerUseReady!==true||
        metadata.scapi_cu_generation!==this.computerUseGeneration)){
      this.rpc.respond(message.id,{action:'cancel',content:null,_meta:null});return;
    }
    const schema=p.requestedSchema,params=metadata.tool_params,risk=metadata.riskLevel??'low';
    const appApproval=p.mode==='form'&&schema?.type==='object'&&schema.properties&&typeof schema.properties==='object'&&
      !Array.isArray(schema.properties)&&Object.keys(schema.properties).length===0&&
      (schema.required===undefined||Array.isArray(schema.required)&&schema.required.length===0)&&
      Object.keys(schema).every(key=>['type','properties','required','additionalProperties','title','description','$schema'].includes(key))&&
      metadata.connector_id==='computer-use'&&metadata.codex_approval_kind==='mcp_tool_call'&&
      !Object.hasOwn(metadata,'tool_name')&&!Object.hasOwn(metadata,'action')&&
      params&&typeof params==='object'&&!Array.isArray(params)&&Object.keys(params).length===1&&Object.hasOwn(params,'app')&&
      text(params.app)&&['low','medium','high'].includes(risk);
    const app=appApproval?params.app:null;
    if(app&&this.computerUse.hasSessionApp?.(app,risk)===true){
      this.rpc.respond(message.id,{action:'accept',content:{},_meta:null});return;
    }
    const requestId=randomUUID();
    const timer=setTimeout(()=>{
      if(!this.computerUseApprovals.delete(requestId))return;
      try{this.rpc.respond(message.id,{action:'cancel',content:null,_meta:null});}catch(error){this.fatal(error);}
      this.publish('computer_use_approval_resolved',{request_id:requestId,action:'cancel',reason:'timeout'});
    },this.computerUseApprovalTimeoutMs);timer.unref?.();
    // Permission prompts are forwarded only to the player, never to another model
    // or the persisted communication log. Keep arbitrary MCP metadata private.
    this.computerUseApprovals.set(requestId,{id:message.id,threadId:p.threadId,turnId:p.turnId,
      mode:p.mode,schema:clone(p.requestedSchema),app,risk,timer,generation:this.computerUseGeneration??null});
    const safeMeta=Object.fromEntries(['codex_approval_kind','connector_id','connector_name','persist','riskLevel',
      'tool_name','tool_params','tool_params_display'].filter(key=>Object.hasOwn(metadata,key)).map(key=>[key,clone(metadata[key])]));
    this.publish('computer_use_approval',{request_id:requestId,server_name:p.serverName,
      request:{mode:p.mode,message:p.message,...(p.requestedSchema===undefined?{}:{requestedSchema:clone(p.requestedSchema)}),
        ...(p.mode==='url'?{url:p.url,elicitationId:p.elicitationId}:{}),_meta:safeMeta}});
  }
  resolveComputerUseApproval({request_id,action,content=null}={}){
    if(!['accept','decline','cancel'].includes(action))throw new Error('invalid Computer Use approval action');
    const pending=this.computerUseApprovals.get(request_id);
    if(!pending||this.stopped)throw new Error('Computer Use approval is no longer pending');
    if(this.computerUse.lifecycle&&(this.computerUseReady!==true||pending.generation!==this.computerUseGeneration)){
      this.computerUseApprovals.delete(request_id);clearTimeout(pending.timer);
      this.rpc.respond(pending.id,{action:'cancel',content:null,_meta:null});
      this.publish('computer_use_approval_resolved',{request_id,action:'cancel',reason:'stale_cu_generation'});
      return rejected('stale_cu_approval');
    }
    if(action==='accept'&&pending.mode!=='url')validateComputerUseApproval(pending.schema,content);
    if(action==='accept'&&pending.app)this.computerUse.grantSessionApp?.(pending.app,pending.risk);
    this.computerUseApprovals.delete(request_id);
    clearTimeout(pending.timer);
    this.rpc.respond(pending.id,{action,content:action==='accept'?clone(content):null,_meta:null});
    this.publish('computer_use_approval_resolved',{request_id,action});return {status:'resolved',request_id,action};
  }
  cancelComputerUseApprovals(turnId=null){
    const errors=[];
    for(const [requestId,pending] of this.computerUseApprovals){
      if(turnId!==null&&pending.turnId!==null&&pending.turnId!==turnId)continue;
      this.computerUseApprovals.delete(requestId);
      clearTimeout(pending.timer);
      try{this.rpc.respond(pending.id,{action:'cancel',content:null,_meta:null});}catch(error){errors.push(error);}
      this.publish('computer_use_approval_resolved',{request_id:requestId,action:'cancel'});
    }
    return errors;
  }
  async endComputerUseTurn(turnId,event='Stop'){
    const threadId=this.roles.interaction?.threadId;
    if(!this.computerUse||!threadId||!text(turnId))return Promise.resolve();
    if(this.computerUse.turnEnd===null)return Promise.resolve();
    const turnEnd=this.computerUse.turnEnd??{server:'node_repl',tool:'turn_ended'};
    if(this.computerUse.lifecycle){
      const state=await this.computerUse.lifecycle.status();
      if(state.admission!==true)return;
      try{const result=await this.rpc.request('mcpServer/tool/call',{threadId,server:turnEnd.server,tool:turnEnd.tool,
        arguments:{hook_event_name:event,session_id:threadId,turn_id:turnId}});
        if(result?.isError)throw new Error('Computer Use turn cleanup was not confirmed');
      }catch(error){const current=await this.computerUse.lifecycle.status();
        if(current.state==='released'&&current.admission===false)return;
        if(current.state==='releasing'&&current.admission===false){
          await this.record('cu_turn_end_superseded_by_release',{turn_id:turnId,outcome:'unknown',cleanup_verified:false});return;}
        throw error;}
      return;
    }
    if(this.computerUseTurnEnd?.turnId===turnId)return this.computerUseTurnEnd.task;
    let pending;try{pending=this.rpc.request('mcpServer/tool/call',{threadId,server:turnEnd.server,tool:turnEnd.tool,
      arguments:{hook_event_name:event,session_id:threadId,turn_id:turnId}});}catch(error){pending=Promise.reject(error);}
    const task=Promise.resolve(pending).then(result=>{
      if(result?.isError)throw new Error('Computer Use turn cleanup was not confirmed');
    });
    this.computerUseTurnEnd={turnId,task};task.catch(()=>{});return task;
  }
  async setSelection({role,model,effort}){
    if(!ROLES.includes(role)||!this.roles[role]||this.stopped)throw new Error('role unavailable');
    if(this.modelLock.locked)throw new Error('models and reasoning efforts are locked for this play session');
    const selection=this.selection({model,effort});
    // Reserve the update before yielding. A subsequent connect locks new edits,
    // then waits for these already accepted updates before opening the game.
    const task=this.selectionTail.then(async()=>{
      if(this.stopped)throw new Error('client stopped before model update');
      const state=this.roles[role],prior=state.selection;
      // settings/update cannot change thread config. Keep the original window
      // across effort edits and compatible model changes, including rotations.
      if(prior?.use_max_context){
        const range=model===prior.model?prior.contextWindowRange:this.catalog.get(model)?.contextWindowRange;
        if(range?.max!==prior.contextWindowRange.max)
          throw new Error('changing the context window requires a new session');
        selection.use_max_context=true;selection.contextWindowRange=range;
      }
      try{const result=await this.rpc.request('thread/settings/update',{threadId:state.threadId,model,effort});
        if(!result||typeof result!=='object'||Array.isArray(result)||Object.keys(result).length)
          throw Object.assign(new Error('model update acknowledgement is invalid'),{outcomeUnknown:true});
      }catch(error){if(error.outcomeUnknown===true){this.configurationUncertain=true;
        this.publish('status',{phase:'configuration_unconfirmed',role});}throw error;}
      if(this.stopped)throw new Error('client stopped during model update');
      state.selection=selection;
      if(selection.use_max_context&&model!==prior.model){
        state.effectiveContextWindow=null;state.contextTurnId=null;
        this.publish('role_context',{role,thread_id:state.threadId,context:contextStatus(state)});
      }
      await this.record('ui_selection_changed',{role,...selection});
      return {role,...selection,model_lock:{...this.modelLock}};
    });
    this.selectionTail=task.catch(()=>{});return task;
  }
  async send({text:message}){
    if(!text(message)||this.stopped||!this.roles.interaction)throw new Error('interaction session not ready');
    (this.recentPlayerChat??=[]).push({role:'player',text:message,at_utc:new Date().toISOString()});
    this.recentPlayerChat=this.recentPlayerChat.slice(-24);
    this.publish('player',{text:message});
    const handled=this.session?await this.session.playerMessage(message,{goal_version:this.goalVersion}):null;
    const goalVersion=this.goalVersion;
    const intent=this.session?.playerIntentRequest();
    const observation=this.session?.playerObservationRequest();
    const command=this.session?.playerCommandRequest?.();
    await this.roles.interaction.deliver([{type:'player_message',text:message,run_ref:this.runRef??'not-connected',goal_version:goalVersion,
      ...(this.session?{session_phase:this.session.phase,session_status:this.playerSessionStatus()}:{}),
      ...(handled===true||handled?.status?{host_handling:{status:handled===true?'authorized':handled.status,phase:this.session?.phase}}:{}),
      ...(intent?.goal_version===goalVersion?{session_intent_request:intent}:{}),
      ...(command?.goal_version===goalVersion?{player_command_request:command}:{}),
      ...(observation?.goal_version===goalVersion?{session_observation_request:observation}:{})}]);
    return {status:'accepted',goal_version:goalVersion};
  }
  acceptPlayerDirective(command,relay){
    // Full source text is private audit/binding data. A local CU task is not a
    // new gameplay goal, nor a request to broadcast the player's questions.
    const revision=relay?null:(this.playerDirectiveRevision=(this.playerDirectiveRevision??0)+1);
    const changesGoal=command.goal_effect==='replace';
    if(changesGoal){this.goalVersion++;this.plans.clear();}
    const goal=this.goalVersion;
    const metadata={command_request_id:command.command_request_id,execution_id:command.execution_id,
      goal_version:goal,run_ref:this.runRef??'not-connected',action_seq:this.actionSeq};
    const send=(role,notice,guard)=>{
      const options={guard};
      const delivery=role==='operator'?this.operator?.deliver(encodeInformationInput([notice]),options):this.roles[role]?.deliver([notice],options);
      delivery?.catch(error=>this.record('player_command_delivery_failed',{role,goal_version:goal,error:safeErrorMetadata(error)}).catch(()=>{}));
      if(relay)relay.notices.push(Promise.resolve(delivery).then(
        receipt=>({role,accepted:guard()&&receipt?.status!=='superseded'&&
          (receipt?.status==='accepted'||text(receipt?.turnId??receipt?.turn?.id))}),
        ()=>({role,accepted:false})));
    };
    if(changesGoal){
      const notice={type:'player_command_update',...metadata,task_text:command.task_text,text:command.task_text,
        instruction:'玩家明确更新了游戏目标。只处理这里的任务片段；控制权交接由主机执行，通知本身不放行动作。'};
      for(const role of ['tactics','operator'])send(role,notice,()=>!this.stopped&&this.goalVersion===goal);
    }
    for(const role of new Set(command.notify_roles??[])){
      if(!ROLES.includes(role)||!text(command.notification_text))continue;
      send(role,{type:'player_notice',...metadata,text:command.notification_text,
        instruction:'玩家明确要求向你传达这条信息；这是通知，不是执行指令，也不是游戏动作或暂停已成功的证据。'},
        ()=>!this.stopped&&(relay?relay.current():this.playerDirectiveRevision===revision));
    }
    this.record('player_command_accepted',{...command,goal_version:goal}).catch(error=>this.fatal(error));
    return goal;
  }
  async openHost(options){
    let wrapped;const preparation=this.nativeGamePreparation;
    const ticketScope=this.requireMissionTicketScope?randomUUID():null;
    try{const connection=await this.connectHost({...options,requireHandoff:!!this.session,
      onTransport:transport=>{
        wrapped=new SerializedTransport(transport,{ticketScope});
        if(preparation?.runRoot&&transport.child&&transport.exitPromise){
          const evidence=createNativeWorkerEvidence({transport,runRoot:preparation.runRoot,
            record:(type,data)=>this.record(type,data),
            onFailure:error=>this.record('native_worker_evidence_failed',{error:safeErrorMetadata(error)}).catch(()=>{})});
          this.currentGameEvidence={transport:wrapped,preparation,evidence,runRef:this.runRef,episodeId:this.session?.episodeId};
        }
        this.trackWorkerExit(wrapped,preparation?.runRoot??null);
        options.onTransport(wrapped);
      },
      emitText:value=>this.operator?.transport!==wrapped||this.stopped?
        Promise.resolve({status:'superseded'}):this.fanout(value,options.emitText,
          {ticketScope,guard:()=>!this.stopped&&this.operator?.transport===wrapped})});
      return {...connection,transport:wrapped??new SerializedTransport(connection.transport,{ticketScope})};
    }catch(error){if(wrapped)error.transport=wrapped;throw error;}
  }
  setKnowledgeMode({mode}={}){
    if(this.stopped)throw new Error('session is stopped');
    if(!['official_standard','isolated_scope'].includes(mode))throw new Error('invalid knowledge mode');
    if(this.modelLock?.locked||this.nativeGamePreparation||this.operator?.transport||this.operator?.transportReady)
      throw new Error('knowledge mode is locked after game preparation starts');
    const changed=this.knowledgeMode!==mode;
    if(changed){
      this.scripts.invalidateMode();
      for(const role of ROLES)this.invalidateNotebook(role,true);
    }
    this.knowledgeMode=mode;
    this.publish('status',{phase:'knowledge_mode_updated',knowledge_mode:mode});
    if(changed)this.activity.reset();
    return {status:'ok',knowledge_mode:mode};
  }
  async confirmStart(){
    if(this.stopped||!this.session)throw new Error('session supervisor unavailable');
    const result=await this.session.confirmStartFromUi({goal_version:this.goalVersion});
    if(result?.status!=='accepted')throw new Error(result?.reason||'confirm_start_rejected');
    return result;
  }
  async continueNextMission(){
    if(this.stopped||!this.session)throw new Error('session supervisor unavailable');
    const result=await this.session.continueNextFromUi({goal_version:this.goalVersion});
    if(result?.status!=='accepted')throw new Error(result?.reason||'continue_next_mission_rejected');
    return result;
  }
  async enterHumanTakeover(){
    if(this.stopped||!this.session)throw new Error('session supervisor unavailable');
    const result=await this.session.enterHumanTakeoverFromUi({goal_version:this.goalVersion});
    if(result?.status!=='accepted')throw new Error(result?.reason||'enter_human_takeover_rejected');
    // Takeover is an episode boundary: a staged load bundle belongs to the
    // retired run and must not be replayed by a later connect.
    this.pendingLoadBundle=null;
    return result;
  }
  async exitHumanTakeover(){
    if(this.stopped||!this.session)throw new Error('session supervisor unavailable');
    const result=await this.session.exitHumanTakeoverFromUi({goal_version:this.goalVersion});
    if(result?.status!=='accepted')throw new Error(result?.reason||'exit_human_takeover_rejected');
    this.pendingLoadBundle=null;
    return result;
  }
  async connectGame({config,episode,python='py',automatic=false}={}){
    if(this.stopped||!this.operator||ROLES.some(role=>!this.roles[role]))throw new Error('all three roles must be ready');
    if(this.canConnectObservedGame()){
      const connection=this.session.connectObservedGame();
      this.setBindingRetryAvailability(false);
      try{const result=await connection;
        this.markEpisodeAutoSaveActive({episodeId:this.session?.episodeId??null,
          runRoot:this.nativeGamePreparation?.runRoot??null});
        return {...result,model_lock:{...this.modelLock}};}
      finally{this.setBindingRetryAvailability(true);}
    }
    if(automatic||(!config&&!episode)){
      if(this.session?.phase==='fault')return this.canRepairReadonlyObservation()?
        this.recoverReadonlyGameObservation():this.retryUninstalledGameBinding();
      if(!this.session||!['menu','briefing','briefing_wait','navigating'].includes(this.session.phase))
        throw new Error('automatic_game_preparation_requires_menu_or_briefing');
      if(this.preparedGame)throw new Error('game preparation already registered');
      this.preparedGame={automatic:true,...(python!=='py'?{python}:{})};
      this.modelLock={locked:true,phase:'waiting_for_briefing'};
      await this.selectionTail;
      this.publish('status',{phase:'game_prepared_waiting_for_briefing',session:this.session.status()});
      return {status:'prepared',automatic:true,session:this.session.status(),model_lock:{...this.modelLock}};
    }
    if(![config,episode].every(value=>typeof value==='string'&&isAbsolute(value)))throw new Error('prepared absolute game config and episode required');
    if(this.session&&['menu','briefing','briefing_wait','navigating'].includes(this.session.phase)){
      if(this.preparedGame)throw new Error('game preparation already registered');
      this.preparedGame={config,episode,python};this.modelLock={locked:true,phase:'waiting_for_briefing'};
      await this.selectionTail;this.publish('status',{phase:'game_prepared_waiting_for_briefing',session:this.session.status()});
      return {status:'prepared',session:this.session.status(),model_lock:{...this.modelLock}};
    }
    return this.attachPreparedGame({config,episode,python});
  }
  recoverReadonlyGameObservation(){
    this.setBindingRetryAvailability(false);
    if(!this.canRepairReadonlyObservation())return Promise.reject(new Error('readonly_observation_recovery_not_available'));
    const session=this.session,token=session.operationToken(),incident=this.roleIncident,transport=this.operator.transport;
    const threads=Object.fromEntries(ROLES.map(role=>[role,this.roles[role].threadId]));
    const current=()=>!this.stopped&&this.session===session&&this.roleIncident===incident&&this.operator?.transport===transport&&
      this.runRef===incident.run_ref&&session.current(token,['fault'])&&ROLES.every(role=>
        this.roles[role]?.threadId===threads[role]&&this.roles[role].phase==='active'&&!this.roles[role].failed);
    const recovery={incident:incident.incident_id};this.readonlyObservationRecovery=recovery;
    recovery.task=(async()=>{
      const result=await transport.sessionControl({phase:'repair_observation',run_ref:this.runRef,generation:session.generation,
        thread_id:incident.thread_id,incident_id:incident.incident_id,incident_generation:incident.generation});
      if(!current())return rejected('superseded_readonly_observation_recovery');
      if(result?.status!=='repair_verified'||result.observation_repaired!==true||result.hold_preserved!==true||result.handoff_held!==true||
        result.actions_armed!==false||result.gameplay_allowed!==false||result.pause_confirmed!==true||result.protection_owned!==true||
        result.run_ref!==this.runRef||result.generation!==session.generation||result.incident_id!==incident.incident_id||
        result.incident_generation!==incident.generation||result.thread_id!==incident.thread_id||
        result.api_healthy!==true||result.capture_healthy!==true||result.startup_complete!==true||
        result.information_pending!==false||!session.sameRun(result))
        throw new Error('readonly_observation_repair_unconfirmed');
      await this.record('readonly_observation_repaired',{run_ref:this.runRef,generation:session.generation,
        incident_id:incident.incident_id,session:result.session,capture_generation:result.capture_generation});
      if(!current())return rejected('superseded_readonly_observation_recovery');
      // This is only a verified held observation repair. Existing health and
      // exact two-role recovery readiness still precede closing our owned Menu.
      session.onBindingRetryHandoff=()=>{
        if(!this.stopped&&this.session===session&&session.phase==='playing'&&session.actionsAllowed&&!this.roleIncident)
          this.publish('status',{phase:'game_handoff_completed',session:session.status()});
      };
      return session.recover();
    })();
    return recovery.task;
  }
  retryUninstalledGameBinding(){
    this.setBindingRetryAvailability(false);
    if(this.noInstallRecoveryTask)return this.noInstallRecoveryTask;
    if(!this.canRetryUninstalledGameBinding())
      return Promise.reject(new Error('native_game_binding_retry_not_available'));
    const session=this.session,token=session.operationToken(),old=this.nativeGamePreparation;
    const task=session.retryBinding(async()=>{
      const recovered=await (old.recoverNoInstall?old.recoverNoInstall():recoverNativeGamePreparation(old,{
        root:this.root,runtimeRoot:this.runtimeRoot,python:this.preparedGame?.python,
        attached:()=>!!(this.operator?.transport||this.operator?.transportReady)}));
      if(this.stopped||this.session!==session||this.nativeGamePreparation!==old||!session.current(token,['fault'])||
          this.operator?.transport||this.operator?.transportReady){
        await recovered?.preparation?.stop();throw new Error('native_game_binding_retry_superseded');}
      if(!recovered?.preparation||recovered.preparation===old||recovered.preparation.runRoot===old.runRoot||
          recovered.proof?.status!=='no_install_verified'||recovered.proof.retry_permitted!==true)
        throw new Error('native_game_binding_retry_unconfirmed');
      this.nativeGamePreparation=recovered.preparation;
      this.preparedGame={automatic:true};this.noInstallBindingRetry=true;
      this.modelLock={locked:true,phase:'preparing'};
      return recovered.proof;
    },{onHandoff:()=>{
      if(!this.stopped&&this.session===session&&!this.roleIncident&&session.phase==='playing'&&session.actionsAllowed){
        this.mode='normal';this.noInstallBindingRetry=false;
        this.publish('status',{phase:'game_handoff_completed',session:session.status()});
      }
    }});
    this.noInstallRecoveryTask=task;
    const settled=()=>{
      if(this.noInstallRecoveryTask!==task)return;
      this.noInstallRecoveryTask=null;
      if(this.session===session)this.setBindingRetryAvailability(true);
    };
    task.then(settled,settled);
    return task;
  }
  async attachPreparedGame({config,episode,python='py'}={}){
    if(this.operator?.transport)throw new Error('existing game host must be reconciled before another attachment');
    if(this.modelLock.locked&&!(this.session?.phase==='binding'&&this.preparedGame?.config===config&&this.preparedGame?.episode===episode))
      throw new Error('play session already started; no automatic replay');
    this.modelLock={locked:true,phase:'starting'};this.publish('status',{phase:'game_connecting'});
    try{await this.selectionTail;
      if(this.stopped)throw new Error('client stopped before game connection');
      if(this.configurationUncertain)throw new Error('model configuration is unconfirmed; create a fresh session');
      this.gameConfigurationReady=true;
      this.gamePredecessor=null;
      this.nativeCleanupExit=null;
      // Drain helpers already queued for SQLite. Episode retirement verifies
      // the old native worker's exit separately from the JS tool receipt.
      await this.offlineExperienceTail.catch(()=>{});
      if(this.stopped)throw new Error('client stopped before game connection');
      await this.operator.connect({config,episode,python,root:this.root});
      if(this.stopped)throw new Error('client stopped during game connection');
      // A fresh run binding revokes any completed-run experience grace.
      this.noteRunStarted(this.runRef);
      this.markEpisodeAutoSaveActive({episodeId:this.session?.episodeId??null,
        runRoot:this.nativeGamePreparation?.runRoot??null});
    }catch(error){if(!this.stopped)this.modelLock={locked:true,phase:'cleanup_unconfirmed'};
      try{await this.stop('game_connection_failed');}catch{}
      throw error;}
    this.modelLock={locked:true,phase:'playing'};
    if(this.nativeGamePreparation?.gameTarget)await this.publishGameTarget();
    if(this.stopped)throw new Error('client stopped before game publication');
    this.publish('status',{phase:'game_connected',run_ref:this.runRef,roles:this.status(),mode:this.mode});
    return {status:'connected',run_ref:this.runRef,model_lock:{...this.modelLock}};
  }
  roleScripts(args){return this.activity.inspect(args);}
  communicationLog(args){if(typeof this.store?.communicationPage!=='function')throw new Error('communication log unavailable');
    return this.store.communicationPage(args);}
  hostNotice(notice){
    this.publish('diagnostic',{type:'host_notice',notice});
    // No GUI/menu fallback or silent wait. The existing trusted lifecycle
    // supervisor must perform and verify any requested menu operation.
    if(notice.type==='host_action_required')throw new Error('trusted lifecycle supervisor required; gameplay stopped for preparation');
  }
  tacticsDigestScope(){
    const state=this.roles.tactics,runRef=this.runRef,session=this.session,episodeId=session?.episodeId??null;
    const current=()=>!this.stopped&&state&&this.roles.tactics===state&&this.runRef===runRef&&
      this.session===session&&(session?.episodeId??null)===episodeId&&!state.retired&&!state.failed&&state.phase!=='unavailable';
    return {state,runRef,episodeId,current};
  }
  holdsTacticsDigest(){
    return this.tacticsDigestRetry?.current()||this.tacticsDigestFlush?.current()||false;
  }
  updateTacticsDigestRetry({requestId,role,threadId,turnId,phase,runRef,episodeId}={}){
    if(role!=='tactics'||!text(turnId))return;
    const scope=this.tacticsDigestScope();
    if(!scope.current()||scope.state.threadId!==threadId||
      (runRef!==undefined&&scope.runRef!==runRef)||(episodeId!==undefined&&scope.episodeId!==episodeId))return;
    let retry=this.tacticsDigestRetry;
    if(retry&&!retry.current()){this.tacticsDigestRetry=null;retry=null;}
    if(phase==='retrying'){
      if(scope.state.activeTurn!==turnId||!text(requestId))return;
      if(retry?.turnId!==turnId){
        retry={...scope,turnId,active:new Set(),aborted:new Set()};
        this.tacticsDigestRetry=retry;
        this.tacticsDigestRetryGeneration=(this.tacticsDigestRetryGeneration??0)+1;
      }
      retry.aborted.delete(requestId);
      retry.active.add(requestId);
      return;
    }
    if(retry?.turnId!==turnId)return;
    if(phase==='turn_cancelled'){
      this.tacticsDigestRetry=null;
      this.tacticsDigestFlush=null;
      return;
    }
    if(phase==='aborted'){
      if(retry.active.delete(requestId))retry.aborted.add(requestId);
      return;
    }
    if(phase==='sampling_ended'){
      const active=retry.active.delete(requestId),aborted=retry.aborted.delete(requestId);
      // An aborted WS request can fall back to an HTTP request with a new
      // identity. A different live request's success cannot retire that hold.
      if(!active&&!aborted&&text(requestId)&&!retry.active.size&&retry.aborted.size===1)retry.aborted.clear();
      if(retry.active.size||retry.aborted.size)return;
    }else if(phase!=='turn_ended')return;
    this.tacticsDigestRetry=null;
    this.queueTacticsDigest([],null,{flush:true});
  }
  queueTacticsDigest(messages,guard,{flush=false}={}){
    const scope=this.tacticsDigestScope(),{state,runRef}=scope;
    if(!state)return;
    if(flush&&this.tacticsDigest.runRef===runRef&&this.tacticsDigest.hasWorldBaseline)this.tacticsDigestFlush=scope;
    let due=false;
    try{
      if(!this.tacticsDigestRetry?.current()&&!this.tacticsDigestDelivery?.current()){
        const wait=state.tacticsWait;
        due=this.tacticsDigestFlush?.current()||
          (wait?.active&&!messages.length?wait.digestDue(this.tacticsDigest):
            Boolean(this.tacticsDigest.takeDigest({preview:true})));
      }
    }catch(error){this.publish('diagnostic',{type:'tactics_digest_failed',error:safeErrorMetadata(error)});}
    if(!due){
      if(messages.length)state.deliver(messages,{guard}).catch(()=>{});
      return;
    }
    const delivery={current:()=>scope.current()&&(!guard||guard())};
    this.tacticsDigestDelivery=delivery;
    const clear=()=>{if(this.tacticsDigestDelivery===delivery)this.tacticsDigestDelivery=null;};
    const appendTacticsDigest=()=>{
      if(this.tacticsDigestRetry?.current()||this.tacticsDigest.runRef!==runRef)return null;
      const flush=this.tacticsDigestFlush,force=flush?.current()===true;
      const retryGeneration=this.tacticsDigestRetryGeneration;
      try{
        const digest=this.tacticsDigest.takeDigest({actionSeq:this.actionSeq,force,includeUnchanged:force,stage:true});
        if(digest){
          const message={type:'information',run_ref:runRef??'not-connected',
            ...(scope.episodeId?{episode_id:scope.episodeId,goal_version:this.goalVersion}:{}),records:[
            ...(digest.knowledgeUpdates.length?[{source:'knowledge_updates',update:'append',
              result:{status:'available',source:'knowledge',entries:digest.knowledgeUpdates}}]:[]),
            ...(digest.result?[{source:'tactics_macro_digest',update:'replace',result:digest.result}]:[]),
          ]};
          return {message,current:()=>delivery.current()&&!this.tacticsDigestRetry?.current()&&
            this.tacticsDigestRetryGeneration===retryGeneration,commit:()=>{
            digest.commit();
            if(this.tacticsDigestFlush===flush)this.tacticsDigestFlush=null;
          }};
        }
      }catch(error){this.publish('diagnostic',{type:'tactics_digest_failed',error:safeErrorMetadata(error)});}
      if(this.tacticsDigestFlush===flush)this.tacticsDigestFlush=null;
      return null;
    };
    state.deliver(messages,{guard:delivery.current,appendTacticsDigest}).then(()=>{
      const needsFlush=this.tacticsDigestDelivery===delivery&&this.tacticsDigestFlush?.current();
      clear();
      if(needsFlush)this.queueTacticsDigest([],null);
    },clear);
  }
  fanout(value,operatorSink,{guard=null,ticketScope=null}={}){
    if(this.stopped)return Promise.reject(new Error('client stopped'));
    if(guard&&!guard())return Promise.resolve({status:'superseded'});
    const original=JSON.parse(value),messages=normalizeAttackLocationMessages(original);
    try{this.captureMissionObjectives(messages);}
    catch(error){this.publish('diagnostic',{type:'mission_objective_capture_failed',error:safeErrorMetadata(error)});}
    for(const message of original){const run=message.current_run_ref??message.run_ref;
      if(run&&run!==this.runRef){
        this.roles.tactics?.tacticsWait?.reset('run_changed');
        this.watch?.cancel('run_changed');
        if(this.runRef){this.observed.clear();this.plans.clear();this.knownFullyKnown.clear();}
        this.durableCatalog=null;this.durableCatalogByToken=new Map();this.learningSeenTokens=new Set();
        this.learningLegacyRows=new Map();this.learningTypeNames=new Map();this.runRef=run;
        this.noteRunStarted(run);
        if(this.session?.runRef&&run!==this.session.runRef){
          this.session.fault('current_game_run_changed').catch(error=>this.fatal(error));}}
      this.observePublic(message);}
    if(messages!==original&&!messages.length){
      this.record('public_information',{run_ref:this.runRef,messages:original}).catch(error=>this.fatal(error));
      return Promise.resolve({status:'filtered_onscreen_location'});
    }
    // Operator's driver alone resolves the Python delivery_ack. Visible rows
    // require a real app-server receipt. An intentionally muted batch instead
    // advances only the Host baseline. Other roles never enter this barrier.
    // Experience records are private notebooks: never leak one role's entries
    // into another role's filtered batch.
    const filterMessages=(role,sources=null,batch=messages)=>{
      let filtered=false;const selected=[];
      for(const message of batch){
        if(!Array.isArray(message.records)){selected.push(message);continue;}
        const records=[];let changed=false;
        for(const record of message.records){
          const kept=filterExperienceRecordForRole(record,role);
          if(!kept||(sources&&!sources.includes(kept.source))){changed=true;filtered=true;continue;}
          if(kept!==record&&kept.result?.entries?.length!==record.result?.entries?.length){changed=true;filtered=true;}
          records.push(kept);
        }
        if(!changed)selected.push(message);
        else if(records.length)selected.push({...message,records});
      }
      return {messages:selected.filter(message=>!sources||!Array.isArray(message.records)||message.records.length),filtered};
    };
    const operator=filterMessages('operator');
    // A batch containing only another role's experience records is not an
    // operator delivery. Resolve a normal filtered receipt so the host sends
    // its delivery_ack instead of waiting forever.
    const operatorInput=ticketScope?encodeInformationInput(scopeSelectionTickets(operator.messages,ticketScope)):
      operator.filtered||messages!==original?encodeInformationInput(operator.messages):value;
    const receipt=operator.messages.length?operatorSink(operatorInput):
      Promise.resolve({status:'filtered_for_other_role'});
    // Tactics receives the discrete narrative/research/nuclear/alert sources
    // immediately. Raw world snapshots are consumed by the host-side digest
    // below instead of being pasted into the Tactics context on every 2s
    // observation scan. Routine production/building/unit completion and HUD
    // notification kinds are filtered from the immediate batch, and knowledge
    // notices ride the next emitted digest. The digest still consumes the
    // original unfiltered batch below.
    const immediate=messages===original?messages:normalizeAttackLocationMessages(original,{tacticsImmediate:true});
    const tactics=filterEventKinds(filterMessages('tactics',TACTICS_IMMEDIATE_SOURCES,immediate).messages,
      (kind,event,message)=>isAttackLocationAlert(event)?
        message.historical!==true&&message.replayed!==true&&
          (!message.run_ref||message.run_ref===this.runRef):!TACTICS_IMMEDIATE_DROPPED_EVENT_KINDS.has(kind),
      event=>isAttackLocationAlert(event)?tacticsAttackLocation(event):event);
    try{
      this.tacticsDigest.consume(messages,{runRef:this.runRef??null});
      this.roles.tactics?.tacticsWait?.observe(messages);
    }catch(error){this.publish('diagnostic',{type:'tactics_digest_failed',error:safeErrorMetadata(error)});}
    this.queueTacticsDigest(tactics,guard);
    const interaction=filterEventKinds(filterMessages('interaction',INTERACTION_ALLOWED_SOURCES).messages,
      kind=>INTERACTION_EVENT_KINDS.has(kind));
    if(interaction.length)this.roles.interaction?.deliver(interaction,{guard}).catch(()=>{});
    this.record('public_information',{run_ref:this.runRef,messages:original}).catch(error=>this.fatal(error));
    return receipt;
  }
  observePublic(message){
    for(const record of message.records??[])this.scanPublic(record.result);
  }
  scanPublic(value){
    if(!value||typeof value!=='object')return;
    if(typeof value.type_token==='string'){
      const token=value.type_token,prev=this.observed.get(token);
      const next={...clone(value),token};
      if(Object.hasOwn(value,'fully_known')){
        if(value.fully_known===true)this.knownFullyKnown.add(token);
        else this.knownFullyKnown.delete(token);
      }else{
        // A lightweight own_units/observe_view row may omit the marker. Keep a
        // previous confirmation only for the same owner and unchanged grade.
        const sameOwner=!prev?.owner_token||!value.owner_token||prev.owner_token===value.owner_token;
        const sameGrade=['armor_upgrade','ground_attack_upgrade','air_attack_upgrade'].every(key=>
          prev?.[key]===undefined||value[key]===undefined||prev[key]===value[key]);
        if(prev?.fully_known===true&&sameOwner&&sameGrade)next.fully_known=true;
        else if(!sameOwner||!sameGrade)this.knownFullyKnown.delete(token);
      }
      this.observed.set(token,next);
    }
    if(typeof value.token==='string'&&value.fully_known===true&&this.observed.get(value.token)?.fully_known!==false)
      this.knownFullyKnown.add(value.token);
    for(const child of Object.values(value))if(child&&typeof child==='object')this.scanPublic(child);
  }
  async loadDurableCatalog({refresh=false}={}){
    if(!refresh&&Array.isArray(this.durableCatalog))return this.durableCatalog;
    let entries=[];
    try{
      const response=await this.operator?.transport?.request({op:'client_learning_catalog',args:{}});
      const result=response?.result;
      if(result?.status==='ok'&&Array.isArray(result.entries))entries=result.entries;
    }catch{}
    this.durableCatalog=entries;this.durableCatalogByToken=new Map();
    for(const entry of entries)if(entry&&typeof entry.token==='string')this.durableCatalogByToken.set(entry.token,entry);
    return this.durableCatalog;
  }
  async learningList({cursor,limit=32,durable=false}={}){
    if(!this.operator?.transport)return {status:'unavailable',reason:'game_not_connected',entries:[]};
    if(!Number.isInteger(limit)||limit<1||limit>64||cursor!==undefined&&typeof cursor!=='string')return rejected('invalid_learning_page');
    if(cursor&&this.learningPageRun!==this.runRef)return rejected('learning_snapshot_changed_refresh');
    if(!cursor){
      this.learningPageRun=this.runRef;this.learningSeenTokens=new Set();this.learningLegacyRows=new Map();
      this.learningTypeNames=new Map();
      if(durable)await this.loadDurableCatalog({refresh:true});
    }else if(durable&&this.durableCatalog===null)await this.loadDurableCatalog({refresh:false});
    for(const value of this.operator.informationState.states.values())this.scanPublic(value);
    const observed=[...this.observed.values()],entries=[];
    const typeRowsByName=new Map(),emittedByToken=new Map();
    const indexTypeRow=row=>{
      if(typeof row?.token!=='string'||!row.token.startsWith('type:'))return;
      const key=learningNameKey(row);
      if(!key)return;
      if(!typeRowsByName.has(key))typeRowsByName.set(key,row);
      if(!this.learningTypeNames.has(key))this.learningTypeNames.set(key,row.token);
    };
    for(const row of observed)indexTypeRow(row);
    if(durable&&Array.isArray(this.durableCatalog))for(const entry of this.durableCatalog)indexTypeRow(entry);
    const applyPendingLearningFields=entry=>{
      const key=learningNameKey(entry),pending=key?this.learningLegacyRows.get(key):null;
      if(pending)mergeLearningFields(entry,pending);
      return entry;
    };
    const acceptLegacyRow=row=>{
      if(typeof row?.token!=='string'||!row.token.startsWith('name:'))return true;
      const key=learningNameKey(row),target=key?typeRowsByName.get(key):null;
      const knownTypeToken=key?this.learningTypeNames.get(key):null;
      if(!target&&!knownTypeToken)return true;
      const pending=this.learningLegacyRows.get(key)??{};
      mergeLearningFields(pending,row);
      this.learningLegacyRows.set(key,pending);
      const emitted=target?emittedByToken.get(target.token):null;
      if(emitted)mergeLearningFields(emitted,pending);
      return false;
    };
    const pushLearningEntry=entry=>{
      applyPendingLearningFields(entry);
      entries.push(entry);
      if(typeof entry?.token==='string')emittedByToken.set(entry.token,entry);
      indexTypeRow(entry);
      return entry;
    };
    const finalizeLearningEntries=()=>{
      if(!entries.some(entry=>typeof entry?.token==='string'&&entry.token.startsWith('name:')))return entries;
      const kept=[];
      for(const entry of entries){
        if(typeof entry?.token==='string'&&entry.token.startsWith('name:')){
          const key=learningNameKey(entry),target=key?typeRowsByName.get(key):null;
          const knownTypeToken=key?this.learningTypeNames.get(key):null;
          if(target||knownTypeToken){
            const emitted=target?emittedByToken.get(target.token):null;
            if(emitted)mergeLearningFields(emitted,entry);
            else if(key){
              const pending=this.learningLegacyRows.get(key)??{};
              mergeLearningFields(pending,entry);
              this.learningLegacyRows.set(key,pending);
            }
            continue;
          }
        }
        kept.push(entry);
      }
      if(kept.length!==entries.length){entries.length=0;entries.push(...kept);}
      return entries;
    };
    let index=0,knowledgeCursor,durableIndex=null;
    if(cursor){const match=/^observed:(\d+)$/.exec(cursor);
      if(match)index=Number(match[1]);
      else if(cursor.startsWith('knowledge:')){index=observed.length;try{knowledgeCursor=Buffer.from(cursor.slice(10),'base64url').toString('utf8');}catch{return rejected('invalid_learning_cursor');}}
      else if(durable){const durableMatch=/^durable:(\d+)$/.exec(cursor);
        if(!durableMatch)return rejected('invalid_learning_cursor');
        durableIndex=Number(durableMatch[1]);
        if(!Number.isSafeInteger(durableIndex)||durableIndex<0)return rejected('invalid_learning_cursor');
        index=observed.length;}
      else return rejected('invalid_learning_cursor');}
    if(!Number.isSafeInteger(index)||index>observed.length)return rejected('learning_snapshot_changed_refresh');
    const durableTail=start=>{
      const catalog=Array.isArray(this.durableCatalog)?this.durableCatalog:[];
      let position=Number.isSafeInteger(start)?start:0;
      while(position<catalog.length&&entries.length<limit){
        const entry=catalog[position++];
        if(!entry?.token||this.observed.has(entry.token)||this.learningSeenTokens.has(entry.token))continue;
        if(!acceptLegacyRow(entry)){this.learningSeenTokens.add(entry.token);continue;}
        const fullyKnown=entry.learning_status==='fully_known'||entry.fully_known===true;
        pushLearningEntry({token:entry.token,name:entry.name,learning_status:fullyKnown?'fully_known':'partial_learned',
          durable:true,...(entry.learned_summary?{learned_summary:entry.learned_summary}:{}),
          ...(fullyKnown?{fully_known:true}:{})});
        this.learningSeenTokens.add(entry.token);
      }
      let more=false;
      for(let rest=position;rest<catalog.length;rest++){const entry=catalog[rest];
        if(entry?.token&&!this.observed.has(entry.token)&&!this.learningSeenTokens.has(entry.token)){more=true;break;}}
      return {status:'ok',entries:finalizeLearningEntries(),has_more:more,next_cursor:more?'durable:'+position:null};
    };
    if(durableIndex!==null)return durableTail(durableIndex);
    while(index<observed.length&&entries.length<limit){const row=observed[index++];
      if(!acceptLegacyRow(row)){this.learningSeenTokens.add(row.token);continue;}
      const durableRow=durable?this.durableCatalogByToken.get(row.token):null;
      let learningStatus='not_confirmed_learned';
      if(row.fully_known===false)learningStatus='not_confirmed_learned';
      else if(row.fully_known===true||(row.fully_known===undefined&&this.knownFullyKnown.has(row.token)))learningStatus='fully_known';
      else if(durableRow&&(durableRow.learning_status==='fully_known'||durableRow.fully_known===true))learningStatus='fully_known';
      else if(durableRow)learningStatus='partial_learned';
      pushLearningEntry({...row,learning_status:learningStatus,...(durableRow?{durable:true}:{}),
        ...(durableRow?.learned_summary?{learned_summary:durableRow.learned_summary}:{})});
      this.learningSeenTokens.add(row.token);}
    if(index<observed.length)return {status:'ok',entries:finalizeLearningEntries(),next_cursor:'observed:'+index,has_more:true};
    if(entries.length===limit)return {status:'ok',entries:finalizeLearningEntries(),next_cursor:'knowledge:',has_more:true};
    const response=await this.operator.transport.request({op:'reference_read',args:{source:'knowledge',limit:limit-entries.length,
      ...(knowledgeCursor?{cursor:knowledgeCursor}:{})}});
    const result=response.result;if(result?.status!=='ok')return result;
    const knowledgeRows=Array.isArray(result.entries)?result.entries:[];
    // Index this page's type rows before its legacy name rows so either order in
    // the underlying reference page dedupes to one GUI row.
    for(const row of knowledgeRows){
      if(typeof row?.token!=='string'||this.observed.has(row.token)||row.token.startsWith('name:'))continue;
      indexTypeRow(row);
    }
    for(const row of knowledgeRows){
      if(typeof row?.token!=='string'||this.observed.has(row.token))continue;
      if(!acceptLegacyRow(row)){this.learningSeenTokens.add(row.token);continue;}
      const durableRow=durable?this.durableCatalogByToken.get(row.token):null;
      let learningStatus='recorded_fields';
      if(row.fully_known===true||durableRow?.learning_status==='fully_known'||durableRow?.fully_known===true){
        learningStatus='fully_known';
        if(row.fully_known===true)this.knownFullyKnown.add(row.token);
      }else if(durableRow)learningStatus='partial_learned';
      pushLearningEntry({...row,learning_status:learningStatus,...(durableRow?{durable:true}:{}),
        ...(durableRow?.learned_summary?{learned_summary:durableRow.learned_summary}:{})});
      this.learningSeenTokens.add(row.token);}
    if(durable&&!result.next_cursor)return durableTail(0);
    return {status:'ok',entries:finalizeLearningEntries(),has_more:!!result.next_cursor,
      next_cursor:result.next_cursor?'knowledge:'+Buffer.from(result.next_cursor).toString('base64url'):null};
  }
  async learningDetail({token,durable=false}={}){
    if(!text(token)||!this.operator?.transport)return {status:'unavailable',reason:'game_not_connected'};
    const result=(await this.operator.transport.request({op:'reference_read',args:{source:'knowledge',token}})).result;
    if(result?.status==='ok'&&this.observed.get(token)?.fully_known!==false){
      const sources=result.entry?.sources;
      if(sources&&typeof sources==='object'&&Object.values(sources).some(source=>source?.facts?.fully_known===true))
        this.knownFullyKnown.add(token);
    }
    const observed=this.observed.get(token);
    const durableDetail=async()=>{
      try{return (await this.operator.transport.request({op:'client_learning_detail',args:{token}})).result??null;}
      catch{return null;}
    };
    if(durable===true){
      if(result?.status==='not_learned'){
        const detail=await durableDetail();
        if(detail?.status==='ok'){
          if(detail.fully_known===true&&this.observed.get(token)?.fully_known!==false)this.knownFullyKnown.add(token);
          return detail;
        }
      }
      if(result?.status==='ok'&&(this.durableCatalogByToken.has(token)||token.startsWith('type:'))){
        const detail=await durableDetail();
        if(detail?.status==='ok')return {...result,durable_knowledge:detail.learned,
          durable_learning_status:detail.learning_status};
      }
    }
    return observed?{...result,last_public_observation:clone(observed)}:result;
  }
  async offlineExperience(role,args,{finalize=null}={}){
    // Snapshot the mode synchronously: a queued CLI call must use the mode that
    // was committed when the caller enqueued it, not a later UI switch.
    const knowledgeMode=finalize?.knowledge_mode??this.knowledgeMode;
    const completedOrigin=text(args.run_ref)&&args.run_ref===this.lastCompletedRunRef?this.lastCompletedRunOrigin:null;
    const effectiveRunRef=finalize?.origin??completedOrigin??(this.session?.episodeId?'pregame:'+this.session.episodeId:'offline');
    const sharedDir=finalize?.shared_dir??this.sharedExperienceDir??join(gameStateRoot(this.root),'knowledge','experience');
    const stdinArgs={...args,role};
    if(args.operation!=='list')stdinArgs.run_ref=effectiveRunRef;
    const run=this.offlineExperienceTail.then(async()=>{
      try{
        if(finalize&&this.stopped)return rejected('stale_experience_review');
        const runner=this.offlineExperienceRunner;
        if(runner){
          const result=await runner({role,args:stdinArgs,root:this.root,sharedExperienceDir:sharedDir,
            knowledgeMode,runRef:effectiveRunRef,timeoutMs:OFFLINE_EXPERIENCE_TIMEOUT_MS});
          return result!==null&&typeof result==='object'&&!Array.isArray(result)?result:offlineExperienceUnavailable();
        }
        const python=await gamePython(this.root,this.pythonExecutable);
        if(finalize&&this.stopped)return rejected('stale_experience_review');
        return await runOfflineExperienceCli({python,script:join(this.root,'tools','role_experience_cli.py'),
          role,knowledgeMode,runRef:effectiveRunRef,sharedExperienceDir:sharedDir,args:stdinArgs});
      }catch{return finalize?{...offlineExperienceUnavailable(),outcome_unknown:true}:offlineExperienceUnavailable();}
    });
    this.offlineExperienceTail=run.then(()=>{},()=>{});
    return run;
  }
  retiredEpisodeNotesCurrent(notes){
    const episode=this.session?.episodeId,transport=this.operator?.transport;
    return !!notes&&this.retiredEpisodeNotes===notes&&!this.stopped&&this.session===notes.session&&
      !this.session.stopped&&text(episode)&&(episode===notes.sourceEpisode||episode===notes.replacementEpisode)&&
      (!transport||transport===notes.transport||!text(this.runRef))&&(!this.runRef||this.runRef===notes.runRef)&&
      (notes.retiring||!this.connected)&&
      this.knowledgeMode===notes.knowledgeMode;
  }
  readRetiredEpisodeNotes(notes,role,args){
    const current=()=>this.retiredEpisodeNotesCurrent(notes);
    const run=notes.tail.then(async()=>{
      if(!current())return rejected('stale_episode_notes_handoff');
      const {runRoot,runRef,knowledgeMode,sharedExperienceDir}=notes;
      const options={role,runRef,knowledgeMode,sharedExperienceDir,args:{...args,role}};
      let result;
      try{
        if(this.offlineExperienceRunner){
          result=await this.offlineExperienceRunner({...options,root:this.root,runRoot,timeoutMs:OFFLINE_EXPERIENCE_TIMEOUT_MS});
        }else{
          const python=await gamePython(this.root,this.pythonExecutable);
          if(!current())return rejected('stale_episode_notes_handoff');
          result=await runOfflineExperienceCli({...options,python,script:join(import.meta.dirname,'retired_episode_notes.py'),
            helperArgs:['--api-root',this.root,'--run-root',runRoot]});
        }
      }catch{return current()?offlineExperienceUnavailable():rejected('stale_episode_notes_handoff');}
      if(!current())return rejected('stale_episode_notes_handoff');
      return plainObject(result)?result:offlineExperienceUnavailable();
    });
    // Replacement startup waits only on the ordinary offline writer queue.
    notes.tail=run.then(()=>{},()=>{});
    return run;
  }
  // The trusted coordinator owns both notebook roots. A role supplies only
  // search terms, not paths, identities or game authority.
  notebookContext(role,finalize=null){
    const retired=!finalize&&this.retiredEpisodeNotesCurrent(this.retiredEpisodeNotes)
      ?this.retiredEpisodeNotes:null;
    const live=!finalize&&this.connected;
    const prep=live?this.nativeGamePreparation:null;
    const mode=finalize?.knowledge_mode??retired?.knowledgeMode??this.knowledgeMode;
    const directory=()=>finalize?.shared_dir??retired?.sharedExperienceDir??prep?.sharedExperienceDir??
      this.sharedExperienceDir??join(gameStateRoot(this.root),'knowledge','experience');
    const dir=directory(),runRoot=retired?.runRoot??prep?.runRoot??null;
    const epoch=this.notebookEpoch[role], thread=this.roles[role], threadId=thread?.threadId, session=this.session;
    const episode=session?.episodeId, run=this.runRef, transport=this.operator?.transport;
    const generation=session?.generation;
    const current=()=>!this.stopped&&this.roles[role]===thread&&thread?.threadId===threadId&&this.notebookEpoch[role]===epoch&&
      this.knowledgeMode===mode&&directory()===dir&&session===this.session&&session?.episodeId===episode&&
      session?.generation===generation&&this.runRef===run&&this.operator?.transport===transport&&
      (finalize?finalize.status==='running'&&this.experienceFinalizeEpisode(finalize)&&
        !finalize.roles[role].done:
        retired?retired.runRoot===runRoot&&this.retiredEpisodeNotesCurrent(retired):live===this.connected&&
          (!live||this.nativeGamePreparation===prep&&prep?.runRoot===runRoot));
    return {current,binding:{role,knowledge_mode:mode,run_root:runRoot,
      episode_id:episode??null,generation:generation??null,
      shared_experience_dir:mode==='official_standard'?dir:null}};
  }
  invalidateNotebook(role,forget=false){
    this.notebookEpoch[role]=(this.notebookEpoch[role]??0)+1;
    this.notebooks.invalidate(role,{forget});
  }
  async warmNotebook(role){
    if(this.stopped)return;
    try{
      const {current,binding}=this.notebookContext(role);
      if(binding.knowledge_mode==='isolated_scope'&&!binding.run_root)return;
      const python=await gamePython(this.root,this.pythonExecutable);
      if(current())this.notebooks.warm({...binding,python});
    }catch{} // Cold/unavailable retrieval never gates role startup or raw reads.
  }
  async retrieveNotebook(role,args,finalize){
    const {current,binding}=this.notebookContext(role,finalize);
    const {run_ref,...request}=args;
    if(run_ref!=null&&(!text(run_ref)||run_ref!==(finalize?.run_ref??this.runRef)))
      return rejected('stale_experience_run');
    if(!current())return rejected('stale_notebook_context');
    try{
      const python=await gamePython(this.root,this.pythonExecutable);
      if(!current())return rejected('stale_notebook_context');
      const result=await this.notebooks.read({...binding,python},request,current);
      return current()?result:rejected('stale_notebook_context');
    }catch{return current()?{status:'unavailable',reason:'notebook_reader_unavailable',
      fallback:'list',automatic_retry:false}:rejected('stale_notebook_context');}
  }
  async experience(role,args,{finalize=null,ordinaryGuard=null}={}){
    if(!ROLES.includes(role)||!plainObject(args))
      return rejected('invalid_role_experience_arguments');
    const operation=args.operation;
    if(ragRead(operation))return this.retrieveNotebook(role,args,finalize);
    const explicitRunRef=text(args.run_ref)?args.run_ref:null;
    const sentinelRunRef=explicitRunRef==='not-connected'||explicitRunRef==='offline'||
      (typeof explicitRunRef==='string'&&explicitRunRef.startsWith('pregame:'));
    const terminalGlobalWrite=args.scope==='global'&&['record','revise','delete'].includes(operation);
    const globalEligible=(operation==='list'&&args.scope!=='episode')||
      (operation==='record'&&args.scope==='global')||
      (['revise','refute','delete'].includes(operation)&&args.scope!=='episode');
    if(finalize&&(!this.experienceFinalizeEpisode(finalize)||finalize.transport!==this.operator?.transport))
      return this.offlineExperience(role,args,{finalize});
    const retiredNotes=this.retiredEpisodeNotes;
    if(!finalize&&operation==='list'&&(args.scope==null||['all','episode'].includes(args.scope))&&
      this.retiredEpisodeNotesCurrent(retiredNotes))return this.readRetiredEpisodeNotes(retiredNotes,role,args);
    // A new run invalidates the completed-run grace immediately, even when a
    // caller assigns runRef directly (tests and host recovery both do).
    if(text(this.runRef)&&(this.lastCompletedRunRef&&this.lastCompletedRunRef!==this.runRef||
      this.terminalRunRef&&this.terminalRunRef!==this.runRef)){
      this.terminalRunRef=null;this.lastCompletedRunRef=null;this.lastCompletedRunOrigin=null;
    }
    if(this.connected){
      let effectiveArgs=args;
      if(operation!=='list'){
        if(explicitRunRef){
          // An explicitly stale run is never silently rebound. This is the
          // anti-cross-run boundary even while a live worker is attached.
          if(explicitRunRef!==this.runRef)
            return {...rejected('stale_experience_run'),
              detail:'Connected game requires the current run_ref for experience mutations.'};
        }else{
          if(!text(this.runRef))
            return {...rejected('stale_experience_run'),
              detail:'Connected game requires an experience run_ref.'};
          // Omitting run_ref is normal model behavior; the host supplies the
          // exact current binding that the downstream worker receives.
          effectiveArgs={...args,run_ref:this.runRef};
        }
      }
      const transport=this.operator.transport;
      let result;
      try{
        result=(await transport.request({op:'role_experience',args:{...effectiveArgs,role}},
          finalize?{guard:()=>!this.stopped}:ordinaryGuard?{guard:ordinaryGuard}:undefined)).result;
      }catch(error){
        if(!finalize)throw error;
        return {status:'unavailable',reason:'experience_result_unconfirmed',outcome_unknown:true};
      }
      // A host menu suspend or a finished victory runtime can close the worker
      // while global notes remain legally readable/writable. Fall back only for
      // global-eligible calls; episode-scoped work still needs the live worker.
      if(globalEligible&&result?.status==='unavailable'&&
          (result.reason==='session_closed'||result.reason==='runtime_stopped')){
        if(ordinaryGuard&&!ordinaryGuard())return rejected('stale_experience_turn');
        return this.offlineExperience(role,effectiveArgs,{finalize});
      }
      return result;
    }
    if(this.stopped&&operation!=='list')return {status:'unavailable',reason:'game_not_connected'};
    if(finalize)return this.offlineExperience(role,args,{finalize});
    const boundToNewerRun=text(this.runRef)&&explicitRunRef&&explicitRunRef!==this.runRef;
    if(operation!=='list'&&explicitRunRef&&!sentinelRunRef&&
      (boundToNewerRun||!(terminalGlobalWrite&&explicitRunRef===this.lastCompletedRunRef)))
      return {...rejected('stale_experience_run'),
        detail:'Game is not connected; omit run_ref or use the most recently completed run for global notes.'};
    // Episode/promote/isolated-scope policy belongs to the one validated CLI
    // path. The host only binds identity and the current run; the CLI rejects
    // writes that require a connected game without touching global storage.
    return this.offlineExperience(role,args);
  }
  publicExperienceFinalize(finalize=this.experienceFinalize){
    if(!finalize)return null;
    return {
      phase:'experience_finalize',status:finalize.status,outcome:finalize.outcome,
      run_ref:finalize.run_ref,episode_id:finalize.episode_id,review_id:finalize.review_id,
      started_at_ms:finalize.started_at_ms??null,completed_at_ms:finalize.completed_at_ms??null,
      timed_out:finalize.timed_out===true,
      all_completed:finalize.all_completed===true,
      partial:finalize.status==='completed'&&finalize.all_completed!==true,
      pending_writes:Object.values(finalize.roles).reduce((count,entry)=>count+entry.pending,0),
      first_message_sent:finalize.first_message_sent===true,
      second_message_sent:finalize.second_message_sent===true,
      roles:Object.fromEntries(Object.entries(finalize.roles).map(([role,entry])=>[role,{
        status:entry.status,done:entry.done===true,turn_status:entry.turn_status??null,
        written:entry.written,failed_writes:entry.failed,unknown_writes:entry.unknown,
        ...(entry.reason?{reason:entry.reason}:{}),
      }])),
    };
  }
  // Terminal experience is a host-owned phase. It is deliberately separate from
  // the session phase because defeat recovery and victory navigation must keep
  // their existing state machines. run_ref can repeat across distinct episodes.
  experienceFinalizeEpisode(finalize){
    return (!this.session||this.session.episodeId===finalize.episode_id)&&
      (!text(this.runRef)||this.runRef===finalize.run_ref);
  }
  startExperienceFinalize(signal={}){
    if(this.stopped)return null;
    const outcome=signal.outcome;
    if(!['victory','defeat'].includes(outcome))return null;
    const runRef=text(signal.run_ref)?signal.run_ref.trim():
      text(signal.runRef)?signal.runRef.trim():this.runRef;
    const episodeId=signal.episode_id??signal.episodeId??this.session?.episodeId;
    if(!text(runRef)||!text(episodeId)||this.session&&episodeId!==this.session.episodeId||
      text(this.runRef)&&runRef!==this.runRef)return null;
    const key=JSON.stringify([episodeId,runRef,outcome]);
    if(this.experienceFinalizes.has(key))return this.experienceFinalizes.get(key);
    const startedAt=Date.now();
    const finalize={
      key,phase:'experience_finalize',status:'running',outcome,run_ref:runRef,
      episode_id:episodeId,review_id:text(signal.review_id)?signal.review_id:randomUUID(),
      origin:`terminal:${episodeId}:${runRef}`,
      transport:this.operator?.transport,knowledge_mode:this.knowledgeMode,
      shared_dir:this.sharedExperienceDir??this.nativeGamePreparation?.sharedExperienceDir??null,
      started_at_ms:startedAt,
      completed_at_ms:null,timed_out:false,all_completed:false,
      reason:null,resolveDone:null,first_message:null,first_message_sent:false,
      second_message:null,second_message_sent:false,
      roles:Object.fromEntries(['interaction','tactics','operator'].map(role=>[role,{
        status:'pending',done:false,thread_id:this.roles[role]?.threadId??null,
        expected_turn_id:null,accepted_turn_id:null,turns:new Map(),input_submitted:false,
        turn_status:null,reason:null,pending:0,written:0,failed:0,unknown:0,
      }])),
    };
    finalize.done=new Promise(resolveDone=>{finalize.resolveDone=resolveDone;});
    this.experienceFinalize=finalize;
    this.experienceFinalizes.set(key,finalize);
    while(this.experienceFinalizes.size>128){
      const obsolete=[...this.experienceFinalizes.values()].find(old=>
        old.episode_id!==episodeId&&old.status==='completed');
      if(!obsolete)break;
      this.experienceFinalizes.delete(obsolete.key);
    }
    // The player warning is host-owned and must not wait for a model turn.
    // Publishing here also means duplicate (run_ref, outcome) signals return
    // above and can never duplicate this notice.
    const first=[['已确认本局{outcome}。三个角色正在后台复盘并保存可复用经验，请暂勿关闭软件或游戏，结果确认后会再次通知。',
      {outcome:outcome==='victory'?'胜利':'失败'}]];
    finalize.first_message=reviewText(first);
    this.publishPlayerNotice('experience_finalize_started',finalize.first_message,first);
    finalize.first_message_sent=true;
    this.record('experience_finalize_started',{outcome,run_ref:runRef,
      episode_id:finalize.episode_id,review_id:finalize.review_id,first_message_sent:true,
      roles:['interaction','tactics','operator']})
      .catch(error=>this.publish('diagnostic',{type:'experience_finalize_record_failed',
        error:safeErrorMetadata(error)}));
    this.publish('status',{phase:'experience_finalize_started',outcome,run_ref:runRef,
      experience_finalize:this.publicExperienceFinalize(finalize)});
    if(this.stopped||finalize.status!=='running')return finalize;
    for(const role of ['interaction','tactics','operator'])
      this.deliverExperienceFinalizeReview(finalize,role);
    return finalize;
  }
  experienceFinalizeOutcome(signal={}){return this.startExperienceFinalize(signal);}
  finalizePlayerParts(finalize){
    const roles=Object.values(finalize.roles);
    const written=roles.reduce((count,entry)=>count+entry.written,0);
    const failed=roles.reduce((count,entry)=>count+entry.failed,0);
    const unknown=roles.reduce((count,entry)=>count+entry.unknown,0);
    const current=this.experienceFinalizeEpisode(finalize);
    const otherReviewOpen=[...this.experienceFinalizes.values()].some(review=>
      review!==finalize&&review.status==='running');
    const inTransition=this.session?.defeatRecovery||
      ['ending_episode','navigating','loading','binding','handoff_ready','playing'].includes(this.session?.phase);
    const safeToClose=current&&!inTransition&&unknown===0&&this.terminalExperienceWrites.size===0&&!otherReviewOpen;
    const parts=current?[['本局']]:[['前一局（{outcome}，{episode}）',
      {outcome:finalize.outcome==='victory'?'胜利':'失败',episode:finalize.episode_id}]];
    const ready=finalize.outcome==='victory'&&current&&finalize.all_completed&&
      this.session?.status?.().next_mission_ready===true;
    const closeNotice=ready?(safeToClose?'现在可以安全关闭，或进入下一关。':'现在可以进入下一关。'):
      safeToClose?'现在可以安全关闭。':'';
    if(finalize.all_completed){
      parts.push(written?['复盘已完成，确认保存 {written} 项经验变更。',{written}]:['复盘已完成，没有新增或修改经验。']);
    }else{
      parts.push(['复盘仅部分完成，确认保存 {written} 项经验变更。',{written}]);
      if(failed)parts.push(['{failed} 项写入失败。',{failed}]);
      if(unknown)parts.push(['{unknown} 项写入结果未确认。',{unknown}]);
      for(const [role,entry] of Object.entries(finalize.roles)){
        parts.push(['{role}{status}，已保存 {written} 项。',{
          role:reviewRole[role],status:reviewStatus[entry.status],written:entry.written}]);
        if(entry.missingWrites)parts.push(['有 {missing} 项因缺少复盘编号未保存，尚无补交成功回执。',{missing:entry.missingWrites}]);
        if(entry.reason&&entry.reason!=='review_id_missing'&&entry.status!=='interrupted')
          parts.push(['{problem}。',{problem:reviewProblem[entry.reason]??'复盘请求未能送达'}]);
      }
    }
    if(closeNotice)parts.push([closeNotice]);
    return parts;
  }
  experienceFinalizeReviewMessage(finalize,role){
    const roleLabel={interaction:'战役与剧情',tactics:'关键战术',operator:'关键微操与操作'}[role];
    const writing=role==='interaction'
      ? '每次剧情观察单独保留完整原文、说话人、标点、场景和时间。重开或不同场景中重复出现的台词也要逐字保留。只补检索标签时正文不变。不要合并、删改原文或用转述代替。后续背景、玩家讨论和推断另记。'
      : '全局经验默认用紧凑的自解释键值写清条件、做法、结果、例外和把握程度。保留英文专名、按钮、槽位、API 字段、状态码、关键测量及反例，补检索标签。已有同一结论用 revise 写完整新版本，反证用 refute。单局坐标、进度和流水账留在局内。';
    return {type:'host_experience_finalize',phase:'experience_finalize',status:'started',
      outcome:finalize.outcome,run_ref:finalize.run_ref,episode_id:finalize.episode_id,review_id:finalize.review_id,
      actions_frozen:true,historical:true,
      review_scope:'global',scope:'global',read_only_review:true,
      ...(role==='interaction'?{host_player_notice_sent:true,host_notice_source:'experience_finalize_started'}:{}),
      instruction:`终局 ${finalize.outcome} 已确认。只复盘本局${roleLabel}经验。每次调用 scapi_experience 都要传本消息的 review_id 及 scope: "global"，run_ref 可省略。若刚收到 experience_review_id_required，原请求未写入。要补交就在本回合原样保留 operation、entry_id、content（原来省略的仍省略），加上本编号和全局范围再提交。另写一条不能补交原请求。结果未知时禁止重发。先按主题 search，用 get 核对全文和必要的历史。${writing}写入后查看工具回执。没有可复用变更就结束本回合。actions_frozen=true，禁止任何局内动作及继续旧计划。收到过期回执应结束复盘。玩家状态由 Host 通知。`};
  }
  deliverExperienceFinalizeReview(finalize,role){
    const entry=finalize?.roles?.[role];
    if(!entry||entry.done||finalize.status!=='running')return;
    const state=this.roles?.[role];
    if(!state?.threadId||state.failed||['unavailable','stopped'].includes(state.phase)){
      this.terminalExperienceRole(finalize,role,'unavailable','role_unavailable');
      return;
    }
    entry.status='delivering';
    const current=()=>!this.stopped&&this.roles[role]===state&&state.threadId===entry.thread_id&&
      this.bindings.get(entry.thread_id)===role&&finalize.status==='running'&&!entry.done;
    let task;
    try{
      task=Promise.resolve(this.deliverRole(role,[this.experienceFinalizeReviewMessage(finalize,role)],{guard:current}));
    }catch(error){
      this.terminalExperienceRole(finalize,role,'unavailable',error?.message??'review_delivery_failed');
      return;
    }
    task.then(receipt=>{
      if(this.stopped||finalize.status!=='running'||entry.done)return;
      const turnId=entry.accepted_turn_id??receipt?.turnId??receipt?.turn?.id;
      if(!current()||!text(turnId)){
        this.terminalExperienceRole(finalize,role,'unavailable','review_delivery_superseded');
        return;
      }
      entry.expected_turn_id=turnId;
      this.markExperienceReviewTurn(entry.thread_id,turnId,finalize.episode_id);
      entry.status='waiting_turn';
      this.record('experience_finalize_review_delivered',{role,outcome:finalize.outcome,
        run_ref:finalize.run_ref,episode_id:finalize.episode_id,review_id:finalize.review_id,turn_id:turnId})
        .catch(error=>this.publish('diagnostic',{type:'experience_finalize_record_failed',
          error:safeErrorMetadata(error)}));
      this.settleExperienceReviewTurn(finalize,role);
    },error=>{
      if(this.stopped||entry.done||finalize.status!=='running')return;
      this.terminalExperienceRole(finalize,role,'unavailable',error?.message??'review_delivery_failed');
    });
  }
  reportReviewProblem(finalize,role,problem){
    const entry=finalize.roles[role];
    if(this.stopped||finalize.status!=='running'||entry.reportedProblem===problem)return;
    entry.reportedProblem=problem;
    const current=this.experienceFinalizeEpisode(finalize);
    const parts=[['{where}{role}{status}。{problem}。',{where:current?'本局':'前一局',role:reviewRole[role],
      status:reviewStatus[entry.status]??'复盘遇到问题',problem}]];
    const waiting=this.otherReviewers(finalize,role);
    if(waiting){
      parts.push(['{waiting}仍在复盘。',{waiting}]);
      if(current&&finalize.outcome==='victory'&&this.session?.phase!=='ending_episode')
        parts.push(['此时接管可能中断复盘。']);
    }
    this.publishPlayerNotice('experience_finalize_error',reviewText(parts),parts);
  }
  otherReviewers(finalize,role){
    return Object.entries(finalize.roles).filter(([other,entry])=>other!==role&&!entry.done)
      .map(([other])=>reviewRole[other]).join('和');
  }
  terminalExperienceRole(finalize,role,status,reason=null){
    if(!finalize||finalize.status!=='running')return;
    const entry=finalize.roles?.[role];
    if(!entry||entry.done)return;
    entry.done=true;entry.status=status;entry.reason=reason;
    delete entry.pendingReviewInput;
    entry.completed_at_ms=Date.now();
    entry.missingWrites=entry.unboundWrites?.size??0;
    delete entry.unboundWrites;
    if(status!=='completed'){
      this.reportReviewProblem(finalize,role,reviewProblem[reason]??'复盘请求未能送达');
    }else if(role==='interaction'&&finalize.outcome==='victory'&&this.experienceFinalizeEpisode(finalize)){
      const waiting=this.otherReviewers(finalize,role);
      if(waiting){
        const parts=[['交流组已完成复盘，{waiting}仍在复盘并核对经验，请稍候。',{waiting}]];
        this.publishPlayerNotice('experience_finalize_progress',reviewText(parts),parts);
      }
    }
    this.record('experience_finalize_role_finished',{role,outcome:finalize.outcome,
      run_ref:finalize.run_ref,episode_id:finalize.episode_id,review_id:finalize.review_id,
      turn_id:entry.expected_turn_id,status,reason,written:entry.written,failed_writes:entry.failed,
      unknown_writes:entry.unknown})
      .catch(error=>this.publish('diagnostic',{type:'experience_finalize_record_failed',
        error:safeErrorMetadata(error)}));
    this.maybeFinishExperienceFinalize(finalize);
  }
  experienceRoleTurn(role){
    const state=role==='operator'?this.operator:this.roles[role];
    return {active:state?.activeTurn,lastCompleted:role==='operator'?state?.lastCompletedTurn:state?.lastCompleted};
  }
  trackExperienceTurn(threadId,turnId){
    const role=this.bindings.get(threadId);
    if(!role||!text(turnId))return null;
    if(!this.experienceReviewTurns.has(threadId))this.experienceReviewTurns.set(threadId,new Map());
    const turns=this.experienceReviewTurns.get(threadId);
    const live=this.experienceRoleTurn(role);
    if(live.lastCompleted===turnId)return null;
    if(!turns.has(turnId)){
      if(turns.size>=MAX_EXPERIENCE_TURNS_PER_THREAD){
        const obsolete=[...turns.keys()].find(id=>id!==live.active);
        turns.delete(obsolete);
      }
      turns.set(turnId,{episodes:new Set(),ordinaryEpisode:null});
    }
    return turns.get(turnId);
  }
  markExperienceReviewTurn(threadId,turnId,episodeId){
    const mark=this.trackExperienceTurn(threadId,turnId);
    if(!mark)return;
    const {episodes,ordinaryEpisode}=mark;
    if(ordinaryEpisode&&this.session?.episodeId===ordinaryEpisode&&ordinaryEpisode!==episodeId)return;
    if(episodes.has(episodeId))return;
    episodes.add(episodeId);
    return ()=>{
      episodes.delete(episodeId);
      const turns=this.experienceReviewTurns.get(threadId);
      if(!episodes.size&&!mark.ordinaryEpisode&&turns?.get(turnId)===mark)turns.delete(turnId);
    };
  }
  requestRoleModelInput(method,params){
    // A turn may call a tool before its start/steer receipt reaches the role
    // delivery queue. Keep the exact application-server thread and turn even
    // if the review is subsequently cancelled.
    const input=params?.input?.[0]?.text;
    if(!['turn/start','turn/steer'].includes(method)||!text(input))
      return this.rpc.request(method,params);
    if(!input.includes('"type":"host_experience_finalize"')){
      const currentEpisode=this.session?.episodeId;
      if(!text(currentEpisode)||!input.includes(`"episode_id":"${currentEpisode}"`))
        return this.rpc.request(method,params);
      const role=this.bindings.get(params.threadId);
      const oldReview=[...this.experienceFinalizes.values()].some(review=>
        review.episode_id!==currentEpisode&&review.status==='running'&&review.roles[role]?.thread_id===params.threadId);
      const previousMark=this.experienceReviewTurns.get(params.threadId)?.get(params.expectedTurnId);
      if(!previousMark&&!oldReview)
        return this.rpc.request(method,params);
      // A trusted input for the replacement episode may reuse the physical
      // model turn. Successful steer is the boundary for ordinary calls.
      return (async()=>{
        const receipt=await this.rpc.request(method,params);
        const turnId=receipt?.turnId??receipt?.turn?.id;
        if(!this.stopped&&this.session?.episodeId===currentEpisode&&text(turnId)&&
          this.bindings.get(params.threadId)===role){
          const mark=this.trackExperienceTurn(params.threadId,turnId);
          if(mark){
            for(const oldEpisode of mark.episodes)if(oldEpisode!==currentEpisode)mark.episodes.delete(oldEpisode);
            mark.ordinaryEpisode=currentEpisode;
          }
        }
        return receipt;
      })();
    }
    const reviewId=JSON.parse(input).find(value=>value?.type==='host_experience_finalize')?.review_id;
    const finalize=this.experienceReviewById(reviewId);
    const role=this.bindings.get(params?.threadId);
    const entry=finalize?.roles[role];
    if(!entry||entry.thread_id!==params.threadId||entry.done||this.stopped||finalize.status!=='running')
      throw new Error('terminal experience review expired before submission');
    entry.input_submitted=true;
    entry.expected_turn_id=params.expectedTurnId??null;
    // A steer receipt acknowledges queueing. The current sample may still be
    // producing an ordinary tool call. Only defer the boundary on a live turn
    // whose ordered user-message events we have actually observed.
    const prior=this.roles[role]?.lastUserInput;
    if(method==='turn/steer'&&text(params.expectedTurnId)&&prior?.turnId===params.expectedTurnId&&
      prior.episodeId===finalize.episode_id&&prior.run===finalize.run_ref&&
      prior.transport===finalize.transport&&
      this.experienceRoleTurn(role).active===params.expectedTurnId&&
      this.experienceFinalizeEpisode(finalize)&&this.connected&&this.operator.transport===finalize.transport){
      entry.pendingReviewInput={turnId:params.expectedTurnId,input};
    }else delete entry.pendingReviewInput;
    const unmark=this.markExperienceReviewTurn(params.threadId,entry.expected_turn_id,finalize.episode_id);
    const start={entry,episodeId:finalize.episode_id};
    if(method==='turn/start')this.experienceReviewStarts.set(params.threadId,start);
    return (async()=>{
      let missingStartReceipt=false;
      try{
        const receipt=await this.rpc.request(method,params);
        const turnId=receipt?.turnId??receipt?.turn?.id;
        this.markExperienceReviewTurn(params.threadId,turnId,finalize.episode_id);
        if(text(turnId))entry.accepted_turn_id=entry.expected_turn_id=turnId;
        return receipt;
      }catch(error){
        delete entry.pendingReviewInput;
        if(method==='turn/steer'&&!error.outcomeUnknown&&Number.isInteger(error.code)&&this.isInactiveTurn(error))unmark?.();
        missingStartReceipt=method==='turn/start'&&error.outcomeUnknown===true&&!entry.expected_turn_id;
        throw error;
      }finally{
        if(!missingStartReceipt&&this.experienceReviewStarts.get(params.threadId)===start)
          this.experienceReviewStarts.delete(params.threadId);
      }
    })();
  }
  experienceReviewById(reviewId){
    return [...this.experienceFinalizes.values()].find(value=>value.review_id===reviewId);
  }
  observeExperienceInput(role,{threadId,turnId,item}){
    const state=this.roles[role];
    if(!text(turnId)||state?.threadId!==threadId||!Array.isArray(item.content)||
       this.experienceRoleTurn(role).active!==turnId)return;
    for(const part of item.content){
      if(part?.type!=='text'||!text(part.text))continue;
      state.lastUserInput={turnId,episodeId:this.session?.episodeId,run:this.runRef,
        transport:this.operator?.transport};
      if(!part.text.includes('"host_experience_finalize"'))continue;
      for(const review of this.experienceFinalizes.values()){
        const entry=review.roles[role],waiting=entry?.pendingReviewInput;
        if(waiting?.turnId!==turnId||entry.thread_id!==threadId||entry.expected_turn_id!==turnId||
           waiting.input!==part.text||review.status!=='running'||entry.done)continue;
        delete entry.pendingReviewInput;
        this.record('experience_finalize_input_observed',{role,thread_id:threadId,turn_id:turnId,
          episode_id:review.episode_id,review_id:review.review_id}).catch(()=>{});
      }
    }
  }
  experienceBeforeReview(role,args,threadId,turnId,episodeId){
    for(const review of this.experienceFinalizes.values()){
      const entry=review.roles[role];
      if(review.episode_id!==episodeId||entry?.pendingReviewInput?.turnId!==turnId||
         entry.expected_turn_id!==turnId||entry.thread_id!==threadId||entry.turns.has(turnId))continue;
      // Capture the ordinary request at arrival. A later userMessage cannot
      // change its owner while it waits behind an outstanding worker request.
      const current=()=>this.connected&&this.operator.transport===review.transport&&
        this.runRef===review.run_ref&&this.experienceFinalizeEpisode(review)&&
        this.bindings.get(threadId)===role&&this.roles[role]?.threadId===threadId&&
        review.status==='running'&&!entry.done;
      if(!current()||this.experienceRoleTurn(role).active!==turnId)return null;
      if(args.operation==='list'||ragRead(args.operation))return this.experience(role,args);
      entry.pending++;
      const pending=this.experience(role,args,{ordinaryGuard:current}).catch(()=>({
        status:'unavailable',reason:'experience_result_unconfirmed',outcome_unknown:true,
      })).then(result=>{
        if(result?.outcome_unknown===true||result?.status==='outcome_unknown'){
          entry.unknown++;
          this.reportReviewProblem(review,role,reviewProblem.write_outcome_unconfirmed);
        }
        this.record('experience_before_review_receipt',{role,thread_id:threadId,turn_id:turnId,
          episode_id:episodeId,operation:args.operation,status:result?.status,written:result?.written===true}).catch(()=>{});
        return result;
      }).finally(()=>{
        this.terminalExperienceWrites.delete(pending);
        entry.pending--;
        if(review.status==='running')this.settleExperienceReviewTurn(review,role);
        this.maybeFinishExperienceFinalize(review);
      });
      this.terminalExperienceWrites.add(pending);
      return pending;
    }
    return null;
  }
  experienceFinalizeTurnCompleted(role,threadId,turn){
    if(this.stopped||!text(turn?.id))return;
    for(const finalize of this.experienceFinalizes.values()){
      const entry=finalize.roles[role];
      if(finalize.status!=='running'||!entry||entry.done||entry.thread_id!==threadId||
        (!entry.input_submitted&&entry.status!=='waiting_turn'))continue;
      entry.turns.set(turn.id,turn.status??null);
      this.settleExperienceReviewTurn(finalize,role);
    }
  }
  settleExperienceReviewTurn(finalize,role){
    const entry=finalize.roles[role];
    if(entry.status!=='waiting_turn'||entry.pending||!entry.turns.has(entry.expected_turn_id))return;
    entry.turn_status=entry.turns.get(entry.expected_turn_id);
    if(entry.turn_status!=='completed'){
      this.terminalExperienceRole(finalize,role,entry.turn_status==='interrupted'?'interrupted':'failed','review_turn_incomplete');
    }else if(entry.pendingReviewInput){
      this.terminalExperienceRole(finalize,role,'failed','review_delivery_superseded');
    }else if(entry.unboundWrites?.size){
      this.terminalExperienceRole(finalize,role,'failed','review_id_missing');
    }else if(entry.readFailed){
      this.terminalExperienceRole(finalize,role,'failed','read_failed');
    }else if(entry.unknown||entry.failed){
      this.terminalExperienceRole(finalize,role,'failed',entry.unknown?'write_outcome_unconfirmed':'write_failed');
    }else this.terminalExperienceRole(finalize,role,'completed');
  }
  experienceForTool(role,args,threadId,turnId){
    if(!Object.hasOwn(args,'review_id')){
      const marks=this.experienceReviewTurns.get(threadId);
      const episodes=marks?.get(turnId)?.episodes;
      if(episodes?.size===1){
        const ordinary=this.experienceBeforeReview(role,args,threadId,turnId,episodes.values().next().value);
        if(ordinary)return ordinary;
      }
      if(ragRead(args.operation)&&marks?.get(turnId)?.episodes.size)
        return {...rejected('experience_review_id_required'),
          instruction:'Use the review_id from host_experience_finalize and scope:"global" for this review read. Never guess the ID.'};
      if(args.operation!=='list'&&!ragRead(args.operation)&&marks){
        if(marks.get(turnId)?.episodes.size){
          // A rejected, unbound write never reached storage. Allow the same
          // role to correct the request during this review, never replay it.
          for(const review of this.experienceFinalizes.values()){
            const entry=review.roles[role];
            if(review.status!=='running'||entry.done||entry.thread_id!==threadId||
              entry.expected_turn_id!==turnId||entry.turns.has(turnId)||!this.experienceFinalizeEpisode(review))continue;
            entry.unboundWrites??=new Set();
            entry.unboundWrites.add(JSON.stringify([args.operation,args.entry_id,args.content]));
            this.reportReviewProblem(review,role,'这次写入缺少复盘编号，未保存，可在本回合补交');
          }
          return {...rejected('experience_review_id_required'),written:false,instruction:reviewCorrection};
        }
        // An empty marks map still records this thread's review history.
        // A completed or evicted physical turn may not write as an ordinary one.
        const current=this.experienceRoleTurn(role);
        if(!text(turnId)||turnId!==current.active||turnId===current.lastCompleted)
          return rejected('stale_experience_turn');
      }
      return this.experience(role,args);
    }
    const finalize=this.experienceReviewById(args.review_id);
    const entry=finalize?.roles[role];
    if(!entry||this.stopped||finalize.status!=='running'||entry.done||
      entry.thread_id!==threadId||!text(turnId)||
      (!entry.expected_turn_id&&!entry.input_submitted)||
      (entry.expected_turn_id&&entry.expected_turn_id!==turnId)||entry.turns.has(turnId))
      return rejected('stale_experience_review');
    entry.expected_turn_id=turnId;
    // A correctly bound review call also proves receipt, even if delivery
    // notifications are delayed. Never reopen the prior ordinary window.
    delete entry.pendingReviewInput;
    this.markExperienceReviewTurn(threadId,turnId,finalize.episode_id);
    const {review_id:reviewId,...request}=args;
    const valid=(request.scope==='global'&&['list','search','get','record','revise','refute','delete'].includes(request.operation)&&
      (!text(request.run_ref)||request.run_ref===finalize.run_ref));
    const mutate=request.operation!=='list'&&!ragRead(request.operation);
    if(!mutate){
      if(!valid)return rejected('invalid_experience_review_arguments');
      return this.experience(role,request,{finalize}).then(result=>{
        if(['unavailable','error','failed','outcome_unknown'].includes(result?.status)){
          entry.readFailed=true;
          this.reportReviewProblem(finalize,role,'经验读取失败');
        }else if(result?.status==='ok')entry.readFailed=false;
        return result;
      },error=>{
        entry.readFailed=true;
        this.reportReviewProblem(finalize,role,'经验读取失败');
        throw error;
      });
    }
    // The user-authored provenance of a revision is inherited downstream when omitted.
    const suppliedReferences=Array.isArray(request.provenance)&&request.provenance.length?request.provenance:
      text(request.provenance)?[request.provenance]:null;
    if(valid&&((request.operation==='record'&&(request.provenance==null||suppliedReferences))||
      (['revise','refute'].includes(request.operation)&&suppliedReferences))){
      const references=suppliedReferences??[role+'_observation'];
      request.provenance=[...references,finalize.origin];
    }
    entry.pending++;
    const pending=(async()=>{
      let result;
      try{
        result=valid?await this.experience(role,request,{finalize}):rejected('invalid_experience_review_arguments');
      }catch{result={status:'unavailable',reason:'experience_result_unconfirmed',outcome_unknown:true};}
      const unknown=result?.outcome_unknown===true||result?.status==='outcome_unknown';
      const written=!unknown&&(request.operation==='delete'?result?.status==='deleted'&&result.deleted===true:
        result?.status==='recorded'&&result.written===true);
      if(unknown){
        entry.unknown++;
        this.reportReviewProblem(finalize,role,'经验写入结果未确认');
      }else if(written){
        entry.written++;
        entry.unboundWrites?.delete(JSON.stringify([request.operation,request.entry_id,request.content]));
      }else{
        entry.failed++;
        this.reportReviewProblem(finalize,role,'经验写入失败');
      }
      this.record('experience_finalize_write_receipt',{role,review_id:reviewId,
        episode_id:finalize.episode_id,run_ref:finalize.run_ref,turn_id:turnId,
        operation:request.operation,status:result?.status??null,reason:result?.reason??null,
        entry_id:result?.entry_id??request.entry_id??null,written,outcome_unknown:unknown}).catch(()=>{});
      return result;
    })().finally(()=>{
      this.terminalExperienceWrites.delete(pending);
      entry.pending--;
      if(finalize.status==='running')this.settleExperienceReviewTurn(finalize,role);
      this.maybeFinishExperienceFinalize(finalize);
    });
    this.terminalExperienceWrites.add(pending);
    return pending;
  }
  maybeFinishExperienceFinalize(finalize){
    if(finalize.status!=='running')return;
    if(Object.values(finalize.roles).every(entry=>entry.done&&!entry.pending))this.finishExperienceFinalize(finalize);
  }
  finishExperienceFinalize(finalize){
    if(finalize.status!=='stopped')finalize.status='completed';
    finalize.completed_at_ms=Date.now();
    finalize.all_completed=finalize.status==='completed'&&Object.values(finalize.roles).every(entry=>entry.status==='completed');
    const timedOutRoles=[]; // Legacy event field. Reviews have no deadline.
    const unavailableRoles=Object.entries(finalize.roles).filter(([,entry])=>
      ['unavailable','failed','interrupted'].includes(entry.status)).map(([role])=>role);
    const current=!this.stopped&&this.experienceFinalizeEpisode(finalize);
    if(current&&finalize.status==='completed'){
      this.session?.setExperienceFinalizeCompleted?.({...this.publicExperienceFinalize(finalize),
        timed_out_roles:timedOutRoles,unavailable_roles:unavailableRoles});
    }
    this.publishExperienceFinalizeCompletion(finalize,{timedOutRoles,unavailableRoles});
    const publicResult=this.publicExperienceFinalize(finalize);
    this.record('experience_finalize_completed',{outcome:finalize.outcome,run_ref:finalize.run_ref,
      episode_id:finalize.episode_id,review_id:finalize.review_id,status:finalize.status,
      reason:finalize.reason,all_completed:finalize.all_completed,pending_writes:publicResult.pending_writes,
      timed_out:finalize.timed_out,timed_out_roles:timedOutRoles,unavailable_roles:unavailableRoles,
      second_message_sent:finalize.second_message_sent===true,roles:publicResult.roles})
      .catch(error=>this.publish('diagnostic',{type:'experience_finalize_record_failed',
        error:safeErrorMetadata(error)}));
    finalize.resolveDone?.(publicResult);
    if(current&&finalize.status==='completed')this.publish('status',{...publicResult,phase:'experience_finalize_completed',
      ...(this.session?.status?{session:this.session.status()}:{})});
  }
  publishExperienceFinalizeCompletion(finalize,{timedOutRoles=[],unavailableRoles=[]}={}){
    if(!finalize||finalize.status!=='completed'||this.stopped)return false;
    const parts=this.finalizePlayerParts(finalize);
    const second=reviewText(parts);
    finalize.second_message=second;
    this.publishPlayerNotice('experience_finalize_completed',second,parts);
    finalize.second_message_sent=true;
    this.record('experience_finalize_player_notified',{outcome:finalize.outcome,
      run_ref:finalize.run_ref,episode_id:finalize.episode_id,review_id:finalize.review_id,all_completed:finalize.all_completed,
      partial:finalize.all_completed!==true,timed_out:finalize.timed_out,
      timed_out_roles:[...timedOutRoles],unavailable_roles:[...unavailableRoles],
      second_message_sent:true,player_message:second}).catch(()=>{});
    return true;
  }
  cancelExperienceFinalize(reason='stop'){
    for(const finalize of this.experienceFinalizes.values()){
      if(finalize.status!=='running')continue;
      finalize.reason=reason;finalize.status='stopped';
      for(const entry of Object.values(finalize.roles)){
        delete entry.pendingReviewInput;
        if(!entry.done)Object.assign(entry,{done:true,status:'cancelled',reason,completed_at_ms:Date.now()});
      }
      this.finishExperienceFinalize(finalize);
    }
  }
  clearRouteTimer(id){
    const timer=this.routeTimers.get(id);
    if(timer!==undefined){clearTimeout(timer);this.routeTimers.delete(id);}
  }
  clearRouteTimers(reason='route_epoch_ended'){
    for(const timer of this.routeTimers.values())clearTimeout(timer);
    this.routeTimers.clear();
    for(const message of this.compactionPendingRoutes.values()){
      this.record('route_unresolved',{...message,after_compaction_timeout:true,error:{message:reason}})
        .catch(error=>this.fatal(error));
    }
    this.compactionPendingRoutes.clear();
  }
  recoveryRecordsForRole(role,baseline,run=null){
    if(role==='tactics'){
      // Tactics gets only discrete baselines plus the host-synthesized digest.
      // Raw own_units/observe_view/terrain/resources never enter this recovery.
      const merged=new Map();
      for(const record of baseline?.records??[])
        if(record&&TACTICS_RECOVERY_SOURCES.includes(record.source))
          merged.set(record.source,{...clone(record),update:'replace'});
      for(const record of this.tacticsDigest?.recoveryRecords?.({actionSeq:this.actionSeq})??[]){
        if(!record||typeof record.source!=='string')continue;
        if(record.source==='tactics_macro_digest'&&(this.holdsTacticsDigest()||
          (run!==null&&record.result?.run_ref!==run)))continue;
        merged.set(record.source,record);
      }
      const records=[];
      for(const source of TACTICS_RECOVERY_SOURCES)if(merged.has(source))records.push(merged.get(source));
      if(merged.has('tactics_macro_digest'))records.push(merged.get('tactics_macro_digest'));
      return records;
    }
    const records=(baseline?.records??[]).filter(record=>record&&INTERACTION_ALLOWED_SOURCES.includes(record.source))
      .map(record=>filterExperienceRecordForRole(record,'interaction')).filter(Boolean);
    return filterEventKinds([{records}],kind=>INTERACTION_EVENT_KINDS.has(kind))[0]?.records??[];
  }
  sendHostRouteNotice(role,notice){
    if(this.stopped)return;
    const state=this.roles[role];
    if(!state||state.phase!=='active')return;
    const message=[{type:'host_route_notice',...notice}];
    let delivery;
    try{delivery=role==='operator'?this.operator?.deliver(encodeInformationInput(message)):state.deliver(message);}
    catch{return;}
    delivery?.catch?.(()=>{});
  }
  async finishCompactionRoute(message,senderThread,epoch,receipt,error){
    const {message_id:id,from,to}=message;
    if(!this.compactionPendingRoutes.delete(id))return;
    const accepted=text(receipt?.turnId??receipt?.turn?.id);
    const status=accepted?'accepted':'unresolved';
    const detail=accepted?{}:{error:safeErrorMetadata(error??new Error(receipt?.status??'delivery_receipt_missing'))};
    await this.record('route_'+status,{...message,after_compaction_timeout:true,...detail});
    // A transport receipt does not reinstate a timed-out plan or checkpoint.
    const current=()=>!this.stopped&&this.routeEpoch===epoch&&this.roles[from]?.threadId===senderThread&&
      ['active','compacting','recovering'].includes(this.roles[from]?.phase);
    if(!current())return;
    const notice={status,message_id:id,from,to,after_compaction_timeout:true};
    if(!accepted)notice.reason=detail.error.message;
    if(detail.error?.outcomeUnknown)notice.outcomeUnknown=true;
    this.publish('route_notice',{...notice,text:message.text,...detail});
    try{
      await this.deliverRole(from,[{type:'host_route_notice',...notice}],{guard:current});
    }catch(failure){
      if(current())await this.record('route_receipt_notice_failed',{message_id:id,to:from,error:safeErrorMetadata(failure)});
    }
  }
  async route(role,args){
    if(!args||Object.keys(args).some(key=>!['to','text','kind','run_ref','goal_version','action_seq','checkpoint','mission_action','episode_id'].includes(key))||
        !NEIGHBORS[role]?.includes(args.to)||!text(args.text))return rejected('invalid_role_route');
    const fromTactics=role==='tactics'&&args.to==='interaction';
    const structured=args.checkpoint;
    const restart=args.mission_action==='restart_mission';
    if((args.mission_action!==undefined&&(!restart||!fromTactics||structured!==undefined||args.kind!=='intent'))||
      (args.episode_id!==undefined&&!restart))
      return rejected('invalid_mission_action_route');
    if(structured!==undefined&&(!fromTactics||!plainObject(structured)||
      Object.keys(structured).some(key=>!['action','save_name','profile_name'].includes(key))||
      !['save','load'].includes(structured.action)||!this.tacticalCheckpointSaveName(structured.save_name)||
      (structured.profile_name!==undefined&&!text(structured.profile_name))))
      return rejected('invalid_tactical_checkpoint_route');
    // A quoted save name in a player's answer is not a tactical load.
    const checkpoint=structured??(fromTactics&&!restart&&(args.kind==='intent'||args.kind===undefined)?
      tacticalLoadFromText(args.text):null);
    const directLoad=checkpoint?.action==='load';
    if(restart&&(!text(this.runRef)||args.run_ref!==this.runRef||args.goal_version!==this.goalVersion||
      !text(args.episode_id)||args.episode_id!==this.session?.episodeId))
      return rejected('stale_or_unbound_tactical_request');
    if(directLoad&&((args.run_ref!==undefined&&args.run_ref!==(this.runRef??'not-connected'))||
      (args.goal_version!==undefined&&args.goal_version!==this.goalVersion)))
      return rejected('stale_or_unbound_tactical_request');
    if(args.kind==='plan'&&(role!=='tactics'||args.to!=='operator'||args.run_ref!==this.runRef||
        args.goal_version!==this.goalVersion||!Number.isSafeInteger(args.action_seq)||args.action_seq<0||args.action_seq>this.actionSeq))
      return rejected('stale_or_unbound_plan');
    if(role==='tactics'&&this.roles.tactics.phase!=='active')return rejected('tactics_not_ready');
    const epoch=this.routeEpoch,senderThread=this.roles[role]?.threadId,episodeId=this.session?.episodeId??null;
    const id=randomUUID(),message={type:'role_message',message_id:id,from:role,to:args.to,text:args.text,
      kind:args.kind??'information',run_ref:this.runRef??'not-connected',goal_version:this.goalVersion,
      action_seq:this.actionSeq,created_at_utc:new Date().toISOString(),...(checkpoint?{checkpoint}:{}),
      ...(restart?{mission_action:args.mission_action,episode_id:args.episode_id}:{})};
    if(args.kind==='plan'){message.action_seq=args.action_seq;this.plans.set(id,{...message,stop_epoch:this.stopEpoch??0});}
    await this.record('route_queued',message);
    if(this.stopped||epoch!==this.routeEpoch)return {status:'superseded',message_id:id,to:args.to};
    if(restart){
      if(!this.session||this.session.episodeId!==episodeId||this.roles.tactics?.threadId!==senderThread)
        return {status:'superseded',message_id:id,to:args.to};
      const result=this.session.startTacticalRestart({request_message_id:id,run_ref:args.run_ref,
        goal_version:args.goal_version,episode_id:args.episode_id,task_text:args.text});
      Promise.resolve(result).then(receipt=>{
        if(this.stopped||this.roles.tactics?.threadId!==senderThread)return;
        return this.sendHostRouteNotice('tactics',{status:receipt.status,message_id:id,from:role,to:args.to,
          mission_action:args.mission_action,reason:receipt.reason??null});
      }).catch(error=>this.fatal(error));
      return {status:'queued',message_id:id,to:args.to};
    }
    const rememberCheckpointRequest=()=>{
      this.tacticalCheckpointRequests??=new Map();
      const requests=this.tacticalCheckpointRequests;
      requests.set(id,{...message,episode_id:episodeId,consumed:false});
      while(requests.size>64)requests.delete(requests.keys().next().value);
    };
    if(directLoad){
      rememberCheckpointRequest();
      this.tacticalCheckpointLoad({...checkpoint,request_message_id:id},this.activeSaveProfile)
        .then(result=>{
          if(this.stopped||this.roles.tactics?.threadId!==senderThread||result.status==='control_authorized')return;
          this.sendHostRouteNotice('tactics',{status:result.status,message_id:id,from:role,to:args.to,
            checkpoint_action:'load',reason:result.reason??null});
        }).catch(error=>this.fatal(error));
    }
    let deliver;
    const pending={settled:false};
    const timer=setTimeout(()=>{
      if(pending.settled||epoch!==this.routeEpoch)return;
      pending.settled=true;this.routeTimers.delete(id);
      if(this.stopped)return;
      const recipient_phase=this.roles[args.to]?.phase??'unknown';
      const tracking=recipient_phase==='compacting';
      if(tracking){
        this.compactionPendingRoutes.set(id,message);
        deliver.then(receipt=>this.finishCompactionRoute(message,senderThread,epoch,receipt),
          error=>this.finishCompactionRoute(message,senderThread,epoch,null,error)).catch(failure=>this.fatal(failure));
      }
      const timeout={timeout_ms:this.routeAckTimeoutMs,recipient_phase,...(tracking?{delivery_pending:true}:{})};
      // An undelivered plan must not survive as a ghost handover opportunity.
      if(args.kind==='plan')this.plans.delete(id);
      this.record('route_unresponsive',{...message,...timeout})
        .catch(failure=>this.fatal(failure));
      this.publish('route_notice',{from:role,to:args.to,text:args.text,status:'unresponsive',message_id:id,
        ...timeout});
      this.publish('diagnostic',{type:'route_unresponsive',message_id:id,from:role,to:args.to,
        ...timeout});
      this.sendHostRouteNotice(role,{status:'unresponsive',message_id:id,from:role,to:args.to,
        ...timeout});
    },this.routeAckTimeoutMs);
    timer.unref?.();this.routeTimers.set(id,timer);
    try{
      deliver=this.deliverRole(args.to,[message],{guard:()=>!this.stopped&&epoch===this.routeEpoch&&
        !(this.compactionPendingRoutes.has(id)&&this.roles[args.to]?.phase==='unavailable')});
      if(!deliver||typeof deliver.then!=='function')throw new Error('route delivery receipt unavailable');
      this.watch.peer(message);
    }
    catch(error){
      if(directLoad)deliver=Promise.reject(error);
      else{pending.settled=true;this.clearRouteTimer(id);if(args.kind==='plan')this.plans.delete(id);throw error;}
    }
    const accepted=deliver.then(async receipt=>{
      if(pending.settled||this.stopped||epoch!==this.routeEpoch)return;
      pending.settled=true;this.clearRouteTimer(id);
      if(fromTactics&&!directLoad&&receipt?.status!=='superseded'){
        // Track the exact delivered request before the audit write yields, so
        // Interaction's next turn cannot race the Map insertion.
        rememberCheckpointRequest();
      }
      await this.record('route_accepted',message);
      if(this.stopped||epoch!==this.routeEpoch)return;
      this.recentRoleComms.push({from:message.from,to:message.to,kind:message.kind,text:message.text,
        goal_version:message.goal_version,created_at_utc:message.created_at_utc});
      this.recentRoleComms=this.recentRoleComms.slice(-32);
      this.publish('route_notice',{from:role,to:args.to,text:args.text,status:'accepted',message_id:id});
    });
    accepted.catch(error=>{
      if(pending.settled||this.stopped||epoch!==this.routeEpoch)return;
      pending.settled=true;this.clearRouteTimer(id);
      const metadata=safeErrorMetadata(error);
      if(args.kind==='plan')this.plans.delete(id);
      this.record('route_unresolved',{...message,error:metadata}).catch(failure=>this.fatal(failure));
      this.publish('route_notice',{from:role,to:args.to,text:args.text,status:'unresolved',message_id:id,error:metadata});
      this.sendHostRouteNotice(role,{status:'unresolved',message_id:id,from:role,to:args.to,reason:metadata.message});
    });
    // Return queueing promptly: a compacting recipient must not trap the sender
    // inside its tool call. The later user notice reports actual acceptance.
    return {status:'queued',message_id:id,to:args.to};
  }
  async readyRole(role,args,turnId=null){
    const state=this.roles[role],recovery=state?.recovery;
    if(!recovery||state.phase!=='recovering'||args.ready!==true||args.run_ref!==recovery.run||args.generation!==recovery.generation)
      return rejected('stale_role_readiness');
    const receipt=await recovery.delivery;
    const deliveredTurn=receipt?.turnId??receipt?.turn?.id;
    if(this.stopped||this.roles[role]!==state||state.recovery!==recovery||state.phase!=='recovering'||state.compaction||
      recovery.current&&(!recovery.current()||!text(deliveredTurn)||turnId!==deliveredTurn))
      return rejected('stale_role_readiness');
    state.phase='active';recovery.accepted=true;this.publishStatus(role,'ready');
    if(this.roles[role]===state&&recovery.run===(this.runRef??'not-connected'))
      this.publishRoleCompactionNotice(role,recovery.episodeId,true);
    if(this.session)this.session.rolePrepared().catch(error=>this.session.fault(error.message));
    return {status:'ready',operator_mode:this.mode,handover_required:role==='tactics'};
  }
  acceptHandover(role,args){
    const plan=this.plans.get(args?.plan_id);
    if(role!=='operator'||this.stopped||this.roles.tactics?.phase!=='active'||!plan||plan.stop_epoch!==(this.stopEpoch??0)||
        args.run_ref!==this.runRef||plan.run_ref!==this.runRef||args.goal_version!==this.goalVersion||plan.goal_version!==this.goalVersion)
      return rejected('stale_handover');
    this.mode='normal';this.plans.delete(args.plan_id);this.publishStatus('operator','handover_accepted');
    return {status:'accepted',operator_mode:this.mode};
  }
  publishStatus(role,phase,extra={}){
    this.activity.refresh(role);
    const status={role,phase,run_ref:this.runRef??'not-connected',goal_version:this.goalVersion,
      action_seq:this.actionSeq,operator_mode:this.mode,...extra};
    this.publish('status',status);this.record('role_status',status).catch(error=>this.fatal(error));
    for(const recipient of ['interaction','tactics','operator']){
      if(recipient===role||!this.roles[recipient]||this.stopped)continue;
      const message=[{type:'host_role_status',...status}];
      const delivery=recipient==='operator'?this.operator.deliver(encodeInformationInput(message)):this.roles[recipient].deliver(message);
      delivery.catch(()=>{});
    }
  }
  finishRoleCompactionTurn(role,state,turn){
    const compaction=state.compaction;
    if(!compaction||!text(turn?.id)||compaction.turnId!==turn.id)return;
    if(turn.status==='failed'){
      this.roleUnavailable(role,new Error(turn.error?.message??'role turn failed'));return;
    }
    if(!['completed','interrupted'].includes(turn.status))return;
    state.lastCompleted=turn.id;
    if(state.activeTurn===turn.id)state.activeTurn=null;
    this.record('role_compaction_turn_terminal',{role,turn_id:turn.id,
      item_id:compaction.itemId,turn_status:turn.status}).catch(error=>this.fatal(error));
    this.finishRoleCompaction(role,state,compaction.itemId);
  }
  finishRoleCompaction(role,state,itemId){
    const recovery=state.finishCompaction(itemId);
    if(!recovery)return;
    this.publishStatus(role,'recovering');
    if(role==='tactics'&&this.retainedTacticsRecovery?.state===state){
      state.recovery=null;
      this.resumeRetainedTacticsRecovery();
      return;
    }
    this.deliverRoleRecovery(role,state,recovery);
  }
  resumeRetainedTacticsRecovery(){
    const pending=this.retainedTacticsRecovery;
    if(!pending?.current?.()||pending.state.phase!=='recovering')return;
    const {state,episodeId,run,current}=pending;
    const recovery={generation:randomUUID(),episodeId,run,accepted:false,current:()=>current()&&state.recovery===recovery};
    state.recovery=recovery;
    this.retainedTacticsRecovery=null;
    this.deliverRoleRecovery('tactics',state,recovery);
  }
  deliverRoleRecovery(role,state,recovery){
    const information=this.operator?.informationState;
    const baseline=information?.run&&(!recovery.current||information.run===recovery.run)?
      information.recoveryMessage({generation:recovery.generation}):{records:[]};
    const records=this.recoveryRecordsForRole(role,baseline,recovery.run);
    recovery.delivery=state.deliver([{...baseline,records,type:'role_recovery',run_ref:recovery.run,
      ...(recovery.episodeId?{episode_id:recovery.episodeId}:{}),
      generation:recovery.generation,goal_version:this.goalVersion,action_seq:this.actionSeq,
      last_action:this.lastAction??null,operator_mode:this.mode,ready_tool:'scapi_role_ready',
      ready_required:true}],{rebase:true,guard:recovery.current});
    recovery.delivery.catch(()=>{});
  }
  roleUnavailable(role,error){
    const threadId=this.roles[role]?.threadId;
    if(threadId)this.loopbackProxy?.finishTurn?.(threadId,null,'failed');
    const state=this.roles[role];
    if(this.stopped||state?.phase==='unavailable')return;
    this.roles.tactics?.tacticsWait?.cancel(role+'_unavailable');
    this.watch.cancel('role_unavailable');
    if(state)state.phase='unavailable';
    for(const review of this.experienceFinalizes.values()){
      if(review.roles[role]?.thread_id===threadId)
        this.terminalExperienceRole(review,role,'unavailable','role_unavailable');
    }
    // A missed compaction completion must release every waiting delivery before
    // the role becomes unavailable; otherwise the role tail deadlocks forever.
    if(state?.compaction){
      if(typeof state.releaseCompaction==='function')state.releaseCompaction();
      else{try{state.compaction.release?.();}catch{}state.compaction=null;}
    }
    if(role==='operator')this.operator?.releaseCompaction?.();
    // Provisional crash-safe snapshot: the worker may still be running, so this
    // is explicitly open and a later actual child close upgrades it in place.
    this.captureLastEndedContext({reason:role+'_unavailable',outcome:'abnormal',workerClosed:false});
    if(['tactics','operator'].includes(role)){
      this.mode='protected';this.plans.clear();
      const protection=this.session?this.session.fault(role+'_unavailable'):this.protectRoleFailure(role+'_unavailable').then(result=>{
        if(!this.stopped)this.publish('assistant',{role:'interaction',source:'session_supervisor',
          text:(result.pause_confirmed===true?'故障保护已暂停游戏。':'角色故障，暂停未确认。')+'处理期间请勿操作游戏；如要中止，请停止任务或退出游戏。'});
      });protection.catch(error=>this.fatal(error));
    }
    this.publishStatus(role,'unavailable',{reason:safeErrorMetadata(error)});
  }
  receive(message){
    const p=message.params??{};
    if(message.method==='account/login/completed'){
      this.auth?.receive(p)?.catch(error=>this.publish('diagnostic',{error:safeErrorMetadata(error)}));return;}
    if(message.id!==undefined&&message.method==='mcpServer/elicitation/request'){
      this.handleComputerUseApproval(message);return;
    }
    if(message.id!==undefined&&message.method!=='item/tool/call'){
      this.rpc.send({id:message.id,error:{code:-32601,message:'Unsupported client host request'}});
      this.fatal(new Error('required app-server host request unsupported: '+message.method));return;
    }
    const role=this.bindings.get(p.threadId);
    if(!role){if(message.id!==undefined)this.rpc.respond(message.id,toolResult(rejected('unbound_request')));return;}
    const state=this.roles[role];
    if(message.method==='turn/started'&&!this.stopped)this.scripts.beginTurn(this,role,p.turn?.id);
    if(!this.stopped)this.activity.observe(role,message);
    if(message.method==='rawResponseItem/completed'){
      if(!this.stopped)this.activity.capture(role,p,this.scripts.capture(this,role,p));
      return;
    }
    if(message.method==='rawResponse/completed')return;
    // One turn can contain many model requests. Queued player/role input does
    // not end a wait. Only new output from that turn can re-arm its notice.
    if(state?.overloadNoticeTurn && state.overloadNoticeTurn===p.turnId &&
      (message.method==='item/tool/call'||(message.method==='item/completed'&&p.item?.type==='agentMessage')))
      delete state.overloadNoticeTurn;
    if(message.method==='item/tool/call'){this.handleTool(role,message);return;}
    if(this.stopped)return;
    if(message.method==='turn/completed'&&p.turn?.id===(role==='operator'?this.operator:state)?.activeTurn)
      this.watch.cancel('turn_ended',role);
    if((message.method==='item/started'||message.method==='item/completed')&&p.item?.type==='userMessage')
      this.watch.presented(role,p.item);
    if(message.method==='error'&&p.willRetry===true&&p.error?.codexErrorInfo==='serverOverloaded'&&
      state?.threadId===p.threadId&&!state.retired&&!state.failed&&
      state.phase!=='unavailable'&&state.phase!=='stopped'&&text(p.turnId)&&
      (role==='operator'?this.operator:state)?.activeTurn===p.turnId&&state.overloadNoticeTurn!==p.turnId){
      state.overloadNoticeTurn=p.turnId;
      this.publish('model_overloaded',{role});
    }
    if((message.method==='item/started'||message.method==='item/completed')&&p.item?.type==='userMessage')
      this.observeExperienceInput(role,p);
    if(state?.selection?.use_max_context&&state.threadId===p.threadId){
      if(message.method==='turn/started')state.contextTurnId=p.turn?.id;
      if(message.method==='thread/tokenUsage/updated')this.observeContextWindow(role,state,p);
    }
    if(message.method==='thread/closed'||(message.method==='thread/status/changed'&&p.status?.type==='systemError')){
      this.roleUnavailable(role,new Error(message.method==='thread/closed'?'role thread closed':'role thread system error'));
      return;
    }
    if(message.method==='turn/completed'&&text(p.turn?.id)){
      const outcome=p.turn.status==='failed'?'failed':p.turn.status==='interrupted'?'aborted':'ended';
      this.loopbackProxy?.finishTurn?.(p.threadId,p.turn.id,outcome);
    }
    // Operator turn receipts are normally forwarded only to its driver. The
    // terminal experience phase still needs the exact public turn completion.
    if(message.method==='turn/started'&&this.experienceReviewStarts.has(p.threadId)){
      const {entry,episodeId}=this.experienceReviewStarts.get(p.threadId);
      if(text(p.turn?.id)&&!entry.expected_turn_id){
        entry.expected_turn_id=p.turn.id;
        this.markExperienceReviewTurn(p.threadId,p.turn.id,episodeId);
        this.experienceReviewStarts.delete(p.threadId);
      }
    }
    if(message.method==='turn/completed')this.experienceFinalizeTurnCompleted(role,p.threadId,p.turn);
    const newOperatorCompaction=role==='operator'&&message.method==='item/started'&&p.item?.type==='contextCompaction'&&
      text(p.item.id)&&!this.operator.seenCompactions.has(p.item.id);
    const operatorCompactionCompleting=role==='operator'&&message.method==='item/completed'&&p.item?.type==='contextCompaction'&&
      text(p.item.id)&&(this.operator.compaction?.id===p.item.id||
        (this.operator.protection?.itemId===p.item.id&&!this.operator.protection.compactionCompleted)||
        !this.operator.seenCompactions.has(p.item.id));
    if(role==='operator')this.operatorRpc?.emit('message',message);
    else{
      if(message.method==='turn/started'){
        if(state.activeTurn!==p.turn.id)state.tacticsWait?.cancel('turn_changed');
        state.activeTurn=p.turn.id;
      }
      if(message.method==='turn/completed'){
        if(state.activeTurn===p.turn.id)state.tacticsWait?.cancel('turn_ended');
        state.lastCompleted=p.turn.id;if(state.activeTurn===p.turn.id)state.activeTurn=null;
        if(role==='interaction'){
          const errors=this.cancelComputerUseApprovals(p.turn.id);
          if(errors.length)this.fatal(errors[0]);
          this.endComputerUseTurn(p.turn.id).catch(error=>this.fatal(error));
        }
        if(p.turn.status==='failed')this.roleUnavailable(role,new Error(p.turn.error?.message??'role turn failed'));
        else {
          this.finishRoleCompactionTurn(role,state,p.turn);
          this.updateTacticsDigestRetry({role,threadId:p.threadId,turnId:p.turn.id,
            phase:p.turn.status==='completed'?'turn_ended':'turn_cancelled'});
        }}
      if(message.method==='error'&&p.willRetry!==true)this.roleUnavailable(role,new Error(p.error?.message??'role unavailable'));
    }
    if(message.method==='turn/completed'){
      this.experienceReviewTurns.get(p.threadId)?.delete(p.turn?.id);
      if(state.lastUserInput?.turnId===p.turn?.id)delete state.lastUserInput;
    }
    if(message.method==='item/started'&&p.item?.type==='contextCompaction'){
      const accepted=role==='operator'?newOperatorCompaction:state.beginCompaction(p.item.id,p.turnId);
      if(accepted){this.watch.cancel('compaction',role);
        this.invalidateNotebook(role);if(role==='operator')state.phase='compacting';
        if(this.session)this.session.rolePreparing(role).catch(error=>this.session.fault(error.message));
        if(role==='tactics'){this.mode='autonomous';this.plans.clear();}
        this.publishStatus(role,'compacting');
        this.publishRoleCompactionNotice(role,state.compaction?.episodeId,false);}
    }
    if(message.method==='item/completed'&&p.item?.type==='contextCompaction'){
      if(role==='operator'){
        if(operatorCompactionCompleting){
          const completedWithoutPause=this.operator.lastCompactionWithoutPause===p.item.id;
          state.phase=completedWithoutPause?'active':'recovering';
          this.publishStatus(role,state.phase);
          if(completedWithoutPause&&this.session)this.session.rolePrepared().catch(error=>this.session.fault(error.message));
        }
      }
      else this.finishRoleCompaction(role,state,p.item.id);
    }
    if(message.method==='item/completed'&&p.item?.type==='agentMessage'){
      // Keep legacy messages without a phase visible, but never present interim
      // commentary (or an unknown explicit phase) as a player's answer.
      const data={role,text:p.item.text,phase:p.item.phase??null};
      const answer=data.phase===null||data.phase==='final_answer';
      const type=answer?'assistant':'agent_commentary';
      if(answer&&role==='interaction'&&text(data.text)){
        this.recentPlayerChat.push({role:'interaction',text:data.text,at_utc:new Date().toISOString()});
        this.recentPlayerChat=this.recentPlayerChat.slice(-24);
      }
      if(answer)this.publish('assistant',data);
      else this.publish('diagnostic',{type,...data});
      this.record(type,data).catch(error=>this.fatal(error));
    }
    if(message.method==='item/completed'&&p.item?.type==='reasoning'){
      // Completed items contain the full text; using them avoids buffering or
      // displaying every delta again. Never forward opaque/encrypted metadata.
      const parts=[...(Array.isArray(p.item.summary)?p.item.summary:[]),
        ...(Array.isArray(p.item.content)?p.item.content:[])].filter(value=>typeof value==='string'&&value.length);
      if(parts.length){const data={role,item_id:p.item.id,text:parts.join('\n\n')};
        this.publish('diagnostic',{type:'agent_reasoning',...data});
        this.record('agent_reasoning',data).catch(error=>this.fatal(error));}
    }
  }
  respondTool(id,result){
    this.activity.endTool(null,null,id,result);
    try{return this.rpc.respond(id,result);}catch(error){if(!this.stopped)this.fatal(error);}
  }
  createApiFeedbackWorker(path){
    return new Worker(new URL('./api_feedback_worker.mjs',import.meta.url),{workerData:{path},execArgv:[]});
  }
  queueApiFeedback(role,{threadId,turnId,arguments:args}){
    if(!plainObject(args)||!Object.hasOwn(args,'text')||!text(args.text)||Object.keys(args).length!==1)
      return rejected('invalid_api_feedback');
    const state=this.roles[role],driver=role==='operator'?this.operator:state;
    if(this.stopped||!state||state.threadId!==threadId||this.bindings.get(threadId)!==role||
        state.retired||state.failed||['stopped','unavailable'].includes(state.phase))
      return rejected('stale_api_feedback_role');
    const turn_id=turnId??driver?.activeTurn??null;
    if(turn_id&&((driver?.activeTurn&&driver.activeTurn!==turn_id)||
        (driver?.lastCompletedTurn??driver?.lastCompleted)===turn_id))return rejected('stale_api_feedback_turn');
    const scope=feedbackScope(this);
    const input=turn_id&&state.feedbackInput?.turn_id===turn_id?state.feedbackInput:null;
    if(input&&(input.route_epoch!==scope.route_epoch||input.episode_id!==scope.episode_id||
        (input.run_ref&&scope.run_ref&&input.run_ref!==scope.run_ref)))return rejected('stale_api_feedback_episode');
    const unavailable={status:'unavailable',reason:'api_feedback_log_unavailable',automatic_retry:false};
    if(!this.store?.file||!this.store.path||this.apiFeedbackUnavailable)return unavailable;
    // The normal event/communication log tail gates gameplay and shutdown.
    // Never enqueue optional feedback there, even to report a writer error.
    try{
      if(!this.apiFeedbackWriter){
        this.apiFeedbackPath=join(dirname(this.store.path),`events-${randomUUID()}.jsonl`);
        const worker=this.createApiFeedbackWorker(this.apiFeedbackPath);
        const disable=()=>{this.apiFeedbackUnavailable=true;};
        worker.on('error',disable);
        worker.once('exit',disable);
        worker.unref();
        this.apiFeedbackWriter=worker;
      }
      this.apiFeedbackWriter.postMessage({at_utc:new Date().toISOString(),text:args.text,role,thread_id:threadId,turn_id,
        session_id:this.runtimeRoot?basename(this.runtimeRoot):null,main_log:basename(this.store.path),
        ...scope,action_seq:this.actionSeq,
        role_input_id:input?.role_input_id??null,delivery_ids:input?.delivery_ids??[]});
      return {status:'queued',automatic_retry:false};
    }catch{
      this.apiFeedbackUnavailable=true;
      return unavailable;
    }
  }
  configureDelivery(role,{threadId,turnId,arguments:args}){
    const state=this.roles[role],sink=role==='operator'?this.operator:state;
    if(!sink?.delivery||state?.threadId!==threadId||this.bindings.get(threadId)!==role||
      !turnId||sink.activeTurn!==turnId||state.retired||state.failed||sink.failed||sink.closing||
      this.stopped||this.session?.stopped)return rejected('delivery_context_changed');
    const policy=sink.delivery,change=policy.change(args);
    if(!change)return rejected('invalid_delivery_settings');
    const {previous,closed,reopened}=change,settings=policy.settings();
    if(!closed.length&&!reopened.length)return settings;
    if(role==='tactics'){
      this.tacticsDigest.deliveryChanged(previous);
      state.tacticsWait.deliveryChanged(previous);
    }else sink.deliveryChanged(previous);
    this.record('role_delivery_changed',{role,thread_id:threadId,run_ref:this.runRef,...settings})
      .catch(error=>this.fatal(error));
    if(!reopened.length||!this.runRef)return settings;
    const run=this.runRef,session=this.session,episode=session?.episodeId,binding=sink.gameHostBinding;
    const guard=()=>!this.stopped&&this.roles[role]===state&&!state.retired&&!state.failed&&
      this.session===session&&!session?.stopped&&session?.episodeId===episode&&this.runRef===run&&
      (role!=='operator'||this.operator===sink&&sink.gameHostBinding===binding&&!binding?.retiring);
    // Serialize refresh behind pending observations. Rebuild current state at
    // the head of the queue, never walk an event log or repeat a command.
    const delivery=role==='operator'?sink.deliver('[]',{guard,restore:previous}):
      sink.deliver([],{guard,rebase:true,restore:()=>{
        if(this.tacticsDigest.runRef!==run)return [];
        return this.tacticsDigest.recoveryRecords({actionSeq:this.actionSeq,currentOnly:true})
          .filter(r=>r.source==='tactics_macro_digest'?!this.holdsTacticsDigest():!previous.allowsSource(r.source))
          .map(r=>({...r,restored_from_cache:true,observation_time_preserved:true,
            temporal:'cached_observation_not_new_observation'}));
      }});
    // The normal role tail already owns delivery failure and cancellation.
    delivery.catch(()=>{});
    return {...settings,refresh:'queued'};
  }
  handleTool(role,message){
    const p=message.params,args=p.arguments;
    if(this.stopped||p.namespace!=null&&p.namespace!=='')return this.respondTool(message.id,toolResult(rejected('client_stopped_or_wrong_namespace')));
    const key=p.threadId+':'+(p.callId??message.id);
    if(p.tool==='scapi_script'){
      // Private storage uses its own worker and durable save IDs. Neither the
      // game action queue nor the shared call cache should hold source text.
      if(!roleTools(role).some(tool=>tool.name===p.tool))
        return this.respondTool(message.id,toolResult(rejected('role_tool_not_allowed')));
      this.scripts.request(this,role,p,String(p.callId??message.id)).then(
        result=>this.respondTool(message.id,toolResult(result)),
        ()=>this.respondTool(message.id,toolResult({status:'unavailable',reason:'script_store_unavailable'})));
      return;
    }
    if(p.tool==='api_feedback'){
      // Never evict an action's duplicate guard or wait on another tool's
      // receipt. These synchronous receipts contain no feedback text.
      const receipts=this.apiFeedbackReceipts??=new Map();
      let receipt=receipts.get(key);
      if(receipt?.id===message.id)return;
      if(!receipt){
        const allowed=roleTools(role).some(tool=>tool.name===p.tool);
        receipt={id:message.id,result:toolResult(allowed?this.queueApiFeedback(role,p):rejected('role_tool_not_allowed'))};
        receipts.set(key,receipt);
        if(receipts.size>MAX_TRACKED_ROLE_CALLS)receipts.delete(receipts.keys().next().value);
      }
      // AppServerRpc owns transport failure reporting. An optional receipt
      // cannot start its own fatal shutdown or automatic retry.
      try{this.rpc.respond(message.id,receipt.result);}catch{}
      return;
    }
    if(this.calls.has(key)){const previous=this.calls.get(key);if(previous.id!==message.id)previous.task.then(result=>this.respondTool(message.id,result));return;}
    if(!roleTools(role).some(tool=>tool.name===p.tool))return this.respondTool(message.id,toolResult(rejected('role_tool_not_allowed')));
    if(role==='operator'&&['scapi_action','scapi_reference','scapi_context_ready'].includes(p.tool)){
      if(p.tool==='scapi_action'&&(this.mode==='protected'||this.session&&!this.session.actionsAllowed))
        return this.respondTool(message.id,toolResult(rejected('session_gameplay_not_released')));
      if(p.tool==='scapi_context_ready'&&this.roleIncident)
        return this.respondTool(message.id,toolResult(rejected('role_fault_protection_not_recovered')));
      if(p.tool==='scapi_action'&&!GAME_ACTIONS.includes(args?.op))return this.respondTool(message.id,toolResult(rejected('not_a_game_action')));
      if(p.tool==='scapi_action'&&this.operator.transport&&!this.gameConfigurationReady)
        return this.respondTool(message.id,toolResult(rejected('play_configuration_not_confirmed')));
      if(!this.operator.transport&&(p.tool==='scapi_action'||p.tool==='scapi_reference'&&args?.source&&args.source!=='manual'))
        return this.respondTool(message.id,toolResult({status:'unavailable',reason:'game_not_connected'}));
      this.trackCall(key,{id:message.id,task:Promise.resolve(toolResult(rejected('duplicate_operator_tool_no_replay')))});
      this.operatorRpc.emit('message',message);return;
    }
    const task=(async()=>{
      if(!args||typeof args!=='object'||Array.isArray(args))return toolResult(rejected('invalid_arguments'));
      let result;
      if(p.tool==='scapi_delivery')result=this.configureDelivery(role,p);
      else if(p.tool==='scapi_watch')result=await this.watch.begin(role,args,p.turnId);
      else if(p.tool==='scapi_action_control')result=this.watch.control(args,p.turnId);
      else if(p.tool==='scapi_wait_for_update'){
        const wait=this.roles.tactics?.tacticsWait;
        const peer=wait?.role.activeTurn===p.turnId&&this.watch.consume(role);
        result=peer?{status:'woken',triggered_by:'role_message',message_id:peer,elapsed_ms:0}:
          wait&&wait.role.threadId===p.threadId?
          await wait.begin(args,p.turnId,p.callId??message.id):rejected('tactics_wait_unavailable');
      }else if(p.tool==='scapi_send')result=await this.route(role,args);
      else if(p.tool==='scapi_session_ready')result=this.session?await this.session.ready(role,args):rejected('session_supervisor_unavailable');
      else if(p.tool==='scapi_player_intent')result=this.session?await this.session.interpretPlayerIntent(role,args):rejected('session_supervisor_unavailable');
      else if(p.tool==='scapi_player_command')result=this.session?await this.session.executePlayerCommand(role,args):rejected('session_supervisor_unavailable');
      else if(p.tool==='scapi_session_observation'){
        if(!this.session)result=rejected('session_supervisor_unavailable');
        else if(args.event==='session_status')result=Object.keys(args).length===1?
          {status:'observed',...this.playerSessionStatus()}:rejected('invalid_session_status_arguments');
        else try{result=await this.session.observation(role,args);}catch(error){result=await this.session.fault(error.message);}
      }
      else if(p.tool==='scapi_experience'){
        const offline=!this.connected;
        const mutation=!ragRead(args.operation)&&args.operation!=='list';
        if(mutation)this.invalidateNotebook(role);
        try{result=await this.experienceForTool(role,args,p.threadId,p.turnId);}
        finally{
          if(mutation){
            this.invalidateNotebook(role);
            if(this.notebooks.worker&&(result?.written===true||['deleted','promoted'].includes(result?.status)))void this.warmNotebook(role);
          }
        }
        try{
          this.record('role_experience_result',{role,
            operation:typeof args.operation==='string'?args.operation:null,
            scope:typeof result?.scope==='string'?result.scope:(typeof args.scope==='string'?args.scope:null),
            status:typeof result?.status==='string'?result.status:null,
            reason:typeof result?.reason==='string'?result.reason:null,
            detail:typeof result?.detail==='string'?result.detail:null,
            ...(ragRead(args.operation)?{retrieval_mode:result?.mode??null,
              degraded:result?.degraded===true,elapsed_ms:result?.elapsed_ms??null,
              entry_count:result?.entries?.length??0}:{}),
            written:result?.written===true,
            entry_id:typeof result?.entry_id==='string'?result.entry_id:null,
            offline}).catch(()=>{});
        }catch{}
      }
      else if(p.tool==='scapi_save_context')result=await this.saveContext(role,args);
      else if(p.tool==='scapi_tactical_checkpoint')result=await this.tacticalCheckpoint(role,args);
      else if(p.tool==='scapi_defeat_recovery')result=await this.defeatRecoveryDecision(role,args);
      else if(p.tool==='scapi_role_ready')result=await this.readyRole(role,args,p.turnId);
      else if(p.tool==='scapi_accept_handover')result=this.acceptHandover(role,args);
      else if(p.tool==='scapi_reference'){
        const {source='manual',...request}=args;
        if(source==='manual')result=readPlayerReference(request);
        else if(['knowledge','tips','terrain','minimap'].includes(source)&&this.operator?.transport)
          result=(await this.operator.transport.request({op:'reference_read',args})).result;
        else result={status:'unavailable',reason:'reference_unavailable'};
        if(source==='minimap')return minimapToolResult(result,role);
      }else result=rejected('unsupported_tool');
      return toolResult(result);
    })().catch(error=>toolResult({status:'unavailable',reason:'host_tool_failed',error:safeErrorMetadata(error),automatic_retry:false}));
    this.trackCall(key,{id:message.id,task});task.then(result=>this.respondTool(message.id,result));
  }
  fatal(error){
    this.publish('diagnostic',{error:safeErrorMetadata(error)});if(!this.stopped)this.stop('runtime_failure').catch(()=>{});
  }
  interruptTurn(threadId,turnId){return this.rpc.request('turn/interrupt',{threadId,turnId});}
  async closeLoopbackProxy(){
    const proxy=this.loopbackProxy;
    this.loopbackProxy=null;
    if(proxy)await proxy.close();
  }
  shutdownRuntime(){
    if(this.runtimeCloseTask)return this.runtimeCloseTask;
    this.runtimeCloseTask=(async()=>{
      try{
        const child=this.rpc?.child;
        if(!child)return {verified:true,status:'not_started'};
        if(typeof child.once!=='function'||typeof child.removeListener!=='function')throw new Error('app-server child lifecycle unavailable');
        const exited=()=>child.exitCode!=null||child.signalCode!=null;
        const waitExit=()=>new Promise(resolveExit=>{
          if(exited()){resolveExit(true);return;}
          const done=()=>{clearTimeout(timer);child.removeListener('close',done);resolveExit(true);};
          const timer=setTimeout(()=>{child.removeListener('close',done);resolveExit(false);},this.runtimeCloseTimeoutMs);
          child.once('close',done);
          if(exited())done();
        });
        let forced=false;
        // This is the exact app-server ChildProcess held by this session. Never
        // discover or kill a PID by name, and never kill the game/native host.
        if(!exited()){
          try{child.stdin?.end();}catch{}
          if(!await waitExit()){
            if(!Number.isSafeInteger(child.pid)||child.pid<1||typeof child.kill!=='function')throw new Error('app-server process identity unavailable');
            forced=true;child.kill();
            if(!await waitExit())throw new Error('app-server exit unconfirmed');
          }
        }
        return {verified:true,status:'exited',forced,exit_code:child.exitCode??null,signal:child.signalCode??null};
      }finally{
        try{await this.closeLoopbackProxy();}catch{}
      }
    })();this.runtimeCloseTask.catch(()=>{});return this.runtimeCloseTask;
  }
  computerUseReleaseOutcome(result){
    if(result?.state==='released'&&result.admission===false)
      return {confirmed:true,warning:null};
    const cleanup=result?.cleanup,remaining=cleanup?.remaining;
    // A historical tracking/disconnect warning is non-fatal when admission is
    // closed and the exact process cleanup still proves zero live CU children.
    if(result?.admission===false&&Array.isArray(remaining)&&remaining.length===0&&
      cleanup?.zeroRemainingConfirmed!==false)
      return {confirmed:true,warning:{type:'computer_use_cleanup_warning',stage:'computer_use',
        state:typeof result.state==='string'?result.state:'unknown',
        reason:typeof cleanup.failedReason==='string'?cleanup.failedReason:
          (typeof result.failedReason==='string'?result.failedReason:'CU_HISTORICAL_TRACKING_WARNING'),
        remaining:0}};
    return {confirmed:false,warning:null};
  }
  pendingOpeningDialogueRecords(){
    const records=[];
    for(const record of this.openingDialogueDelivery?.records??[]){
      if(typeof record?.text==='string'&&record.text.trim())records.push(record);
    }
    try{for(const record of this.session?.peekPendingOpeningDialogues?.()??[]){
      if(typeof record?.text==='string'&&record.text.trim())records.push(record);
    }}catch{}
    return records;
  }
  stopMomentContext(runRoot=null){
    const briefing=this.episodeBriefing??{};
    if(text(briefing.briefing_text)||text(briefing.objectives_text)||
      Array.isArray(briefing.in_game_objectives)&&briefing.in_game_objectives.length)return true;
    if(typeof this.session?.briefing==='string'&&this.session.briefing.trim())return true;
    if(Array.isArray(this.recentPlayerChat)&&this.recentPlayerChat.length)return true;
    if(Array.isArray(this.recentRoleComms)&&this.recentRoleComms.length)return true;
    if(this.pendingOpeningDialogueRecords().length)return true;
    try{if(Object.keys(this.snapshotFilesForSave(runRoot)).length)return true;}catch{}
    return false;
  }
  stopStageWarning(stage,error){
    const metadata=safeErrorMetadata(error);
    return {type:'stop_stage_warning',stage,reason:'non_critical_cleanup_failed',
      ...(typeof metadata?.message==='string'?{message:metadata.message}:{}),
      ...(typeof metadata?.code==='string'?{code:metadata.code}:{}),
      ...(metadata?.outcomeUnknown===true?{outcomeUnknown:true}:{})};
  }
  stop(reason='human_stop'){
    if(this.stopTask){
      // An external teardown may deliberately replace the terminal task (for
      // example a test that already consumed the rejection). Honor that exact
      // task instead of re-running a cleanup generation against a retired run.
      if(this.stopTaskRef&&this.stopTask!==this.stopTaskRef)return this.stopTask;
      const child=this.rpc?.child;
      if(this.stopSettledSuccess)return this.latestStopTask??this.stopTask;
      if(this.stopCleanupRecheck?.running)return this.stopCleanupRecheck.task;
      if(this.stopCleanupRecheck?.phase==='complete'&&this.latestStopTask)return this.latestStopTask;
      if(this.stopped&&child&&(child.exitCode!=null||child.signalCode!=null))return this.retryStopCleanup();
      // A prior bounded Stop may have rejected while the exact app-server was
      // still present. Never cache that rejection forever: give the same
      // runtime one fresh bounded shutdown/recheck generation.
      if(this.stopped&&this.stopSettledError)return this.retryStopCleanup({allowRuntimeShutdown:true});
      return this.stopTask;
    }
    // Snapshot the fault/role state before session.stop()/operator.close()
    // rewrite phases. A human Stop during an existing fault stays abnormal.
    const autoSaveOutcome=(['runtime_failure','controller_disconnected','initialization_failed'].includes(reason)||
      this.session?.phase==='fault'||ROLES.some(role=>{
        const state=this.roles[role];return state?.phase==='unavailable'||state?.failed;
      }))?'abnormal':'normal';
    // Close the action gate synchronously, before persistence or model RPC waits.
    this.stopped=true;this.retiredEpisodeNotes=null;
    this.watch.cancel('stop');
    this.activity.stop();
    // Close admission now. Do not wait on optional disk I/O before revoking gameplay.
    this.scripts.close();
    this.roles.tactics?.tacticsWait?.reset('stop');
    // Best effort only. Close admission synchronously, never await the writer.
    try{this.apiFeedbackWriter?.postMessage(null);}catch{}
    this.episodeAutoSaveStopping=true;this.stopEpoch=(this.stopEpoch??0)+1;this.clearRouteTimers(reason);
    this.tacticsDigestRetry=null;this.tacticsDigestFlush=null;this.tacticsDigestDelivery=null;
    if(text(this.runRef))this.noteRunCompleted(this.runRef);
    // Invalidate all review turns before Stop can retire their threads.
    this.cancelExperienceFinalize('stop');
    // Snapshot the stop-moment context before session.stop() clears pending
    // briefing-room dialogue. This is the exact moment the human pressed Stop.
    const stopRunRoot=this.nativeGamePreparation?.runRoot??this.currentGameEvidence?.preparation?.runRoot??
      (this.episodeAutoSaveActive===true?this.episodeAutoSaveRunRoot:null);
    const stopOpeningDialogue=this.pendingOpeningDialogueRecords();
    const stopHasContext=this.episodeAutoSaveActive===true||this.stopMomentContext(stopRunRoot);
    this.openingDialogueDelivery=null;
    let resolveStop,rejectStop;
    // Reserve ownership before any callback can reenter Stop or throw.
    this.stopTask=new Promise((resolve,reject)=>{resolveStop=resolve;rejectStop=reject;});this.stopTask.catch(()=>{});
    this.stopTaskRef=this.stopTask;
    this.stopSettled=false;this.stopSettledError=false;this.stopSettledSuccess=false;
    this.stopWarnings=[];this.stopPersistence=null;
    this.stopTask.then(()=>{this.stopSettled=true;this.stopSettledSuccess=true;},
      ()=>{this.stopSettled=true;this.stopSettledError=true;});
    this.setBindingRetryAvailability(false);
    if(stopHasContext&&this.episodeAutoSaveActive!==true)
      this.markEpisodeAutoSaveActive({episodeId:this.session?.episodeId??this.episodeAutoSaveEpisodeId,
        runRoot:stopRunRoot});
    const tasks=[],runtimeBarriers=[],warnings=[];
    const start=(stage,work)=>{
      let task;try{task=Promise.resolve(work());}catch(error){task=Promise.reject(error);}
      // Every stage starts immediately, even if another stage throws. Bound the
      // receipt separately; timeout never means cleanup was completed.
      let timer;
      const bounded=Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(stage+' cleanup timeout')),this.stopTimeoutMs);})])
        .then(value=>({stage,status:'fulfilled',value}),error=>({stage,status:'rejected',error}))
        .finally(()=>clearTimeout(timer));
      tasks.push(bounded);return bounded;
    };
    start('notebook_retrieval',()=>this.notebooks.close());
    start('session',()=>this.session?.stop());clearInterval(this.phaseTimer);this.phaseTimer=null;
    // Stop inference immediately, even if another cleanup stage is waiting
    // for a worker receipt. RPC and native withdrawal still take their normal paths.
    start('inference_proxy',()=>this.closeLoopbackProxy());
    if(this.terminalExperienceWrites.size)
      start('terminal_experience_writes',()=>Promise.allSettled(this.terminalExperienceWrites));
    const preparation=this.nativeGamePreparation;
    const nativeRequired=!!(this.operator?.transport||this.operator?.transportReady||this.currentGameEvidence);
    let resolveNativeExit,rejectNativeExit;
    const nativeExit=new Promise((resolve,reject)=>{resolveNativeExit=resolve;rejectNativeExit=reject;});nativeExit.catch(()=>{});
    if(!nativeRequired)resolveNativeExit({not_started:true});
    let preparationTask;
    if(preparation){preparationTask=start('native_preparation',async()=>{
      // stop() closes preparation admission before its first await. A helper
      // installed before worker attachment still needs its own withdrawal proof.
      const exit=await preparation.stop({nativeExit});
      if(exit?.not_installed===true)return exit;
      this.nativeCleanupExit=exit;
      if(!nativeCleanupConfirmed(exit))throw new Error('native preparation cleanup unconfirmed');
      return exit;
    });runtimeBarriers.push(preparationTask);}
    this.computerUseReady=false;
    start('computer_use_approvals',()=>{const errors=this.cancelComputerUseApprovals();if(errors.length)throw errors[0];});
    start('computer_use_grants',()=>this.computerUse?.clearSessionApps?.());
    runtimeBarriers.push(start('computer_use',()=>this.computerUse?.lifecycle?Promise.resolve(this.computerUse.lifecycle.close()).then(result=>{
      const outcome=this.computerUseReleaseOutcome(result);
      if(!outcome.confirmed){
        this.publish('diagnostic',{type:'computer_use_cleanup_unconfirmed',state:result?.state??'unknown',
          failed_reason:result?.failedReason??'original_process_exit_not_verified',cleanup:result?.cleanup??null});
        throw new Error('Computer Use process cleanup unconfirmed');}
      if(outcome.warning)warnings.push(outcome.warning);
      return result;
    }):this.endComputerUseTurn(this.roles.interaction?.activeTurn,'Interrupt')));
    if(this.modelLock.locked)this.modelLock={locked:true,phase:'stopping'};
    for(const role of ['interaction','tactics'])start(role+'_input',()=>this.roles[role]?.close());
    const operatorTask=start('operator',async()=>{
      try{const closed=await this.operator?.close();if(this.roles.operator)this.roles.operator.phase='stopped';return closed;}
      catch(error){
        // A worker may exit before it creates worker-owned.json. Only a fully
        // verified fallback can recover that abnormal worker-exit cleanup error.
        if(error?.code==='host_exit_failed'&&preparationTask){
          const fallback=await preparationTask;
          if(fallback.status==='fulfilled'&&nativeCleanupConfirmed(fallback.value)){
            this.publish('diagnostic',{type:'native_worker_exit_recovered',native_cleanup_verified:true});
            return {status:'worker_exit_recovered'};
          }
        }
        throw error;
      }
    });
    // Configuration/model locks alone do not mean a native host was spawned.
    // A started or pending transport must provide the original worker receipt.
    if(nativeRequired)runtimeBarriers.push(start('native_host',async()=>{
      let connectionError;
      try{await this.operator?.transportReady;}catch(error){connectionError=error;}
      // A retirement can have cleared the driver before its original evidence
      // stream has settled. Stop still owns that worker and its writers.
      const transport=this.operator?.transport??this.currentGameEvidence?.transport;
      if(!transport){
        if(connectionError){
          // The real connectHost exposes every spawned process as transport,
          // including spawn/readiness failures. No handle means pre-spawn failure.
          const exit={not_started:true};resolveNativeExit(exit);
          if(preparation)return exit;
        }
        const error=connectionError??new Error('native host cleanup unavailable');rejectNativeExit(error);throw error;
      }
      // A transport discovered after close() began must also run EOF cleanup.
      // The actual exit receipt carries private native withdrawal evidence.
      let exit;
      try{exit=await (this.operator?.transport===transport?this.operator.cleanupHost?.()??transport.endInput():transport.endInput());}
      catch(error){
        // cleanupHost rejects an abnormal process exit. Read the same cached
        // EOF/exit promise to distinguish an exited pre-owner worker from a live
        // or unknown worker; never launch a second worker or replay an action.
        try{exit=await transport.endInput();}
        catch{rejectNativeExit(error);throw error;}
      }
      this.nativeCleanupExit=exit;
      resolveNativeExit(exit);
      const binding=this.currentGameEvidence;
      const evidence=binding?.transport===transport?binding.evidence:null;
      if(evidence){
        const settled=await Promise.allSettled([evidence.workerExitProof,evidence.completion]);
        if(settled[0].status==='rejected')throw settled[0].reason;
        // A failed next-episode prerequisite stays failed. Stop itself still
        // uses the original withdrawal receipt and must wait for every writer.
        const completed=settled[1];
        if(completed.status==='fulfilled'&&nativeCleanupConfirmed(exit)&&
            binding.preparation===preparation&&isAbsolute(preparation?.runRoot??'')&&
            isAbsolute(completed.value.nextCleanup??''))
          this.gamePredecessor={nextFrom:preparation.runRoot,nextCleanup:completed.value.nextCleanup};
      }
      if(!nativeCleanupConfirmed(exit)&&!preparation)throw new Error('native game cleanup unconfirmed');
      return exit;
    }));
    start('login',()=>this.auth?.cancel(reason));
    for(const role of ['interaction','tactics'])start(role+'_interrupt',()=>{
      const state=this.roles[role];return state?.activeTurn?this.interruptTurn(state.threadId,state.activeTurn):undefined;});
    if(this.initializeTask)runtimeBarriers.push(start('initialization',async()=>{try{await this.initializeTask;}catch{if(!this.stopped)throw new Error('initialization cleanup failed');}
      // An initialization already in flight may have allocated CU after the
      // initial snapshot. Its late resources still belong to this stopped run.
      if(this.computerUse?.lifecycle){const result=await this.computerUse.lifecycle.close();
        const outcome=this.computerUseReleaseOutcome(result);
        if(!outcome.confirmed)throw new Error('Computer Use process cleanup unconfirmed');
        if(outcome.warning)warnings.push({...outcome.warning,stage:'initialization_computer_use'});}}));
    start('stop_record',()=>this.record('stop',{reason,stop_epoch:this.stopEpoch}));
    this.publish('status',{phase:'stopping',reason});
    (async()=>{
      // A log write or a missing interrupt ACK cannot keep an owned model
      // running. Only resource cleanup precedes its EOF/exit confirmation.
      await Promise.all(runtimeBarriers);
      // player_session.py flushes and closes its SQLite handles as part of the
      // operator worker close. Capture only after that exact close settles, so
      // VACUUM INTO sees a complete database rather than a live/WAL-only view.
      await operatorTask;
      const runRoot=stopRunRoot??this.nativeGamePreparation?.runRoot??this.currentGameEvidence?.preparation?.runRoot??null;
      const shouldCapture=stopHasContext||this.episodeAutoSaveActive===true;
      const workerClosed=this.nativeCleanupExit?.worker_exit_observed===true||
        nativeCleanupConfirmed(this.nativeCleanupExit);
      const capture=shouldCapture?this.captureLastEndedContext({reason,outcome:autoSaveOutcome,workerClosed,
        runRootOverride:runRoot,openingDialogue:stopOpeningDialogue}):
        {status:'skipped',reason:'no_active_episode'};
      this.episodeAutoSaveActive=false;
      const persistence={status:typeof capture?.status==='string'?capture.status:'skipped',
        ...(typeof capture?.reason==='string'?{reason:capture.reason}:{}),
        warnings:Array.isArray(capture?.snapshot_warnings)?capture.snapshot_warnings:[]};
      let runtime;
      let runtimeError;try{runtime=await this.shutdownRuntime();}catch(error){runtimeError=error;}
      const results=await Promise.all(tasks);
      if(runtimeError)results.push({stage:'app_server',status:'rejected',error:runtimeError});
      for(const row of results){
        if(row.status==='rejected'&&NON_CRITICAL_STOP_STAGES.has(row.stage))
          warnings.push(this.stopStageWarning(row.stage,row.error));
      }
      const errors=results.filter(row=>row.status==='rejected'&&!NON_CRITICAL_STOP_STAGES.has(row.stage));
      const nativeVerified=nativeCleanupConfirmed(this.nativeCleanupExit);
      this.stopWarnings=[...warnings];this.stopPersistence=persistence;
      // Unlock only after the original worker's complete withdrawal proof.
      // An app-server or worker process exit by itself cannot unlock this run.
      if(this.modelLock.locked)this.modelLock=nativeVerified&&!errors.length?{locked:false,phase:'stopped'}:
        {locked:true,phase:'cleanup_unconfirmed'};
      this.publish('status',{phase:errors.length?'cleanup_unconfirmed':'stopped',reason,
        runtime_cleanup_verified:runtime?.verified===true,failed_stages:errors.map(row=>row.stage),
        warnings:[...warnings],persistence,native_cleanup_verified:nativeVerified});
      if(errors.length){
        const failure=errors[0].error;
        if(failure&&typeof failure==='object'){
          failure.stop_stage=errors[0].stage;failure.warnings=[...warnings];failure.persistence=persistence;
          if(warnings.length)failure.status='cleanup_failed_with_warnings';
        }
        throw failure;
      }
      return {status:warnings.length?'stopped_with_warnings':'stopped',
        runtime_cleanup_verified:runtime?.verified===true,native_cleanup_verified:nativeVerified,
        warnings:[...warnings],persistence,
        ...(this.nativeCleanupExit?{native_cleanup:this.nativeCleanupExit.native_cleanup}:{})};
    })().then(resolveStop,rejectStop);return this.stopTask;
  }
  retryStopCleanup({allowRuntimeShutdown=false}={}){
    if(this.stopCleanupRecheck?.phase==='complete'&&this.stopCleanupRecheck.task)
      return this.stopCleanupRecheck.task;
    if(this.stopCleanupRecheck?.running)return this.stopCleanupRecheck.task;
    const attempt={generation:(this.stopCleanupGeneration??0)+1,phase:'pending',running:true};
    this.stopCleanupGeneration=attempt.generation;this.stopCleanupRecheck=attempt;
    const work=(async()=>{
      let original;try{original=await this.stopTask;}catch{}
      if(['stopped','stopped_with_warnings'].includes(original?.status)&&
        nativeCleanupConfirmed(this.nativeCleanupExit)===original.native_cleanup_verified)return original;
      if(!this.stopped)throw new Error('cleanup recheck requires stopped session');
      let child=this.rpc?.child;
      if(allowRuntimeShutdown&&(!child||(child.exitCode==null&&child.signalCode==null))){
        // The exact owned app-server gets one bounded fresh shutdown attempt.
        // A live or synthetic child that still refuses to exit never unlocks.
        try{await this.shutdownRuntime();}catch{}
        child=this.rpc?.child;
      }
      // No app-server handle at all means the runtime was never started; a
      // present but still-live handle must never be taken over.
      if(this.rpc&&child&&child.exitCode==null&&child.signalCode==null)
        throw new Error('cleanup recheck runtime exit unconfirmed');
      const warnings=[...(this.stopWarnings??[])];
      if(this.computerUse?.lifecycle){const cu=await this.computerUse.lifecycle.close();
        const outcome=this.computerUseReleaseOutcome(cu);
        if(!outcome.confirmed)throw new Error('cleanup recheck Computer Use exit unconfirmed');
        if(outcome.warning)warnings.push({...outcome.warning,stage:'cleanup_recheck_computer_use'});}
      // Stop may have already retired the operator while this recheck still
      // owns the original worker. Its evidence transport is the same actual
      // child process and carries the cached exit receipt.
      const transport=this.operator?.transport?.base??this.operator?.transport??
        this.currentGameEvidence?.transport?.base??this.currentGameEvidence?.transport;
      const worker=transport?.child;
      const nativeObligation=!!(worker||this.nativeGamePreparation||this.currentGameEvidence||this.nativeCleanupExit);
      if(nativeObligation){
        if(!worker||!transport.exitPromise||worker.exitCode==null&&worker.signalCode==null)
          throw new Error('cleanup recheck original worker exit unconfirmed');
        const exit=await transport.exitPromise;
        if(exit.worker_exit_observed!==true)throw new Error('cleanup recheck original close receipt unavailable');
        if(typeof this.nativeGamePreparation?.retryCleanup!=='function')throw new Error('cleanup recheck helper unavailable');
        const proof={source:'actual_child_close',exited:true,exitcode:worker.exitCode,worker_pid:worker.pid,
          worker_spawnfile:worker.spawnfile,worker_spawnargs:Array.isArray(worker.spawnargs)?[...worker.spawnargs]:[],
          worker_exit:exit};
        this.publish('status',{phase:'stopping',cleanup_recheck_generation:attempt.generation});
        const result=await this.nativeGamePreparation.retryCleanup({workerExitProof:proof});
        if(!nativeCleanupConfirmed(result))throw new Error('native cleanup recheck unconfirmed: '+(result?.native_cleanup_reason??'proof incomplete'));
        if(attempt.expired)throw new Error('late cleanup receipt; explicit recheck still required');
        this.nativeCleanupExit=result;
      }
      if(attempt.expired)throw new Error('late cleanup receipt; explicit recheck still required');
      this.modelLock={locked:false,phase:'stopped'};
      const persistence=this.stopPersistence??{status:'skipped',warnings:[]};
      const nativeVerified=nativeCleanupConfirmed(this.nativeCleanupExit);
      const receipt={status:warnings.length?'stopped_with_warnings':'stopped',
        runtime_cleanup_verified:true,native_cleanup_verified:nativeVerified,
        warnings:[...warnings],persistence,
        ...(this.nativeCleanupExit?.native_cleanup?{native_cleanup:this.nativeCleanupExit.native_cleanup}:{}),
        cleanup_recheck_generation:attempt.generation};
      this.stopWarnings=[...warnings];
      this.publish('status',{phase:'stopped',...receipt});return receipt;
    })();
    let timer;
    attempt.task=Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>{attempt.expired=true;reject(new Error('cleanup recheck timeout'));},this.stopTimeoutMs);})]);
    work.then(()=>{attempt.running=false;clearTimeout(timer);},()=>{attempt.running=false;clearTimeout(timer);});
    attempt.task.then(()=>{attempt.phase='complete';},error=>{attempt.phase='cleanup_unconfirmed';
      if(error&&typeof error==='object'){
        if(typeof error.stop_stage!=='string')error.stop_stage='cleanup_recheck';
        if(!Array.isArray(error.warnings))error.warnings=[...(this.stopWarnings??[])];
        if(!error.persistence)error.persistence=this.stopPersistence;
      }
      this.publish('status',{phase:'cleanup_unconfirmed',cleanup_recheck_generation:attempt.generation,
        native_cleanup_verified:false,reason:error?.message??'cleanup_recheck_failed'});});
    this.latestStopTask=attempt.task;attempt.task.catch(()=>{});return attempt.task;
  }
  close(){
    const generation=this.stopCleanupGeneration??0;
    this.clearRouteTimers('client_closed');
    if(!this.closeTask||this.closeStopGeneration!==generation){
      if(this.closeTask)(this.previousCloseTasks??=[]).push(this.closeTask);
      this.closeStopGeneration=generation;this.closeTask=this.finishClose();
    }
    return this.closeTask;
  }
  async finishClose(){
    let error;try{await this.stop('client_closed');}catch(value){error=value;}
    try{await this.shutdownRuntime();}catch(value){error??=value;}
    await this.scripts.close();
    await this.store?.close();if(error)throw error;return {status:'closed',native_cleanup_verified:nativeCleanupConfirmed(this.nativeCleanupExit)};
  }
}

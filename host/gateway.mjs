// The network surface is deliberately smaller than the local development broker.
// Paths, executables, prompts, SQL and raw app-server methods never cross it.
import {Buffer} from 'node:buffer';
import {ROLES} from './protocol.mjs';

const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const gameConnectErrors={
  local_diagnostics_only:'Connect the player desktop to the game computer before attaching to StarCraft.',
  relocated_game_attachment_unavailable:'The published native bridge cannot attach to the selected StarCraft installation path.',
  api_game_install_check_unavailable:'The selected API could not verify the StarCraft installation path. Check the API version and path on the game computer.',
  native_game_python_unavailable:'The game computer could not find its console Python worker.',
  native_game_binding_retry_not_available:'The host cannot safely retry the previous game attachment.',
  automatic_game_preparation_requires_menu_or_briefing:'The game must be in its menu or briefing before automatic preparation.',
  native_game_preparation_unconfirmed:'The native game preparation was unconfirmed. See the game computer host diagnostics before retrying.',
};
function keys(value,allowed,required=[]){if(!plain(value)||Object.keys(value).some(k=>!allowed.includes(k))||required.some(k=>!Object.hasOwn(value,k)))
  throw new Error('unsupported request fields');}
function string(value,maximum=2048){if(typeof value!=='string'||!value.trim()||Buffer.byteLength(value,'utf8')>maximum)
  throw new Error('invalid text field or byte limit exceeded');}
function selection(value){
  keys(value,['model','effort','use_max_context'],['model','effort']);
  string(value.model,128);string(value.effort,32);
  if(value.use_max_context!==undefined&&typeof value.use_max_context!=='boolean')
    throw new Error('invalid maximum context selection');
}
function page(value,maximum){keys(value,['cursor','limit']);
  if(value.cursor!==undefined)string(value.cursor);
  if(value.limit!==undefined&&(!Number.isSafeInteger(value.limit)||value.limit<1||value.limit>maximum))throw new Error('invalid page size');}
function saveContextPage(args){
  keys(args,['limit','offset','query']);
  if(args.limit!==undefined&&(!Number.isSafeInteger(args.limit)||args.limit<1||args.limit>200))
    throw new Error('invalid save context page size');
  if(args.offset!==undefined&&(!Number.isSafeInteger(args.offset)||args.offset<0))
    throw new Error('invalid save context page offset');
  if(args.query!==undefined&&(typeof args.query!=='string'||Buffer.byteLength(args.query,'utf8')>256))
    throw new Error('invalid save context query');
}
const STOP_WARNING_FIELDS=new Set(['type','stage','reason','state','message','code','remaining','outcomeUnknown']);
function stopText(value,maximum=1024){
  return typeof value==='string'?value.slice(0,maximum):null;
}
function stopWarnings(value){
  if(!Array.isArray(value))return [];
  const rows=[];
  for(const item of value.slice(0,16)){
    if(!plain(item))continue;
    const row={};
    for(const [key,field] of Object.entries(item)){
      if(!STOP_WARNING_FIELDS.has(key))continue;
      if(typeof field==='string')row[key]=field.slice(0,512);
      else if(typeof field==='number'&&Number.isFinite(field))row[key]=field;
      else if(typeof field==='boolean')row[key]=field;
    }
    if(Object.keys(row).length)rows.push(row);
  }
  return rows;
}
function stopPersistence(value){
  if(!plain(value))return null;
  const warnings=stopWarnings(value.warnings);
  const status=stopText(value.status,64);
  if(!status)return null;
  const reason=stopText(value.reason,256);
  return {status,...(reason?{reason}:{}),warnings};
}
function saveContextKey(value){
  if(typeof value!=='string'||!value.trim()||Buffer.byteLength(value,'utf8')>256||
    value.includes('\\')||value.includes('..')||
    /[\u0000-\u001f\u007f]/.test(value))throw new Error('invalid save context key');
  const parts=value.trim().split('/');
  if(parts.length!==1&&parts.length!==2)throw new Error('invalid save context key');
  for(const part of parts){
    const trimmed=part.trim();
    if(!trimmed||trimmed==='.'||trimmed==='..')throw new Error('invalid save context key');
  }
}

export function validateRequest(request){
  keys(request,['id','op','args'],['id','op']);
  if(!((typeof request.id==='string'&&/^[1-9]\d{0,14}$/.test(request.id))||
      (Number.isSafeInteger(request.id)&&request.id>0)))throw new Error('invalid request ID');
  const args=request.args??{};
  switch(request.op){
    case 'initialize':case 'restart_session':case 'account':case 'models':case 'cancel_login':case 'connect_game':case 'confirm_start':case 'continue_next_mission':case 'enter_human_takeover':case 'exit_human_takeover':case 'stop':case 'close':case 'status':
      keys(args,[]);break;
    case 'login':keys(args,['mode']);if(args.mode!==undefined&&args.mode!=='device_code')throw new Error('remote login requires device code');break;
    case 'start_roles':keys(args,['selections'],['selections']);keys(args.selections,ROLES,ROLES);
      for(const role of ROLES)selection(args.selections[role]);break;
    case 'set_selection':keys(args,['role','model','effort'],['role','model','effort']);
      if(!ROLES.includes(args.role))throw new Error('invalid role');selection({model:args.model,effort:args.effort});break;
    case 'set_knowledge_mode':keys(args,['mode'],['mode']);
      if(!['official_standard','isolated_scope'].includes(args.mode))throw new Error('invalid knowledge mode');break;
    case 'send':keys(args,['text'],['text']);string(args.text,64*1024);break;
    case 'learning_list':page(args,64);break;
    case 'learning_detail':keys(args,['token'],['token']);string(args.token);break;
    case 'experience_list':keys(args,['role','cursor','limit','scope','text_budget_bytes'],['role']);
      if(!ROLES.includes(args.role))throw new Error('invalid role');
      if(args.scope!==undefined&&!['all','global','episode'].includes(args.scope))throw new Error('invalid experience scope');
      if(args.cursor!==undefined&&!(Number.isSafeInteger(args.cursor)&&args.cursor>=0))throw new Error('invalid experience cursor');
      if(args.limit!==undefined&&(!Number.isSafeInteger(args.limit)||args.limit<1||args.limit>64))throw new Error('invalid page size');
      if(args.text_budget_bytes!==undefined&&(!Number.isSafeInteger(args.text_budget_bytes)||
        args.text_budget_bytes<1||args.text_budget_bytes>1048576))throw new Error('invalid experience text budget');break;
    case 'role_scripts':{
      if(!ROLES.includes(args.role))throw new Error('invalid role');
      const uid=v=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
      if(args.operation==='list'){
        keys(args,['role','operation','view','cursor','limit'],['role','operation','view']);
        if(!['saved','calls','versions'].includes(args.view)||(args.cursor!==undefined&&!uid(args.cursor))||
           (args.limit!==undefined&&(!Number.isSafeInteger(args.limit)||args.limit<1||args.limit>64)))
          throw new Error('invalid script list');
      }else{
        keys(args,['role','operation','id','offset'],['role','operation']);
        if(!['get','current'].includes(args.operation)||
           ((args.operation==='get'||args.id!==undefined||args.offset!==undefined)&&!uid(args.id))||
           (args.offset!==undefined&&(!Number.isSafeInteger(args.offset)||args.offset<0)))
          throw new Error('invalid script query');
      }
      break;
    }
    case 'communication_log':{
      if(args.newest_first!==true){page(args,100);break;}
      const {newest_first,known_sequences=[],...paging}=args;
      page(paging,100);
      if(!Array.isArray(known_sequences)||known_sequences.length>(paging.limit??32)||
          known_sequences.some(n=>!Number.isSafeInteger(n)||n<1))
        throw new Error('invalid communication page cache');
      break;
    }
    case 'history_status':keys(args,[]);break;
    case 'history_configure':
      keys(args,['enabled','limit_mib'],['enabled','limit_mib']);
      if(typeof args.enabled!=='boolean'||!Number.isSafeInteger(args.limit_mib)||
          args.limit_mib<1||args.limit_mib>1048576)throw new Error('invalid history settings');
      break;
    case 'history_clear':
      keys(args,['preview_token'],['preview_token']);
      if(typeof args.preview_token!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(args.preview_token))
        throw new Error('invalid history preview');
      break;
    case 'save_context_list':saveContextPage(args);break;
    case 'save_context_auto_status':saveContextPage(args);break;
    case 'save_context_delete':
      keys(args,['save_key'],['save_key']);saveContextKey(args.save_key);break;
    case 'save_context_bind_auto':
      keys(args,['save_key'],['save_key']);saveContextKey(args.save_key);break;
    case 'computer_use_approval':
      keys(args,['request_id','action','content'],['request_id','action']);
      if(typeof args.request_id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.request_id))throw new Error('invalid approval ID');
      if(!['accept','decline','cancel'].includes(args.action))throw new Error('invalid approval action');
      if(args.content!=null){
        if(args.action!=='accept'||!plain(args.content)||Object.keys(args.content).length>16)throw new Error('invalid approval content');
        for(const [k,v] of Object.entries(args.content)){
          if(!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)||!(['string','boolean','number'].includes(typeof v))||
             (typeof v==='number'&&!Number.isFinite(v))||(typeof v==='string'&&Buffer.byteLength(v,'utf8')>4096))throw new Error('invalid approval field');
        }
      }break;
    default:throw new Error('operation is not available in the game gateway');
  }
  if(Buffer.byteLength(JSON.stringify(request),'utf8')>128*1024)throw new Error('request exceeds gateway byte limit');
  return {id:request.id,op:request.op,args};
}

// Returns detach(), useful for tests. A lost controller revokes gameplay and
// closes this terminal session; it never silently resumes or replays a command.
export function attachGateway(peer,{client,hostSettings={},onTerminal=()=>{}}){
  let lastId=0,closing=false,terminal=false,closeTimer,closeResult='not_requested';const pending=new Set(),active=new Set();
  const lock=()=>({...client.modelLock??{locked:false,phase:'setup'}});
  const remote=()=>({game_prepared:hostSettings.game?.automatic===true||!hostSettings.game||!!(hostSettings.game?.config&&hostSettings.game?.episode)});
  function shutdown(reason,details={}){if(terminal)return;terminal=true;closing=true;
    // Bind the original stop before the host close callback can request its own
    // generic client_closed stop. Observe either failure form immediately.
    let stopTask;try{stopTask=Promise.resolve(client.stop(reason));}catch(error){stopTask=Promise.reject(error);}
    stopTask.catch(()=>{});
    try{Promise.resolve(onTerminal(reason,{...details,stopTask,close_result:closeResult})).catch(()=>{});}catch{}
  }
  function send(value){try{peer.send(JSON.parse(JSON.stringify(value)));}catch(error){shutdown('controller_backpressure_or_transport_failure',{transport_code:error?.code});peer.close();}}
  function status(){return {roles:client.status(),model_lock:lock(),remote:remote(),stopped:client.stopped===true,
    game_binding_retry_available:client.gameBindingRetryAvailable===true};}
  let subscribed;
  const event=value=>{
    // Once the paged view is subscribed, sending the same full body in a
    // second event is redundant and can exceed the transport frame limit.
    if(value.event==='route_notice'&&subscribed&&client.store===subscribed)return;
    if(!terminal)send(value);
  };client.on('event',event);
  function unsubscribe(){
    if(subscribed)subscribed.onCommunicationChanged=null;
    subscribed=null;
  }
  function communicationLog(args){
    const store=client.store;
    if(args.newest_first&&store?.communicationIndex&&subscribed!==store){
      unsubscribe();
      subscribed=store;
      store.onCommunicationChanged=(communication_id,version)=>{
        if(!terminal&&!closing&&!client.stopped&&client.store===store&&subscribed===store)
          send({event:'communication_changed',communication_id,version});
      };
    }
    return client.communicationLog(args);
  }
  const activity=()=>client.activitySession?{role_activity:{session_id:client.activitySession}}:{};
  const commands={
    initialize:async()=>{await client.initialize(hostSettings.initialize??{});return {...status(),...await client.account(),...activity(),
      ...(client.store?.communicationIndex?{communication_log:{newest_first:true,communication_id:client.store.communicationId}}:{})};},
    restart_session:async()=>({...await client.restartSession(),...activity()}),
    role_scripts:args=>client.roleScripts(args),
    login:()=>client.login({mode:'device_code'}),cancel_login:()=>client.cancelLogin(),account:()=>client.account(),models:()=>client.models(),
    status,start_roles:args=>client.startRoles(args),set_selection:args=>client.setSelection(args),
    set_knowledge_mode:args=>client.setKnowledgeMode(args),
    confirm_start:()=>client.confirmStart(),continue_next_mission:()=>client.continueNextMission(),
    enter_human_takeover:()=>client.enterHumanTakeover(),exit_human_takeover:()=>client.exitHumanTakeover(),
    send:args=>client.send(args),
    connect_game:()=>{
      if(hostSettings.gameSupportReason)throw new Error(hostSettings.gameSupportReason);
      if(!remote().game_prepared)throw new Error('game host is not prepared');
      return client.connectGame(hostSettings.game??{automatic:true});
    },
    learning_list:args=>client.learningList({...args,durable:true}),learning_detail:args=>client.learningDetail({...args,durable:true}),
    experience_list:({role,...args})=>client.experience(role,{...args,operation:'list'}),
    communication_log:communicationLog,stop:()=>client.stop('human_stop'),
    history_status:()=>client.historyStatus(),
    history_configure:args=>client.configureHistory(args),
    history_clear:args=>client.clearHistory(args),
    save_context_list:args=>client.listSaveContexts(args),
    save_context_delete:args=>client.deleteSaveContext(args),
    save_context_auto_status:args=>client.autoSaveContextStatus(args),
    save_context_bind_auto:args=>client.bindAutoSaveContext(args),
    computer_use_approval:args=>client.resolveComputerUseApproval(args),
    close:async()=>{closing=true;closeResult='pending';client.stop('client_closed').catch(()=>{});return client.close();},
  };
  const message=raw=>{
    let request,activeKey;
    try{request=validateRequest(raw);const next=Number(request.id);
      if(next<=lastId)throw new Error('replayed or out-of-order request ID');lastId=next;
      if(closing&&request.op!=='stop')throw new Error('game gateway is closing');
      if(!['initialize','restart_session','stop','close','status'].includes(request.op)&&!client.initialized)throw new Error('initialize first');
      const priority=['stop','close','cancel_login'].includes(request.op);
      if(pending.size>=16&&!priority)throw new Error('gateway busy; request was not executed');
      activeKey=request.op==='communication_log'?request.op+':'+client.store?.communicationId:
        request.op==='role_scripts'?request.op+':'+client.activitySession+':'+request.args.role:request.op;
      if(active.has(activeKey)&&request.op!=='send')throw new Error('same operation already pending');
      active.add(activeKey);
    }catch{send({id:typeof raw?.id==='string'||typeof raw?.id==='number'?raw.id:null,ok:false,
      error:{message:'Request rejected by the game gateway; no operation was executed.'}});return;}
    // Dispatch starts synchronously. Stop/config locks must not wait for an
    // unrelated model turn or for disk log paging.
    let result;try{result=commands[request.op](request.args);}catch(error){result=Promise.reject(error);}
    const task=Promise.resolve(result).then(value=>{if(terminal&&request.op.startsWith('history_'))return;if(request.op==='close')closeResult='completed';send({id:request.id,ok:true,result:value});},error=>{
      if(terminal&&request.op.startsWith('history_'))return;
      if(request.op==='close')closeResult='failed';
      if(request.op==='stop'){
        // A failed Stop is not a blind remote command failure: preserve the
        // structured cleanup receipt so the desktop can show warnings without
        // claiming the game was disconnected or requiring a reconnect.
        const warnings=stopWarnings(error?.warnings),persistence=stopPersistence(error?.persistence);
        send({id:request.id,ok:false,error:{
          message:stopText(error?.message)??'Stop cleanup unconfirmed',
          ...(typeof error?.stop_stage==='string'?{stage:error.stop_stage}:{}),
          ...(typeof error?.status==='string'?{status:error.status}:{}),
          ...(warnings.length?{warnings}:{}),
          ...(persistence?{persistence}:{}),
          outcomeUnknown:error?.outcomeUnknown===true,
        }});
        return;
      }
      if(request.op.startsWith('history_')){
        const expired=error?.message==='history_preview_expired';
        send({id:request.id,ok:false,error:{code:expired?'history_preview_expired':'history_unavailable',
          message:expired?'History changed. Refresh the preview before clearing.':'Could not access history. Refresh before trying again.'}});
        return;
      }
      if(request.op==='connect_game'&&Object.hasOwn(gameConnectErrors,error?.message)){
        send({id:request.id,ok:false,error:{code:error.message,message:gameConnectErrors[error.message],
          outcomeUnknown:error?.outcomeUnknown===true}});
        return;
      }
      send({id:request.id,ok:false,
        error:{message:'Game request failed; inspect the host status before retrying.',outcomeUnknown:error?.outcomeUnknown===true}});})
      .finally(()=>{active.delete(activeKey);pending.delete(task);if(request.op==='close'){
        // send() queues asynchronously. Let the frontend receive the close ACK
        // and disconnect itself; destroying now would discard that receipt.
        closeTimer=setTimeout(()=>{shutdown('client_close_timeout');peer.close();},2000);closeTimer.unref?.();}});
    // History acts on closed, Host-owned data only. A large preview must not
    // extend the controller's deadline for game and runtime withdrawal.
    if(request.op!=='close'&&!request.op.startsWith('history_'))pending.add(task);
  };
  peer.on('message',message);peer.once('close',result=>{clearTimeout(closeTimer);client.off('event',event);unsubscribe();
    shutdown(closeResult==='not_requested'?'controller_disconnected':'client_closed',{transport_code:result?.code});});
  return {detach(){peer.off('message',message);client.off('event',event);unsubscribe();},pending};
}

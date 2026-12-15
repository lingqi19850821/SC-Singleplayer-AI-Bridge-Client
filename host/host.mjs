// Notebook-only entry. Nothing starts on import; all paths come from its local
// trusted configuration, never from the remote UI.
import {readFile,stat} from 'node:fs/promises';
import {isAbsolute,resolve,dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {isIP} from 'node:net';
import {createInterface} from 'node:readline';
import {SessionClient} from './session_client.mjs';
import {HistoryStore} from './history.mjs';
import {HISTORY_PROFILE} from './history_profile.mjs';
import {attachGateway} from './gateway.mjs';
import {loadIdentity,createSecureServer} from '../shared/secure_transport.mjs';
import {apiRoot,configureGameApi,gameAttachmentFailure} from './game_api.mjs';
import {gamePython} from './native_game_host.mjs';

export async function loadHostSettings(path){
  if(!isAbsolute(path))throw new Error('host configuration requires an absolute local path');
  if((await stat(path)).size>64*1024)throw new Error('host configuration too large');
  const value=JSON.parse(await readFile(path,'utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['host','port','pfxPath','certificatePath','peerCertificatePath','initialize','game'].includes(k)))
    throw new Error('invalid local host configuration');
  // No implicit wildcard, public Internet listener, discovery or firewall edits.
  const parts=String(value.host).split('.').map(Number);
  const privateV4=parts.length===4&&parts.every(v=>Number.isInteger(v)&&v>=0&&v<=255)&&
    (parts[0]===10||parts[0]===172&&parts[1]>=16&&parts[1]<=31||parts[0]===192&&parts[1]===168||parts[0]===127&&parts[1]===0&&parts[2]===0&&parts[3]===1);
  if(!privateV4||isIP(value.host)!==4||!Number.isSafeInteger(value.port)||value.port<1024||value.port>65535)
    throw new Error('explicit private IPv4 and TCP port 1024..65535 required');
  for(const key of ['pfxPath','certificatePath','peerCertificatePath']){
    if(typeof value[key]!=='string'||!value[key])throw new Error('missing local certificate path');
    value[key]=resolve(dirname(path),value[key]);}
  return value;
}
const terminalReasons=new Set(['client_closed','controller_disconnected','controller_backpressure_or_transport_failure',
  'client_close_timeout','listener_failure','host_signal']);
const transportCodes=new Set(['peer_closed','local_closed','transport_error','heartbeat_timeout','heartbeat_queue_limit',
  'receive_buffer_limit','frame_size_limit','message_rate_limit','invalid_json','invalid_frame','invalid_heartbeat',
  'invalid_json_value','json_complexity_limit','message_must_be_object','message_too_large','unexpected_pong',
  'incomplete_frame_timeout','send_backpressure_timeout','peer_unauthorized','peer_pin_mismatch','peer_name_mismatch',
  'send_queue_limit','sequence_exhausted']);
export async function startHost(settings,{client=new SessionClient(),diagnostic=row=>process.stderr.write(JSON.stringify(row)+'\n')}={}){
  const identity=await loadIdentity(settings);
  let server,terminalTask;
  // Only internal enums leave this layer. Never persist external error messages,
  // command contents, account data or certificate paths, including before init.
  function emit(event,metadata){try{diagnostic({event,at_utc:new Date().toISOString(),...metadata});}catch{}}
  async function audit(event,metadata){
    emit(event,metadata);
    if(client.store?.file&&typeof client.record==='function'){
      try{await client.record(event,metadata);}catch{emit('host_audit_failed',{...metadata,failure:'event_store_write_failed'});}
    }
  }
  function terminate(reason,details={}){
    if(terminalTask)return terminalTask;
    // Bind ownership before stop or listener close can synchronously emit events
    // that reenter this terminal path.
    let finishTerminal;terminalTask=new Promise(resolve=>{finishTerminal=resolve;});
    const metadata={reason:terminalReasons.has(reason)?reason:'unknown',
      transport_code:transportCodes.has(details.transport_code)?details.transport_code:'unknown',native_cleanup_verified:false,
      close_result:['pending','completed','failed'].includes(details.close_result)?details.close_result:'not_requested',
      ...(['SIGINT','SIGTERM'].includes(details.signal)?{signal:details.signal}:{})};
    let stopTask=details.stopTask;
    if(!stopTask){try{stopTask=Promise.resolve(client.stop(metadata.reason));}catch(error){stopTask=Promise.reject(error);}}
    stopTask.catch(()=>{});
    let serverClose;try{serverClose=Promise.resolve(server?.closeAsync());}catch(error){serverClose=Promise.reject(error);}
    serverClose.catch(()=>{});
    const work=(async()=>{
      await audit('host_terminal',metadata);
      let receipt;
      try{
        receipt=await stopTask;
        const warningCount=Array.isArray(receipt?.warnings)?receipt.warnings.length:0;
        await audit('host_stop_completed',{...metadata,
          ...(receipt?.status==='stopped_with_warnings'?
            {stop_status:'stopped_with_warnings',warning_count:warningCount}:{})});
      }
      catch{await audit('host_stop_failed',{...metadata,failure:'stop_failed'});}
      try{
        const closed=await client.close();
        if(closed?.status==='closed'&&client.history&&!client.pending.size)
          client.finishHistory(client.current,receipt);
      }catch{await audit('host_close_failed',{...metadata,failure:'client_close_failed'});}
      try{await serverClose;}catch{await audit('host_listener_close_failed',{...metadata,failure:'listener_close_failed'});}
    })();work.then(()=>finishTerminal(),()=>finishTerminal());return terminalTask;
  }
  server=await createSecureServer({host:settings.host,port:settings.port,identity,
    onPeer:peer=>attachGateway(peer,{client,hostSettings:settings,onTerminal:terminate})});
  server.on('error',()=>{terminate('listener_failure');});
  return {server,client,terminate,get terminalTask(){return terminalTask;}};
}

const hostStates=new Set(['listening','connected','ready','cleanup','blocked','stopped']);
const hostStateReasons=new Set(['host_start_failed','address_in_use','listener_unavailable','cleanup_unconfirmed','cleanup_timeout']);
function managedState(onState,state,details={}){
  if(!hostStates.has(state))return;
  const value={event:'host_state',state,...(typeof details.host==='string'?{host:details.host}:{}),
    ...(Number.isInteger(details.port)?{port:details.port}:{}),
    ...(hostStateReasons.has(details.reason)?{reason:details.reason}:{})};
  try{onState(value);}catch{}
}

// This listener survives a clean controller retirement. Its replacement holders
// are empty: no runtime, model, CU or game is started by accepting a connection.
export async function startManagedHost(settings,{createClient=options=>new SessionClient(options),
  onState=row=>process.stdout.write(JSON.stringify(row)+'\n'),
  diagnostic=row=>process.stderr.write(JSON.stringify(row)+'\n'),cleanupTimeoutMs=12000}={}){
  if(!Number.isSafeInteger(cleanupTimeoutMs)||cleanupTimeoutMs<1)throw new Error('invalid managed cleanup timeout');
  let server,client,active,state='stopped',terminalTask,cleanupTask,operationEpoch=0;
  const emitState=(next,reason)=>{state=next;const address=server?.address();
    managedState(onState,next,{host:settings.host,port:address?.port??settings.port,reason});};
  const audit=(event,reason)=>{try{diagnostic({event,at_utc:new Date().toISOString(),
    reason:terminalReasons.has(reason)?reason:'unknown',native_cleanup_verified:false});}catch{}};
  async function boundedCleanup(work){
    let timer;
    try{return await Promise.race([Promise.resolve(work).catch(()=>({status:'cleanup_unconfirmed'})),
      new Promise(resolve=>{timer=setTimeout(()=>resolve({status:'cleanup_timeout'}),cleanupTimeoutMs);})]);}
    finally{clearTimeout(timer);}
  }
  function retire(ticket,details={}){
    if(ticket.retirement)return ticket.retirement;
    ticket.client.off('event',ticket.event);
    ticket.gateway?.detach();
    ticket.retirement=ticket.client.retireSession({stopTask:details.stopTask,pending:[...ticket.gateway?.pending??[]]});
    return ticket.retirement;
  }
  function controllerTerminal(ticket,reason,details={}){
    if(ticket.cleanup)return ticket.cleanup;
    // A shutdown owns all remaining cleanup; it must never prepare another holder.
    if(terminalTask)return retire(ticket,details);
    const epoch=++operationEpoch;emitState('cleanup');audit('managed_controller_cleanup',reason);
    ticket.cleanup=boundedCleanup(retire(ticket,details)).then(result=>{
      if(epoch!==operationEpoch||terminalTask)return result;
      if(result?.status!=='retired'){
        operationEpoch++;emitState('blocked',result?.status==='cleanup_timeout'?'cleanup_timeout':'cleanup_unconfirmed');
        return result;
      }
      try{const fresh=createClient({gamePredecessor:result.gamePredecessor});client=fresh;active=undefined;emitState('listening');}
      catch{operationEpoch++;emitState('blocked','cleanup_unconfirmed');}
      return result;
    });cleanupTask=ticket.cleanup;return ticket.cleanup;
  }
  function terminate(reason='host_signal',details={}){
    if(terminalTask)return terminalTask;
    let finish;terminalTask=new Promise(resolve=>{finish=resolve;});operationEpoch++;
    emitState('cleanup');audit('managed_host_terminal',reason);
    // Bind shutdown before closing sockets, since close reenters the controller path.
    const ticket=active??{client,event:()=>{}};
    let stopTask=details.stopTask;
    if(!stopTask){try{stopTask=Promise.resolve(client.stop(reason));}catch(error){stopTask=Promise.reject(error);}}
    stopTask.catch(()=>{});
    let serverClose;try{serverClose=Promise.resolve(server?.closeAsync());}catch{serverClose=Promise.reject(new Error('listener close failed'));}
    serverClose.catch(()=>{});
    const work=(async()=>{
      const retired=await retire(ticket,{stopTask});await serverClose;return retired;
    })();
    boundedCleanup(work).then(result=>{
      if(reason==='listener_failure')emitState('blocked','listener_unavailable');
      else if(result?.status==='retired')emitState('stopped');
      else emitState('blocked',result?.status==='cleanup_timeout'?'cleanup_timeout':'cleanup_unconfirmed');
      finish(result);
    });return terminalTask;
  }
  try{
    const identity=await loadIdentity(settings);client=createClient();
    server=await createSecureServer({host:settings.host,port:settings.port,identity,onPeer:peer=>{
      if(state!=='listening'||terminalTask){peer.close();return;}
      const ticket={client,peer};active=ticket;
      ticket.event=value=>{
        if(active!==ticket||terminalTask||!['connected','ready'].includes(state))return;
        if(value.event==='account'&&client.initialized&&!client.stopped)emitState('ready');
        else if(value.event==='status'&&['stopped','closed','ended','cleanup_unconfirmed'].includes(value.phase))emitState('connected');
      };
      client.on('event',ticket.event);emitState('connected');
      ticket.gateway=attachGateway(peer,{client,hostSettings:settings,
        onTerminal:(reason,details)=>controllerTerminal(ticket,reason,details)});
    }});
    server.on('error',()=>{terminate('listener_failure');});emitState('listening');
  }catch(error){
    emitState('blocked',error?.code==='EADDRINUSE'?'address_in_use':'host_start_failed');
    throw new Error(error?.code==='EADDRINUSE'?'address_in_use':'host_start_failed');
  }
  return {server,terminate,get client(){return client;},get state(){return state;},
    get cleanupTask(){return cleanupTask;},get terminalTask(){return terminalTask;}};
}

export function attachManagedInput(host,{input=process.stdin}={}){
  const lines=createInterface({input});let shutdownTask;
  const shutdown=()=>{
    if(shutdownTask)return shutdownTask;
    shutdownTask=Promise.resolve(host.terminate('host_signal')).finally(()=>{lines.close();input.pause();});
    return shutdownTask;
  };
  lines.on('line',line=>{
    // No paths, commands, signals or arbitrary method names from the GUI.
    try{const request=JSON.parse(line);
      if(request&&typeof request==='object'&&!Array.isArray(request)&&Object.keys(request).length===1&&request.op==='shutdown')shutdown();
    }catch{}
  });
  lines.on('close',shutdown);return {lines,shutdown,get shutdownTask(){return shutdownTask;}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.once('exit',code=>{process.stderr.write(JSON.stringify({event:'host_process_exit',at_utc:new Date().toISOString(),
    code:Number.isInteger(code)?code:null})+'\n');});
  const managed=process.argv[2]==='--managed';let managedFailureReported=false;
  try{const offset=managed?3:2;
    if(process.argv.length!==offset+4||process.argv[offset]!=='--config'||process.argv[offset+2]!=='--paths')
      throw new Error('invalid_host_arguments');
    const pathsFile=process.argv[offset+3];
    if(!isAbsolute(pathsFile)||(await stat(pathsFile).catch(()=>({size:Infinity}))).size>32768)
      throw new Error('game_paths_unavailable');
    const paths=JSON.parse(await readFile(pathsFile,'utf8'));
    await configureGameApi({api:paths?.api,exe:paths?.exe,
      state:join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'SCAPI','host-data')});
    const {host:address,port,pfxPath,certificatePath,peerCertificatePath}=await loadHostSettings(process.argv[offset+1]);
    const python=await gamePython(apiRoot()).catch(()=>null);
    const gameSupportReason=await gameAttachmentFailure(python);
    const settings={host:address,port,pfxPath,certificatePath,peerCertificatePath,gameSupportReason};
    // The paired Desktop never supplies a directory or chooses a build profile.
    let history=null;
    try{
      if(process.env.LOCALAPPDATA)
        history=new HistoryStore({root:join(process.env.LOCALAPPDATA,'SCAPI'),profile:HISTORY_PROFILE});
    }catch{
      // Unsupported storage (e.g. a redirected network profile) disables only history.
      process.stderr.write(JSON.stringify({event:'history_unavailable'})+'\n');
    }
    const createClient=options=>new SessionClient({...options,history});
    const host=managed?await startManagedHost(settings,{createClient,onState:row=>{
      if(row.state==='blocked')managedFailureReported=true;process.stdout.write(JSON.stringify(row)+'\n');
    }}):await startHost(settings,{client:createClient()});
    const {terminate}=host;
    const inputControl=managed?attachManagedInput(host):null;
    if(!managed)process.stderr.write(`SCAPI host listening on ${settings.host}:${settings.port}; paired controller only.\n`);
    process.once('SIGINT',()=>{inputControl?inputControl.shutdown():terminate('host_signal',{signal:'SIGINT'});});
    process.once('SIGTERM',()=>{inputControl?inputControl.shutdown():terminate('host_signal',{signal:'SIGTERM'});});
  }catch(error){
    const issues=new Set(['invalid_host_arguments','game_paths_unavailable','absolute_game_settings_required',
      'api_root_invalid','game_executable_invalid','game_state_must_be_outside_api']);
    const reason=issues.has(error?.message)?error.message:'host_start_failed';
    if(managed&&!managedFailureReported)managedState(row=>process.stdout.write(JSON.stringify(row)+'\n'),'blocked',{reason});
    process.stderr.write(JSON.stringify({event:'host_start_blocked',reason})+'\n');process.exitCode=1;
  }
}

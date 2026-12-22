// The Host persists source as data. Only the caller's existing Code Mode may use it.
import {Worker} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';

const string={type:'string',minLength:1};
export const SCRIPT_TOOL={type:'function',name:'scapi_script',
  description:'Optional private script library for your role. List saved functions, versions or prior exec calls. Get exact source by id. Save your own function, update with base_id, or retire the current version. No code is run by this tool. See scapi_reference topic script-library.',
  inputSchema:{type:'object',additionalProperties:false,required:['operation'],properties:{
    operation:{type:'string',enum:['list','get','save','retire']},
    view:{type:'string',enum:['saved','versions','calls']},query:string,session_id:string,
    cursor:string,limit:{type:'integer',minimum:1,maximum:64},
    id:string,name:string,source:string,description:string,base_id:string,
    dependencies:{type:'array',items:string},
  }}};

const unavailable=()=>({status:'unavailable',reason:'script_store_unavailable',automatic_retry:false});
const stale=()=>({status:'rejected',reason:'stale_script_binding',automatic_retry:false});

// Never accept a storage path, author or role from the model. Recheck the binding
// when returning a result, including a request still pending during a thread change.
function current(client,role,p){
  const state=client.roles[role],driver=role==='operator'?client.operator:state;
  return !client.stopped&&state&&client.bindings.get(p.threadId)===role&&state.threadId===p.threadId&&
    !state.retired&&!state.failed&&!['stopped','unavailable'].includes(state.phase)&&
    !!p.turnId&&driver?.activeTurn===p.turnId&&!!state.selection?.model;
}

export class ScriptLibrary {
  constructor(stateRoot,{onFailure=()=>{}}={}){
    this.root=stateRoot?join(stateRoot,'script-library'):null;
    this.session=randomUUID();
    this.onFailure=onFailure;
    this.pending=new Map();
    this.turns=new WeakMap();
    this.generation=0;
    this.sequence=0;
  }
  // Bind to the model and storage scope that started the turn. A settings
  // change must not move a late submission into the other library.
  beginTurn(client,role,turnId){
    const state=client.roles[role];
    if(!state||!turnId||this.turns.get(state)?.turn===turnId)return;
    this.turns.set(state,{turn:turnId,generation:this.generation,mode:client.knowledgeMode,captured:new Set(),
      model:state.selection?.model,effort:state.selection?.effort??null});
  }
  invalidateMode(){this.generation++;}
  request(client,role,p,callId,source){
    if(!current(client,role,p))return Promise.resolve(stale());
    const state=client.roles[role],binding=this.turns.get(state);
    const valid=()=>binding&&binding.turn===p.turnId&&binding.generation===this.generation&&
      binding.mode===client.knowledgeMode&&binding.model&&binding===this.turns.get(state);
    if(!valid())return Promise.resolve(stale());
    const ctx={role,mode:binding.mode,session:this.session,episode:client.session?.episodeId??null,
      thread:p.threadId,turn:p.turnId,callId,model:binding.model,effort:binding.effort,
      at:new Date().toISOString()};
    const call=source!==undefined;
    return this.send(ctx,call?{source}:p.arguments,call).then(result=>{
      // A fast cell can complete before the disk write. Its private receipt
      // belongs to the original archive, never to an Agent or another turn.
      if(call)return result;
      if(!current(client,role,p)||client.roles[role]!==state||!valid()){
        // Writes already committed still belong to the original scope. Report
        // their true outcome without returning any old private IDs or content.
        if(['saved','retired','outcome_unknown'].includes(result.status))
          return {status:result.status,previous_scope:true,automatic_retry:false};
        return stale();
      }
      return result;
    });
  }
  // Keep only the public JavaScript submitted for this tool. No outputs,
  // messages, model reasoning, environment data or pending runtime values.
  capture(client,role,p){
    const item=p.item;
    if(item?.type!=='custom_tool_call'||item.name!=='exec'||
       (item.namespace!=null&&item.namespace!==''&&item.namespace!=='functions')||
       typeof item.input!=='string'||!item.input.trim()||typeof item.call_id!=='string'||!item.call_id||
       !current(client,role,p))return;
    return this.request(client,role,p,item.call_id,item.input).then(result=>{
      if(result.status==='rejected'&&result.reason!=='stale_script_binding')this.warn();
      return result;
    });
  }
  // The authenticated Desktop may inspect public source, never submit code or
  // choose a file, session scope or SQL operation through this path.
  inspect(role,mode,args){
    if(!['list','get'].includes(args.operation))return Promise.resolve(stale());
    return this.send({role,mode,session:this.session},args,'viewer');
  }
  receipt(role,mode,id,detail,dependencies,op){
    return this.send({role,mode,session:this.session},{id,detail,dependencies,op},'receipt');
  }
  warn(){
    if(this.warned)return;
    this.warned=true;
    this.onFailure();
  }
  send(ctx,args,call){
    if(this.closed||this.failed||!this.root)return Promise.resolve(unavailable());
    const id=++this.sequence;
    return new Promise(resolve=>{
      try{
        if(!this.worker){
          const worker=this.worker=new Worker(new URL('./script_store.mjs',import.meta.url),{
            workerData:{scriptRoot:this.root},execArgv:['--disable-warning=ExperimentalWarning']});
          this.done=new Promise(finish=>worker.once('exit',()=>{
            if(!this.closed||this.pending.size)this.fail();
            finish();
          }));
          worker.on('error',()=>this.fail());
          worker.on('message',({id,result})=>{
            const complete=this.pending.get(id);
            this.pending.delete(id);
            if(!this.pending.size)worker.unref();
            complete?.(result);
            if(result.status==='unavailable')this.warn();
          });
        }
        this.worker.ref();
        this.pending.set(id,result=>resolve(result??(call||['save','retire'].includes(args?.operation)
          ?{status:'outcome_unknown',reason:'script_store_interrupted',automatic_retry:false}:unavailable())));
        this.worker.postMessage({id,ctx,args,call});
      }catch{
        this.pending.delete(id);
        if(!this.pending.size)this.worker?.unref();
        resolve(unavailable());
        this.warn();
      }
    });
  }
  fail(){
    this.failed=true;
    for(const resolve of this.pending.values())resolve();
    this.pending.clear();
    this.warn();
  }
  close(){
    if(!this.closed){
      this.closed=true;
      if(this.worker&&!this.failed){
        this.worker.ref();
        try{this.worker.postMessage(null);}catch{this.fail();void this.worker.terminate();}
      }
    }
    return this.done??Promise.resolve();
  }
}

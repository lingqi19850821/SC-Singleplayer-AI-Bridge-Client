// Local, read-only notebook retrieval. Never route inference through SerializedTransport.
import {Worker} from 'node:worker_threads';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

const unavailable = reason => ({status:'unavailable', reason, fallback:'list',
  automatic_retry:false, command_sent:false});
export const ragRead = operation => operation==='search'||operation==='get';

export function runtimeDirectory(){
  // Release layout: _internal/{host,runtime/rag}. Tests supply assets explicitly.
  return join(import.meta.dirname,'..','runtime','rag');
}

export class NotebookRetrieval {
  constructor({assets=runtimeDirectory(), deadlineMs=1200, vectorWaitMs=90,
    onDiagnostic=()=>{}}={}){
    this.assets=assets;
    this.options={assets,vectorWaitMs};
    this.deadlineMs=deadlineMs;
    this.diagnose=onDiagnostic;
    this.pending=new Map();
    this.generation=new Map();
    this.failures=0;
    this.nextStart=0;
    this.closed=false;
    this.workers=new Set();
  }
  // Avoid ever passing player text, disk paths, errors or vector data into diagnostics.
  notify(event){try{this.diagnose(event);}catch{}}
  ensure(){
    if(this.closed||performance.now()<this.nextStart)return null;
    if(this.worker)return this.worker;
    let worker;
    try{
      worker=new Worker(new URL('./rag_worker.mjs',import.meta.url),
        {workerData:this.options,execArgv:[],env:process.env});
    }catch{return null;}
    this.workers.add(worker);
    this.worker=worker;
    worker.on('message',msg=>{
      if(worker!==this.worker||this.closed)return;
      if(msg.event){this.notify(msg);return;}
      const item=this.pending.get(msg.id);
      if(!item||item.worker!==worker)return;
      this.failures=0;
      item.finish(msg.result);
    });
    worker.on('error',()=>this.retire(worker));
    worker.once('exit',()=>{
      this.workers.delete(worker);
      if(this.worker===worker)this.retire(worker);
      if(!this.workers.size)this.onDrained?.();
    });
    // Background indexing must not hold an otherwise closed Host process open.
    worker.unref();
    return worker;
  }
  retire(worker){
    if(!worker||worker!==this.worker)return;
    this.worker=null;
    this.nextStart=performance.now()+Math.min(30000,250*2**Math.min(7,this.failures++));
    for(const item of this.pending.values())if(item.worker===worker)
      item.finish(unavailable('retrieval_worker_unavailable'));
    try{worker.postMessage({type:'close'});}catch{}
  }
  warm(binding){
    if(this.closed)return;
    try{this.ensure()?.postMessage({type:'warm',binding});}catch{}
  }
  invalidate(role,{forget=false}={}){
    this.generation.set(role,(this.generation.get(role)??0)+1);
    for(const [id,item] of this.pending){
      if(item.role===role){
        item.worker.postMessage({type:'cancel',id,role});
        item.finish(unavailable('retrieval_context_changed'));
      }
    }
    if(forget)this.worker?.postMessage({type:'forget',role});
  }
  async read(binding,args,current=()=>true){
    const {role}=binding;
    if(this.closed||!current())return unavailable('retrieval_context_changed');
    if(!ragRead(args?.operation))return {status:'rejected',reason:'read_only_notebook'};
    const worker=this.ensure();
    if(!worker)return unavailable('retrieval_worker_unavailable');
    const id=randomUUID(), generation=this.generation.get(role);
    return new Promise(resolve=>{
      const finish=result=>{
        if(!this.pending.delete(id))return;
        clearTimeout(timer);
        if(!this.pending.size&&!this.closed)worker.unref();
        if(this.closed||this.generation.get(role)!==generation||!current())
          return resolve(unavailable('retrieval_context_changed'));
        resolve({...result,role,automatic_retry:false,command_sent:false,
          ...(result?.status==='unavailable'?{fallback:'list'}:{})});
      };
      const timer=setTimeout(()=>{
        worker.postMessage({type:'cancel',id,role});
        finish(unavailable('retrieval_timeout'));
        // A deadline belongs to one call. Other roles still own their requests.
        // Worker errors and exits, not a single slow answer, retire the worker.
      },this.deadlineMs);
      worker.ref();
      this.pending.set(id,{finish,worker,role});
      try{worker.postMessage({type:'read',id,binding,args,deadlineMs:this.deadlineMs,started:performance.now()});}
      catch{finish(unavailable('retrieval_worker_unavailable'));}
    });
  }
  close(){
    if(this.closing)return this.closing;
    this.closed=true;
    for(const item of this.pending.values())item.finish(unavailable('retrieval_closed'));
    this.worker=null;
    this.closing=new Promise((resolve,reject)=>{
      if(!this.workers.size)return resolve();
      const timer=setTimeout(()=>{
        for(const worker of this.workers)void worker.terminate();
        reject(new Error('notebook worker exit unconfirmed'));
      },2000);
      this.onDrained=()=>{clearTimeout(timer);resolve();};
      for(const worker of this.workers){
        worker.ref();
        worker.postMessage({type:'close'});
      }
    });
    return this.closing;
  }
}

// Runs off the game/event loop. Only this worker owns the reader and encoder pipes.
import {parentPort,workerData} from 'node:worker_threads';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {setImmediate as nextTick} from 'node:timers/promises';

const {assets,vectorWaitMs}=workerData;
const queues=new Map(['operator','interaction','tactics'].map(role=>[role,[]]));
const active=new Map();
const children=new Set(), readers=new Map(), indexes=new Map();
let closing=false, sequence=0;
const signal=(event,detail={})=>{if(!closing)parentPort.postMessage({event,...detail});};
const digest=value=>createHash('sha256').update(value).digest('hex');
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(SystemRoot|SystemDrive|WINDIR|ComSpec|TEMP|TMP|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)));

class Pipe {
  constructor(name,exe,args){
    this.name=name;
    this.exe=exe;
    this.args=args;
    this.waiting=new Map();
    this.cancelled=new Set();
    this.failures=0;this.retry=0;
  }
  disconnect(child,reason){
    if(child!==this.proc)return;
    this.proc=null;this.ready=false;clearTimeout(this.loading);
    for(const slot of this.waiting.values()){clearTimeout(slot.timer);slot.reject(new Error(reason));}
    this.waiting.clear();this.cancelled.clear();
    if(!closing){
      this.retry=performance.now()+Math.min(30000,500*2**Math.min(6,this.failures++));
      signal('retrieval_unavailable',{service:this.name,reason});
    }
    if(child.exitCode===null&&!child.killed){try{child.kill();}catch{}}
  }
  start(){
    if(closing||performance.now()<this.retry)return false;
    if(this.proc)return this.ready;
    const child=spawn(this.exe,this.args,{windowsHide:true,shell:false,env,
      stdio:['pipe','pipe','ignore']});
    this.proc=child;children.add(child);
    this.ready=this.name==='reader';
    if(this.ready)child.once('spawn',()=>signal('reader_ready',{pid:child.pid}));
    const fail=()=>this.disconnect(child,'pipe_closed');
    child.once('error',fail);child.stdin.on('error',fail);child.stdout.on('error',fail);
    child.once('close',()=>{
      children.delete(child);
      fail();
      if(closing&&!children.size)parentPort.close();
    });
    if(this.name==='encoder')this.loading=setTimeout(()=>this.disconnect(child,'load_timeout'),15000);
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    lines.on('error',fail);
    lines.on('line',line=>{
      if(child!==this.proc||closing)return;
      try{
        const {id,...result}=JSON.parse(line);
        if(!this.ready&&result.ready===true){
          this.ready=true;clearTimeout(this.loading);
          signal('encoder_ready',{pid:child.pid});
          void pump();
          return;
        }
        if(this.cancelled.has(id)){
          if(!result.chunk)this.cancelled.delete(id);
          return;
        }
        const slot=this.waiting.get(id);
        if(!slot)return this.disconnect(child,'invalid_response');
        if(result.chunk){slot.chunk(result.chunk);return;}
        clearTimeout(slot.timer);this.waiting.delete(id);this.failures=0;
        slot.resolve(result);
      }catch{this.disconnect(child,'invalid_response');}
    });
    return this.ready;
  }
  call(body,chunk,abort){
    if(abort?.aborted)return Promise.reject(new Error('retrieval_cancelled'));
    if(!this.start())return Promise.reject(new Error('service_unavailable'));
    const id=String(++sequence), child=this.proc;
    return new Promise((resolve,reject)=>{
      const cancel=()=>{
        if(!this.waiting.delete(id))return;
        clearTimeout(timer);
        this.cancelled.add(id);
        child.stdin.write(JSON.stringify({cancel:id})+'\n');
        reject(new Error('reader_timeout'));
      };
      const timer=this.name==='reader'?setTimeout(cancel,950):
        setTimeout(()=>this.disconnect(child,'service_timeout'),6000);
      abort?.addEventListener('abort',cancel,{once:true});
      this.waiting.set(id,{resolve,reject,timer,chunk});
      child.stdin.write(JSON.stringify({...body,id})+'\n');
    });
  }
}
const encoder=new Pipe('encoder',join(assets,'python.exe'),
  ['-B','-u',join(import.meta.dirname,'rag_embed.py'),'--assets',assets,'--owned','--center']);
function readerFor(python){
  let reader=readers.get(python);
  if(!reader){
    reader=new Pipe('reader',python,['-E','-B','-u',join(import.meta.dirname,'rag_notes.py'),'--owned']);
    readers.set(python,reader);
  }
  return reader;
}
const input=({python,...binding},args,fields={})=>({ ...binding,args,...fields });
const account=(b,scope)=>JSON.stringify([b.role,scope,b.knowledge_mode,
  scope==='global'?b.shared_experience_dir:[b.run_root,b.episode_id,b.generation]]);
const keyOf=e=>digest(JSON.stringify([e._profile,e.entry_id,e.content,e.tags,e.applicability]));
function cached(b,e){
  return indexes.get(account(b,e.scope))?.get(keyOf(e));
}
function dot(x,y){
  let sum=0;
  for(let i=0;i<x.length;i++)sum+=x[i]*y[i];
  return sum;
}
// Only read a small page of passages at a time, and release the SQLite
// connection before waiting for any embedding. Query work takes the next slot.
const warmJobs=new Map(), questions=[];
let pumping=false;
function schedule(b,scope,refresh=false){
  if(closing)return;
  if(scope==='global'?b.knowledge_mode!=='official_standard':!b.run_root)return;
  if(!encoder.start()&&!encoder.proc)return;
  const key=account(b,scope);
  const previous=warmJobs.get(key);
  if(previous){
    if(refresh)previous.rescan=b;
    return;
  }
  // A new run can reuse its global vectors. Retain no other episode's index.
  for(const k of indexes.keys()){
    const [owner,kind]=JSON.parse(k);
    if(owner===b.role&&kind===scope&&k!==key){warmJobs.delete(k);indexes.delete(k);}
  }
  if(!indexes.has(key))indexes.set(key,new Map());
  warmJobs.set(key,{binding:b,scope,cursor:0,seen:new Set(),todo:[],embedded:new Map()});
  void pump();
}
function warm(b,refresh=false){
  schedule(b,'global',refresh);
  if(b.run_root)schedule(b,'episode',refresh);
}
async function vectors(kind,texts){
  const r=await encoder.call({kind,texts});
  if(r.vectors?.length!==texts.length||r.vectors.some(v=>v.length!==384||!v.every(Number.isFinite)))
    throw new Error('invalid_vectors');
  return r.vectors.map(v=>Float32Array.from(v));
}
function question(query){
  if(!encoder.start())return Promise.resolve(null);
  return new Promise(resolve=>{
    const q={query,done:false,settle:v=>{
      if(q.done)return;
      q.done=true;clearTimeout(timeout);resolve(v);
    }};
    const timeout=setTimeout(()=>q.settle(null),vectorWaitMs);
    questions.push(q);void pump();
  });
}
// Match on individual passages, including the last sentence. Offsets are in
// Unicode code points for the excerpt. Separate metadata vectors avoid
// diluting short bilingual phrases with boilerplate scope and tag strings.
function passages(e){
  const parts=[];
  if(Array.from(e.content).length<=300)parts.push({text:e.content,anchor:0});
  else{
    let offset=0;
    for(const section of e.content.matchAll(/[^。！？!?\r\n]+?(?:[。！？!?\r\n]+|\.(?=\s|$)|$)|[。！？!?\r\n]+/gu)){
      const chars=Array.from(section[0]);
      for(let start=0;start<chars.length;start+=200){
        const end=Math.min(start+240,chars.length);
        const text=chars.slice(start,end).join('').trim();
        if(text)parts.push({text,anchor:offset+Math.floor((start+end)/2)});
        if(end===chars.length)break;
      }
      offset+=chars.length;
    }
  }
  // v63 uses the following scope labels in the absence of a user condition.
  // Those identical defaults across a whole book are not semantic evidence.
  if(e.tags.length)parts.push({text:e.tags.join('\n').replaceAll('_',' '),anchor:null});
  if(!['cross_mission','current_episode'].includes(e.applicability))
    parts.push({text:e.applicability.replaceAll('_',' '),anchor:null});
  return parts;
}
async function step(key,job){
  const {binding:b,scope}=job, index=indexes.get(key);
  if(!job.todo.length){
    if(job.cursor===null){
      for(const k of index.keys())if(!job.seen.has(k))index.delete(k);
      warmJobs.delete(key);
      signal('index_ready',{role:b.role,scope,count:index.size});
      if(job.rescan)schedule(job.rescan,scope);
      return;
    }
    const page=await readerFor(b.python).call(input(b,{operation:'search',scope},{warm_after:job.cursor}));
    if(warmJobs.get(key)!==job)return;
    if(page.status!=='ok'||!(page.warm_next===null||page.warm_next>job.cursor))throw new Error('index_page_failed');
    job.cursor=page.warm_next;
    for(const e of page.entries){
      const k=keyOf(e);
      job.seen.add(k);
      if(!index.has(k))job.todo.push({key:k,parts:passages(e),values:[]});
    }
    return;
  }
  const task=job.todo[0];
  const {text,anchor}=task.parts[task.values.length];
  const hash=digest(text);
  let value=job.embedded.get(hash);
  if(!value){
    [value]=await vectors('passage',[text]);
    job.embedded.set(hash,value);
  }
  if(warmJobs.get(key)!==job)return;
  task.values.push({value,anchor});
  if(task.values.length===task.parts.length){
    index.set(task.key,task.values);
    job.todo.shift();
  }
}
async function pump(){
  if(pumping||closing||!encoder.ready)return;
  pumping=true;
  try{
    while(!closing&&encoder.ready&&(questions.length||warmJobs.size)){
      if(questions.length){
        // No artificial batching delay. A single call carries all already queued roles.
        const batch=questions.splice(0,3).filter(q=>!q.done);
        if(!batch.length)continue;
        try{
          const out=await vectors('query',batch.map(q=>q.query));
          batch.forEach((q,i)=>q.settle(out[i]));
        }catch{for(const q of batch)q.settle(null);}
      }else{
        const [key,job]=warmJobs.entries().next().value;
        warmJobs.delete(key);warmJobs.set(key,job);
        try{await step(key,job);}
        catch{
          if(warmJobs.get(key)===job)warmJobs.delete(key);
          signal('index_unavailable',{role:job.binding.role,scope:job.scope});
        }
      }
      await nextTick();
    }
  }finally{pumping=false;}
}

function fragment(e,anchor){
  const chars=Array.from(e.content);
  if(chars.length<=300)return {content:e.content,excerpt:false};
  const start=Math.min(chars.length-300,Math.max(0,(e._anchor??anchor??0)-150));
  return {content:chars.slice(start,start+300).join(''),excerpt:true};
}
function present(e,anchor,similarity){
  const {entry_id,root_id,relation,scope,tags,kind,confidence,applicability,
    recorded_at_utc,epistemic_status,lexical_score,status,has_history}=e;
  return {entry_id,root_id,relation,status,scope,tags,kind,confidence,applicability,recorded_at_utc,
    epistemic_status,has_history,...fragment(e,anchor),lexical_score,
    ...(similarity==null?{}:{similarity:Math.round(similarity*10000)/10000})};
}
const order=(a,b)=>b.rank-a.rank||b.entry.recorded_at_utc.localeCompare(a.entry.recorded_at_utc)||
  a.entry.entry_id.localeCompare(b.entry.entry_id);
function add(top,candidate,max){
  let lo=0,hi=top.length;
  while(lo<hi){const idx=(lo+hi)>>>1;if(order(candidate,top[idx])<0)hi=idx;else lo=idx+1;}
  if(lo<max){top.splice(lo,0,candidate);if(top.length>max)top.pop();}
}
async function read(b,args,abort){
  const reader=readerFor(b.python);
  if(args.operation==='get')return reader.call(input(b,args),null,abort);
  const query=typeof args.query==='string'?args.query.trim():'';
  // Keep malformed selectors out of inference and never allow a role to choose a binding.
  if(args.operation!=='search'||Object.keys(args).some(k=>!['operation','scope','query','tags','cursor','limit','text_budget_bytes'].includes(k)))
    return {status:'rejected',reason:'invalid_role_experience_arguments'};
  const cursor=args.cursor??0, limit=args.limit??5, cap=cursor+limit;
  const vector=query?await question(query):null;
  const lexical=[],hybrid=[];
  let count=0,hits=0,indexed=0,hybridHits=0;
  const missing=new Set();
  const page=await reader.call(input(b,args,{stream:true}),chunk=>{
    for(const e of chunk){
      const stored=query?cached(b,e):null;
      if(stored)indexed++;
      else if(query)missing.add(e.scope);
      let sim=null,anchor=null;
      if(vector&&stored)for(const part of stored){
        const score=dot(vector,part.value);
        if(sim===null||score>sim){sim=score;anchor=part.anchor;}
      }
      count++;
      const exact=!query||e.lexical_score>0;
      // Centered E5 similarity is evidence of relevance, never confidence
      // in a claim. Reject weak unsupervised matches and opposite menu terms.
      if(e._conflict||(!exact&&!(sim>=0.375)))continue;
      const entry=present(e,anchor,sim);
      if(exact){
        hits++;
        add(lexical,{rank:e.lexical_score,entry},cap);
      }
      if(sim!==null){
        hybridHits++;
        add(hybrid,{rank:sim+0.45*(1-Math.exp(-e.lexical_score/3)),entry},cap);
      }
    }
  },abort);
  if(page.status!=='ok')return page;
  if(abort.aborted)return {status:'unavailable',reason:'retrieval_cancelled'};
  for(const scope of missing)schedule(b,scope);
  // Do not silently favor the partial set of notes that happened to encode first.
  const complete=!!vector&&indexed===count;
  const mode=!query?'tags':complete?'hybrid':'lexical';
  const total=complete?hybridHits:hits;
  const results=complete?hybrid:lexical;
  const entries=[];
  const budget=args.text_budget_bytes??65536;
  let bytes=2;
  for(const {entry} of results.slice(cursor)){
    if(!complete)delete entry.similarity;
    const size=Buffer.byteLength(JSON.stringify(entry))+(entries.length?1:0);
    if(bytes+size>budget){
      if(!entries.length)return {status:'rejected',reason:'budget_required',required_text_budget_bytes:bytes+size};
      break;
    }
    entries.push(entry);bytes+=size;
  }
  return {status:'ok',mode,entries,text_bytes:bytes,has_more:cursor+entries.length<total,
    next_cursor:cursor+entries.length,
    ...(mode==='lexical'?{degraded:true,reason:!vector?'encoder_not_ready_or_slow':'index_warming',
      fallback:'list'}:{degraded:false})};
}
function shutdown(){
  if(closing)return;
  closing=true;warmJobs.clear();indexes.clear();queues.clear();
  for(const q of questions.splice(0))q.settle(null);
  for(const pipe of [encoder,...readers.values()])if(pipe.proc)pipe.disconnect(pipe.proc,'closed');
  if(!children.size)parentPort.close();
}
// At most one outstanding reader/predictor job per role. A burst from
// one notebook cannot occupy every slot in the encoder or SQLite pipe.
async function drain(role){
  if(active.has(role))return;
  try{
    const queue=queues.get(role);
    while(!closing&&queue?.length){
      const msg=queue.shift();
      if(performance.now()-msg.started>msg.deadlineMs){
        parentPort.postMessage({id:msg.id,result:{status:'unavailable',reason:'retrieval_timeout'}});
        continue;
      }
      let result;
      const controller=new AbortController();
      active.set(role,{id:msg.id,controller});
      try{result=await read(msg.binding,msg.args,controller.signal);}
      catch{result={status:'unavailable',reason:'notebook_reader_unavailable'};}
      if(!closing)parentPort.postMessage({id:msg.id,result:{...result,
        elapsed_ms:Math.round((performance.now()-msg.started)*10)/10}});
    }
  }finally{active.delete(role);}
}
parentPort.on('close',shutdown);
parentPort.on('message',msg=>{
  if(closing)return;
  if(msg.type==='close')return shutdown();
  if(msg.type==='cancel'){
    const running=active.get(msg.role);
    if(running?.id===msg.id)running.controller.abort();
    const queue=queues.get(msg.role);
    const idx=queue?.findIndex(q=>q.id===msg.id);
    if(idx>=0)queue.splice(idx,1);
    return;
  }
  if(msg.type==='forget'){
    for(const map of [indexes,warmJobs])
      for(const key of map.keys())if(JSON.parse(key)[0]===msg.role)map.delete(key);
    return;
  }
  if(msg.type==='warm'){warm(msg.binding,true);return;}
  const role=msg.binding.role;
  if(!queues.has(role)){
    parentPort.postMessage({id:msg.id,result:{status:'rejected',reason:'invalid_role'}});
    return;
  }
  queues.get(role).push(msg);
  void drain(role);
});

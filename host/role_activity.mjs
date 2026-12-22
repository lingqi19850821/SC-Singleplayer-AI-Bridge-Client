// Human-only observation of public protocol events. No role input, no extra
// model calls and no inference about a model's unobserved reasoning.
import {randomUUID} from 'node:crypto';
import {ROLES} from '../shared/protocol.mjs';
import {LIMITS} from '../shared/secure_transport.mjs';

const terminal=new Set(['stopped','unavailable']);
const sliceSize=128*1024; // UTF-16 units. Even fully escaped JSON fits one transport frame.
// Reject oversized metadata before reaching the shared transport, whose failure
// would otherwise terminate game control. Source itself is paged losslessly.
function safeResult(result){
  const rows=result.entries??[result.entry];
  if(rows.some(row=>row.dependencies?.length>LIMITS.jsonNodes-100)||
      Buffer.byteLength(JSON.stringify(result))>LIMITS.frameBytes-1024)
    return {status:'unavailable',reason:'script_metadata_too_large'};
  return result;
}
function sourcePage(role,entry,offset=0){
  if(!Number.isSafeInteger(offset)||offset<0||offset>entry.source.length)return {status:'stale'};
  // A pasted access key must not be sent even if the caller asks for a
  // continuation page. Apply this only to the display, not stored code.
  if(sensitive(entry.source)||sensitive(entry.name)||sensitive(entry.description))
    return {status:'unavailable',reason:'private_content'};
  let end=Math.min(offset+sliceSize,entry.source.length);
  if(end<entry.source.length&&/[\uD800-\uDBFF]/.test(entry.source[end-1]))--end;
  return safeResult({status:'ok',entry:{...entry,role,source:entry.source.slice(offset,end)},
    next_offset:end<entry.source.length?end:null});
}
function sensitive(value){
  return typeof value==='string'&&/(?:\bBearer\s+[A-Za-z0-9_./+=-]{8,}|\bsk-[a-zA-Z0-9_-]{16,}|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:password|api[_-]?key|access_token|refresh_token)["']?\s*[:=]\s*["'][^"']+["'])/i.test(value);
}
function publicResult(value){
  // Read only the Code Mode runtime's own first status line. Never forward output.
  const line=typeof value==='string'?value:value?.[0]?.text;
  if(typeof line!=='string')return {};
  const match=line.match(/^Script running with cell ID ([\w:.-]+)\r?\n/);
  if(match)return {detail:'yielded',cell:match[1]};
  if(/^Script completed\r?\n/.test(line))return {detail:'completed'};
  if(/^Script failed\r?\n/.test(line))return {detail:'failed'};
  return {};
}
function latest(map){let last;for(const row of map.values())last=row;return last;}
function callSummary(cell){
  return [...cell.outcomes].map(([label,count])=>count===1?label:label+' ×'+count).join(' · ');
}

// The app server gives a nested tool its own request ID, not its parent
// exec ID. A wait identifies one result, not the source of other tools.
function singleCaller(s,p){
  const calls=s.pending.get(p.turnId)?.calls;
  if(calls?.size!==1)return;
  const cell=latest(calls);
  if(s.cells.get(cell.id)?.cell!==cell)return; // Detached by an episode reset.
  // After yield, direct requests can overlap the running code. Require the
  // exec- marker observed on Code Mode's nested dynamic tool calls.
  if(cell.yielded&&!(typeof p.callId==='string'&&p.callId.startsWith('exec-')))return;
  if(p.callId){
    if(cell.toolIds.has(p.callId))return;
    cell.toolIds.add(p.callId);
  }
  return cell;
}

function clearVisible(s){
  for(const [id,tool] of s.tools)if(tool.cell||tool.readBy)s.detached.set(id,tool);
  s.tools.clear();s.cells.clear();s.reasoning=s.receiving=null;
}

// Keep a per-controller sequence across thread replacements. Coalesce rapidly
// changing states on the observation side only, never in the gameplay queues.
export class RoleActivity{
  constructor(owner){
    this.owner=owner;
    this.roles=new Map();
    this.sequence=0;
  }
  bind(role,thread,defer=false){
    const prev=this.roles.get(role);
    if(prev)clearTimeout(prev.timer);
    this.roles.set(role,{thread,turn:null,cells:new Map(),pending:new Map(),tools:new Map(),detached:new Map(),
      last:defer?performance.now():prev?.last});
    this.refresh(role);
  }
  reset(){
    for(const [role,s] of this.roles){
      clearVisible(s);
      this.bind(role,s.thread,true);
      // Keep only receipt correlations for this exact thread. Source, active
      // tools, phase and elapsed time belong solely to the visible episode.
      this.roles.get(role).pending=s.pending;
      this.roles.get(role).detached=s.detached;
    }
  }
  episode(id){
    if(id&&this.episodeId!==id)this.reset();
    this.episodeId=id;
  }
  stop(){
    for(const row of this.roles.values())clearTimeout(row.timer);
    this.roles.clear();
  }
  refresh(role){
    const s=this.roles.get(role),client=this.owner,state=client.roles[role];
    if(!s||client.stopped||state?.threadId!==s.thread)return;
    const phase=state.phase;
    const active=latest(s.tools);
    const activeScript=latest(s.cells),cell=activeScript?.cell;
    const next=(terminal.has(phase)||['compacting','recovering'].includes(phase))?phase:
      !s.turn?'idle':active?.phase??(s.reasoning?'reasoning':s.receiving?'receiving':
      cell&&!cell.yielded?'script':'waiting_model');
    const op=active?.op;
    const detail=cell?.yielded?'yielded':undefined;
    const signature=[next,op,detail,active?.key,activeScript?.entry.id].join('/');
    if(s.signature===signature)return;
    s.signature=signature;s.phase=next;s.op=op;s.detail=detail;s.since=performance.now();
    if(s.timer)return;
    const send=()=>{
      s.timer=null;
      if(client.stopped||this.roles.get(role)!==s||client.roles[role]?.threadId!==s.thread)return;
      s.last=performance.now();
      client.publish('role_activity',{role,thread_id:s.thread,session_id:client.scripts.session,
        sequence:++this.sequence,phase:s.phase,elapsed_ms:Math.max(0,Math.floor(s.last-s.since)),
        ...(s.op?{op:s.op}:{}),...(s.detail?{detail:s.detail}:{})});
    };
    const remaining=50-(performance.now()-(s.last??-Infinity));
    if(remaining<=0)send();
    else{s.timer=setTimeout(send,Math.ceil(remaining));s.timer.unref?.();}
  }
  capture(role,p,receipt){
    if(!receipt)return;
    const s=this.roles.get(role);
    if(!s||s.thread!==p.threadId||(s.turn&&s.turn!==p.turnId))return;
    const client=this.owner,binding=client.scripts.turns.get(client.roles[role]);
    if(!binding||binding.turn!==p.turnId||binding.generation!==client.scripts.generation||
       binding.mode!==client.knowledgeMode||binding.captured.has(p.item.call_id))return;
    binding.captured.add(p.item.call_id);
    s.turn=p.turnId;
    const cell={id:p.item.call_id,role,receipt,mode:binding.mode,dependencies:[],outcomes:new Map(),toolIds:new Set()};
    if(!s.pending.has(p.turnId))s.pending.set(p.turnId,{calls:new Map(),waits:new Map()});
    s.pending.get(p.turnId).calls.set(cell.id,cell);
    s.cells.set(cell.id,{cell,entry:{id:randomUUID(),kind:'call',role,source:p.item.input,
      session_id:client.scripts.session,episode_id:client.session?.episodeId??null,
      model:binding.model,effort:binding.effort,created_at:new Date().toISOString(),
      dependencies:cell.dependencies,detail:'running'}});
    this.refresh(role);
  }
  saveReceipt(cell,detail){
    const client=this.owner;
    const dependencies=[...cell.dependencies],summary=callSummary(cell);
    void cell.receipt.then(result=>{
      if(result?.id&&!client.stopped)
        return client.scripts.receipt(cell.role,cell.mode,result.id,detail,dependencies,summary);
    });
  }
  observeResult(role,s,{turnId,item}){
    const group=s.pending.get(turnId);
    if(!group||typeof item?.call_id!=='string'||!item.call_id)return;
    const {calls,waits}=group;
    if(item.type==='function_call'&&item.name==='wait'){
      if(waits.has(item.call_id)||item.namespace&&item.namespace!=='functions')return;
      try{
        const {cell_id}=JSON.parse(item.arguments);
        if(typeof cell_id!=='string'&&!Number.isSafeInteger(cell_id))return;
        const matches=[...calls.values()].filter(cell=>cell.yielded===String(cell_id));
        if(matches.length===1)waits.set(item.call_id,matches[0]);
      }catch{}
      return;
    }
    const waiting=item.type==='function_call_output';
    if(!waiting&&item.type!=='custom_tool_call_output')return;
    const cell=waiting?waits.get(item.call_id):calls.get(item.call_id);
    if(!cell||(!waiting&&cell.yielded))return;
    const {detail,cell:yielded}=publicResult(item.output);
    if(waiting)waits.delete(item.call_id);
    if(yielded)cell.yielded=yielded;
    else{
      calls.delete(cell.id);
      for(const [key,target] of waits)if(target===cell)waits.delete(key);
      for(const [id,tool] of s.detached)if((tool.cell??tool.readBy)===cell)s.detached.delete(id);
      if(!calls.size)s.pending.delete(turnId);
    }
    if(detail)this.saveReceipt(cell,detail);
    const live=s.cells.get(cell.id);
    if(live?.cell!==cell)return;
    if(yielded)live.entry.detail=detail;
    else s.cells.delete(cell.id);
    this.refresh(role);
  }
  observe(role,{id,method,params:p}){
    const s=this.roles.get(role);
    if(!s||s.thread!==p.threadId)return;
    const item=p.item;
    if(method==='rawResponseItem/completed')return this.observeResult(role,s,p);
    // Loading can retain a live thread. Do not copy the previous episode's
    // phase, and resume display only on a fresh signal for its current turn.
    if(!s.turn&&p.turnId&&
       (role==='operator'?this.owner.operator:this.owner.roles[role])?.activeTurn===p.turnId&&
       (method==='item/tool/call'||method==='item/started'))s.turn=p.turnId;
    if(method==='turn/started'){
      if(s.turn!==p.turn?.id){
        clearVisible(s);s.turn=p.turn?.id;
      }
    }else if(method==='turn/completed'){
      if(!s.turn||s.turn!==p.turn?.id)return;
      s.turn=null;clearVisible(s);
    }else if(!s.turn||p.turnId!==s.turn)return;
    else if(method==='item/started'||method==='item/completed'){
      const begin=method==='item/started';
      const k=item?.type==='reasoning'?'reasoning':item?.type==='userMessage'?'receiving':null;
      if(k&&item.id&&(begin||s[k]===item.id))s[k]=begin?item.id:null;
      if(!begin&&item?.type==='dynamicToolCall'){
        for(const [key,tool] of s.tools)if(tool.callId===item.id)s.tools.delete(key);
      }
    }else if(method==='item/tool/call'){
      const op=p.tool==='scapi_action'?p.arguments?.op:p.tool;
      // No arbitrary arguments, role messages, script output or unknown strings.
      if(p.tool==='api_feedback'||typeof op!=='string'||!/^[a-z][a-z_]{0,60}$/.test(op))return;
      const phase=['wait_until','scapi_watch','scapi_wait_for_update'].includes(op)?'waiting_game':
        p.tool==='scapi_action'?'game_action':'script';
      const tool={key:id,callId:p.callId,phase,op};
      if(s.tools.has(id))return;
      const reused=s.detached.delete(id)||this.owner.calls?.has(p.threadId+':'+(p.callId??id));
      if(!reused){
        if(p.tool==='scapi_script'&&p.arguments?.operation==='get')tool.readBy=singleCaller(s,p);
        if(p.tool==='scapi_action'||p.tool==='scapi_wait_for_update'||p.tool==='scapi_watch')
          tool.cell=singleCaller(s,p);
      }
      s.tools.set(id,tool);
    }
    this.refresh(role);
  }
  endTool(role,thread,id,result){
    // Shared host replies carry only an RPC ID. Never resolve a collision
    // by role iteration order. A typed completion can still retire each tool.
    if(!role&&[...this.roles.values()].filter(s=>s.tools.has(id)||s.detached.has(id)).length!==1)return;
    for(const [key,s] of this.roles){
      if(role&&(key!==role||s.thread!==thread))continue;
      const tool=s.tools.get(id)??s.detached.get(id);if(!tool)continue;
      const live=s.tools.delete(id);
      s.detached.delete(id);
      if(tool.cell){
        // Only normalized outcome fields from this exact request. Never copy
        // game data, free text, target identities or a model reply to the UI.
        try{
          const body=JSON.parse(result.contentItems[0].text),r=body.result??body;
          const reason=r.triggered_by??r.interrupted_by;
          const status=/^[a-z_]{1,48}$/.test(r.status)?r.status:'unknown';
          const label=tool.op+' '+status+(/^[a-z_]{1,48}$/.test(reason??'')?' ('+reason+')':'');
          const counts=tool.cell.outcomes;
          counts.set(label,(counts.get(label)??0)+1);
        }catch{}
      }
      if(tool.readBy&&result?.success){
        try{
          const entry=JSON.parse(result.contentItems[0].text).entry;
          if(entry?.kind==='script'&&!tool.readBy.dependencies.includes(entry.id))
            tool.readBy.dependencies.push(entry.id);
        }catch{}
      }
      if(live)this.refresh(key);
      return;
    }
  }
  async inspect({role,operation,offset,...args}){
    const c=this.owner,s=this.roles.get(role),mode=c.knowledgeMode;
    // The paired player's history is available as soon as the session is initialized.
    // Only an active script requires a bound thread. Agent tool admission is separate.
    if(!ROLES.includes(role)||c.stopped||(s&&c.roles[role]?.threadId!==s.thread))
      return {status:'unavailable'};
    if(operation==='current'){
      if(!s)return {status:'empty'};
      const active=latest(s.cells);
      if(!active)return {status:'empty'};
      if(args.id&&args.id!==active.entry.id)return {status:'stale'};
      return sourcePage(role,{...active.entry,op:[s.op,callSummary(active.cell)].filter(Boolean).join(' · ')},offset);
    }
    if(!['list','get'].includes(operation))return {status:'rejected'};
    const generation=c.scripts.generation;
    const result=await c.scripts.inspect(role,mode,{...args,operation});
    if(c.stopped||s!==this.roles.get(role)||mode!==c.knowledgeMode||generation!==c.scripts.generation||
       (s&&c.roles[role]?.threadId!==s.thread))return {status:'stale'};
    if(result.status!=='ok')return result;
    if(operation==='get')return sourcePage(role,result.entry,offset);
    return safeResult({status:'ok',entries:result.entries.map(({source,description,dependencies,...row})=>
      ({...row,name:sensitive(row.name)?null:row.name,role})),
      next_cursor:result.next_cursor});
  }
}

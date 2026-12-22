// Event subscriptions belong to an existing role and turn. They observe the
// role's post-projection input, never the game worker or a different role's feed.

export const WATCH_TOOL={type:'function',name:'scapi_watch',
  description:'During play, await the next matching update already sent to your role. Use inside your own Code Mode script. Role messages interrupt. See manual topic background-scripts.',
  inputSchema:{type:'object',properties:{event_kinds:{type:'array',items:{type:'string'},
      description:'Operator uses building_completed for construction. A construction_completed filter also matches it.'},
    sources:{type:'array',items:{type:'string'}},timeout_ms:{type:'integer',minimum:1}},additionalProperties:false}};
export const INTERRUPT_TOOL={type:'function',name:'scapi_action_control',
  description:'Operator only. Inspect the active action_chain or wait_until and request its interruption by action_id. The original action receipt confirms what ran. No new game command.',
  inputSchema:{type:'object',properties:{operation:{type:'string',enum:['status','interrupt']},
    action_id:{type:'string'}},required:['operation'],additionalProperties:false}};
const reject=reason=>({status:'rejected',reason,automatic_retry:false});
const names=arr=>Array.isArray(arr)&&arr.every(s=>typeof s==='string'&&s.trim());
const live=(client,role,turn)=>{
  const state=client.roles[role],s=client.session;
  return !client.stopped&&!client.roleIncident&&state?.phase==='active'&&!state.failed&&!state.retired&&
    !state.compaction&&!!turn&&client.bindings.get(state.threadId)===role&&
    (role==='operator'?client.operator:state)?.activeTurn===turn&&client.mode!=='protected'&&
    s?.phase==='playing'&&s.actionsAllowed===true&&!s.stopped&&!!client.runRef;
};
export class RoleWatch {
  constructor(client){
    this.client=client;
    this.pending=new Set();
    this.mail=new Map();
  }
  scope(role,turn){
    const c=this.client,state=c.roles[role],s=c.session,run=c.runRef,epoch=c.routeEpoch;
    const episode=s?.episodeId,generation=s?.generation,goal=c.goalVersion;
    return ()=>c.roles[role]===state&&c.session===s&&s?.episodeId===episode&&s?.generation===generation&&
      c.runRef===run&&c.routeEpoch===epoch&&c.goalVersion===goal&&live(c,role,turn);
  }
  check(){
    for(const item of this.pending)if(!item.valid())item.finish('interrupted','context_changed');
    for(const [role,item] of this.mail)if(!item.valid())this.mail.delete(role);
  }
  cancel(reason,role){
    for(const item of this.pending)if(!role||item.role===role)item.finish('interrupted',reason);
    if(role)this.mail.delete(role);else this.mail.clear();
  }
  wantsDigest(result){
    for(const {role,args,valid} of this.pending)if(role==='tactics'&&valid()&&
      (args.sources?.includes('tactics_macro_digest')||
        args.event_kinds?.some(kind=>result?.threat_summary?.counts?.[kind]>0)))return true;
    return false;
  }
  // Only a peer message can preempt a wait unconditionally. Keep its ID until
  // surfaced in a userMessage or used to interrupt a wait. Never replay a plan.
  peer(message){
    const role=message.to,c=this.client,turn=(role==='operator'?c.operator:c.roles[role])?.activeTurn;
    if(!live(c,role,turn))return;
    const valid=this.scope(role,turn);
    this.mail.set(role,{id:message.message_id,valid});
    let notified=false;
    for(const item of this.pending)if(item.role===role&&item.valid()){
      item.finish('interrupted','role_message',{message_id:message.message_id});notified=true;
    }
    if(role==='operator'){
      if(this.interruptWait(c.operator?.interruptible))notified=true;
    }else if(c.roles[role]?.tacticsWait?.active){
      c.roles[role].tacticsWait.finish('woken','role_message');notified=true;
    }
    if(notified)this.mail.delete(role);
  }
  presented(role,item){
    const mail=this.mail.get(role);if(!mail)return;
    for(const part of item.content??[]){
      if(part.type!=='text'||typeof part.text!=='string'||!part.text.includes(mail.id))continue;
      let list;try{list=JSON.parse(part.text);}catch{continue;}
      if(Array.isArray(list)&&list.some(m=>m.type==='role_message'&&m.message_id===mail.id))
        this.mail.delete(role);
    }
  }
  consume(role){
    const mail=this.mail.get(role);this.mail.delete(role);
    return mail?.valid()?mail.id:null;
  }
  interruptWait(action){
    if(action?.op!=='wait_until'||action.controller.signal.aborted||!this.consume('operator'))return false;
    action.controller.abort('role_message');return true;
  }
  control(args,turn){
    const c=this.client;
    if(!live(c,'operator',turn))return reject('action_control_not_playing');
    if(!args||!['interrupt','status'].includes(args.operation)||
      Object.keys(args).some(k=>!['operation','action_id'].includes(k)))return reject('invalid_action_control');
    const a=c.operator.interruptible;
    if(!a||a.turnId!==turn)return args.operation==='status'?{status:'idle'}:reject('action_not_active');
    if(args.operation==='status')return {status:'active',action_id:a.id,op:a.op,interrupt_requested:a.controller.signal.aborted};
    if(a.id!==args.action_id)return reject('action_not_active');
    if(!a.controller.signal.aborted)a.controller.abort('operator_interrupt');
    return {status:'requested',action_id:a.id,automatic_retry:false};
  }
  begin(role,args,turn){
    const valid=this.scope(role,turn);
    if(!valid())return reject('watch_not_playing');
    if(!args||Object.keys(args).some(k=>!['event_kinds','sources','timeout_ms'].includes(k))||
       ['event_kinds','sources'].some(k=>Object.hasOwn(args,k)&&!names(args[k]))||
       (Object.hasOwn(args,'timeout_ms')&&(!Number.isSafeInteger(args.timeout_ms)||args.timeout_ms<1)))
      return reject('invalid_watch');
    if(role==='operator'&&args.event_kinds?.includes('construction_completed')){
      args={...args,event_kinds:args.event_kinds.map(k=>k==='construction_completed'?'building_completed':k)};
    }
    const peer=this.consume(role);
    if(peer)return {status:'interrupted',triggered_by:'role_message',message_id:peer};
    const start=performance.now();
    return new Promise(resolve=>{
      const item={role,valid,args,finish:(status,triggered_by,extra={})=>{
        if(!this.pending.delete(item))return;
        clearTimeout(item.timer);
        resolve({status,triggered_by,elapsed_ms:Math.floor(performance.now()-start),...extra});
      }};
      this.pending.add(item);
      if(args.timeout_ms){
        const check=()=>{
          if(!valid())return item.finish('interrupted','context_changed');
          const left=args.timeout_ms-(performance.now()-start);
          if(left<=0)return item.finish('timeout','timeout');
          item.timer=setTimeout(check,Math.min(2147483647,Math.ceil(left)));
        };
        check();
      }
    });
  }
  // Only the same compacted text accepted by the normal role sink is eligible.
  observe(role,modelText){
    if(!this.pending.size)return;
    let batch;try{batch=JSON.parse(modelText);}catch{return;}
    if(!Array.isArray(batch))return;
    for(const item of this.pending){
      if(item.role!==role)continue;
      if(!item.valid()){item.finish('interrupted','context_changed');continue;}
      const {sources=[],event_kinds=[]}=item.args;
      const records=[];
      for(const m of batch){
        if(m?.type!=='information'||m.replayed||m.historical||m.run_ref&&m.run_ref!==this.client.runRef)continue;
        for(const row of Array.isArray(m.records)?m.records:[]){
          if(!row||row.restored_from_cache)continue;
          if(sources.includes(row.source)){records.push(row);continue;}
          if(row.source==='events'){
            const events=Array.isArray(row.result?.events)?row.result.events:[row.result];
            const matches=events.filter(e=>event_kinds.includes(e?.kind));
            if(matches.length)records.push({source:'events',result:{events:matches}});
          }else if(row.source==='tactics_macro_digest'&&
              event_kinds.some(k=>row.result?.threat_summary?.counts?.[k]>0))records.push(row);
        }
      }
      if(records.length)item.finish('woken','information',{records});
    }
  }
}

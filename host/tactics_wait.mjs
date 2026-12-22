// A Tactics wait is one outstanding role tool, never a game transport request.
// Match only the public macro snapshot. Normal delivery retains ownership of
// digest deltas, knowledge, ACKs and the original discrete messages.
import {projectDigest} from './tactics_macro_digest.mjs';

const integer=n=>Number.isSafeInteger(n)&&n>0;
const text=s=>typeof s==='string'&&/[\p{L}\p{N}]/u.test(
  s.replace(/\\(?:[rntfv]|u[0-9a-f]{4}|x[0-9a-f]{2})|[\u115f\u1160\u3164\uffa0]/gi,''));
const sectors=['NW','N','NE','W','C','E','SW','S','SE'];
const threats=['own_under_attack','enemy_in_view','offscreen_enemy_contact',
  'nuclear_launch_warning','nuclear_marker_seen','minimap_ping'];
const requested=(args,kind)=>args.event_kinds?.includes(kind)||
  (args.wake_on_threat===true&&threats.includes(kind));
const positive={type:'integer',minimum:1};
const name={type:'string',minLength:1};
const properties={
  after_input:{...positive,description:'Optional tactics_input from this turn. Routine updates do not invalidate it.'},
  event_kinds:{type:'array',items:name,description:'Optional public events, own_unit_lost, own_building_lost or objectives.'},
  wake_on_threat:{type:'boolean',description:'Opt in to all public threat triggers for this wait. Defaults to false.'},
  purpose:{...name,description:'Optional note about this wait.'},
  timeout_ms:positive,minerals_at_least:positive,gas_at_least:positive,
  own_count:{type:'object',properties:{name,at_least:positive,sector:{type:'string',enum:sectors}},
    required:['name','at_least'],additionalProperties:false},
  enemy_buildings_lost_at_least:{...positive,description:'Cumulative confirmed visible enemy building losses in this run.'},
  building_completed:{...name,description:'Exact building type name. Checked at a digest, not a raw event subscription.'},
  building_changed:{...name,description:'Known building ID changed or removed. Removal alone does not prove destruction.'},
};
export const TACTICS_WAIT_TOOL={type:'function',name:'scapi_wait_for_update',
  description:'Tactics only, during active play. Wait for messages or your chosen conditions. Role messages always wake you. Does not pause the game or Operator. See manual topic tactics-wait.',
  inputSchema:{type:'object',properties,required:[],additionalProperties:false}};

const rejected=reason=>({status:'rejected',reason,automatic_retry:false});
function invalid(args){
  if(Object.hasOwn(args,'purpose')&&!text(args.purpose))return 'wait_purpose_required';
  if(Object.hasOwn(args,'after_input')&&!integer(args.after_input))return 'latest_tactics_input_required';
  if(Object.hasOwn(args,'event_kinds')&&(!Array.isArray(args.event_kinds)||!args.event_kinds.every(text)))
    return 'invalid_wait_condition';
  if(Object.hasOwn(args,'wake_on_threat')&&typeof args.wake_on_threat!=='boolean')return 'invalid_wait_condition';
  for(const [key,value] of Object.entries(args)){
    if(!Object.hasOwn(properties,key))return 'invalid_wait_condition';
    if(properties[key].type==='integer'&&!integer(value))return 'invalid_wait_condition';
    if(properties[key].type==='string'&&!text(value))return 'invalid_wait_condition';
    if(key==='own_count'&&(!value||typeof value!=='object'||Array.isArray(value)||
      !text(value.name)||!integer(value.at_least)||
      (Object.hasOwn(value,'sector')&&!sectors.includes(value.sector))||
      Object.keys(value).some(k=>!Object.hasOwn(properties.own_count.properties,k))))return 'invalid_own_count';
  }
}

function matches(args,digest){
  if(!digest)return null;
  for(const field of ['minerals','gas']){
    const key=field+'_at_least';
    if(args[key]&&digest.resources?.[field]>=args[key])return key;
  }
  const own=args.own_count;
  if(own){
    const counts=own.sector?digest.own_groups?.find(g=>g.sector===own.sector)?.counts:digest.own_summary?.by_name;
    if(counts?.[own.name]>=own.at_least)return 'own_count';
  }
  if(args.enemy_buildings_lost_at_least&&
     digest.visible_losses_this_run?.enemy?.buildings>=args.enemy_buildings_lost_at_least)
    return 'enemy_buildings_lost_at_least';
  return null;
}

export class TacticsWait {
  constructor(role){
    this.role=role;
    this.sequence=0;
    this.pending=0;
    this.active=null;
  }
  get delivery(){return this.role.owner.tacticsDigest?.delivery;}
  deliveryChanged(previous){
    // Until a fresh receipt arrives, the role cache may still hold a
    // pre-mute snapshot. Retain uninterrupted feeds for new waits.
    const last=this.role.information.states.get('tactics_macro_digest');
    const cached=last===this.baseline?.last?this.baseline:null;
    const prior=cached?cached.visible:projectDigest(last,previous);
    this.baseline={last,visible:projectDigest(prior,this.delivery),losses:cached?.losses};
    if(previous?.allows('losses')===false&&this.delivery?.allows('losses'))
      this.baseline.losses={...this.role.owner.tacticsDigest.visibleLosses?.own};
    const wait=this.active;
    if(!wait)return;
    if(this.delivery?.allows('production')===false)wait.completed=false;
    if(this.baseline.losses)wait.losses=this.baseline.losses;
  }
  playing(){
    const role=this.role,host=role.owner,s=host.session;
    return !host.stopped&&host.roles?.tactics===role&&!role.retired&&!role.failed&&
      role.phase==='active'&&!role.compaction&&s?.phase==='playing'&&s.actionsAllowed===true&&
      !s.stopped&&host.mode!=='protected'&&!!host.runRef&&!host.roleIncident;
  }
  // The number is optional. Keep a fence for peer messages and scope changes,
  // not for every new resource snapshot while a tool call is being generated.
  stamp(messages){
    if(!this.playing()||!messages.length)return null;
    const host=this.role.owner,s=host.session;
    const token={id:++this.sequence,session:s,episode:s.episodeId,generation:s.generation,
      run:host.runRef,goal:host.goalVersion};
    messages[messages.length-1]={...messages.at(-1),tactics_input:token.id};
    return token;
  }
  current(token){
    const host=this.role.owner,s=host.session;
    return token&&this.playing()&&token.session===s&&token.episode===s.episodeId&&
      token.generation===s.generation&&token.run===host.runRef&&token.goal===host.goalVersion;
  }
  begin(args,turnId,callId){
    const reason=invalid(args);
    if(reason)return rejected(reason);
    const role=this.role,host=role.owner;
    if(!turnId||role.activeTurn!==turnId||!this.playing())return rejected('tactics_wait_not_playing');
    if(this.active)return rejected('tactics_wait_in_progress');
    if(this.pendingPeers||!this.current(this.latest)||
       (args.after_input!==undefined&&(args.after_input<this.firstValid||args.after_input>this.latest.id))||
       this.latest.turnId!==turnId)return rejected('tactics_input_changed');
    const last=role.information.states.get('tactics_macro_digest');
    const cached=last===this.baseline?.last?this.baseline:null;
    const policy=Number.isInteger(role.digestRevision)?this.delivery?.since?.(role.digestRevision):null;
    const baseline=cached?cached.visible:projectDigest(last,policy??this.delivery);
    const met=matches(args,baseline);
    const started=performance.now();
    const entry={args,turnId,callId,token:this.latest,started,
      losses:cached?.losses??baseline?.visible_losses_this_run?.own};
    const task=new Promise(resolve=>{entry.resolve=resolve;});
    this.active=entry;
    host.record('tactics_wait_started',{...args,call_id:callId,turn_id:turnId,
      run_ref:host.runRef,episode_id:entry.token.episode}).catch(error=>host.fatal(error));
    if(met)this.finish('woken',met);
    else if(args.timeout_ms){
      const check=()=>{
        if(this.active!==entry)return;
        const remaining=args.timeout_ms-(performance.now()-started);
        if(remaining>0)entry.timer=setTimeout(check,Math.min(2147483647,Math.ceil(remaining)));
        else this.finish('timeout','timeout');
      };
      check();
    }
    return task;
  }
  // Remember only a match for the requested name, never an event payload.
  observe(messages){
    const entry=this.active;
    for(const message of messages){
      if(message.historical||message.replayed||message.type==='context_recovery'||
         (message.run_ref&&message.run_ref!==this.role.owner.runRef))continue;
      for(const record of message.records??[]){
        if(record.source!=='events'||record.restored_from_cache)continue;
        const rows=record.result?.events;
        for(const event of Array.isArray(rows)?rows:[record.result]){
          if(event?.kind!=='building_completed'||!integer(event.sequence)||
             event.sequence<=(this.lastCompletion??0))continue;
          this.lastCompletion=event.sequence;
          if(this.delivery?.allows('production')!==false&&entry?.args.building_completed&&
             event.building_name===entry.args.building_completed)
            entry.completed=true;
        }
      }
    }
  }
  // A held periodic preview does not advance the real receipt clock. Keep a
  // local clock so the next ordinary frame cannot masquerade as a new digest.
  digestDue(source){
    const wait=this.active;
    if(!this.current(wait.token)){
      this.cancel('context_changed');
      return Boolean(source.takeDigest({preview:true}));
    }
    const now=source.now(),last=wait.periodicAt??source.lastPeriodicAt;
    const periodic=last===null||now-last>=source.digestIntervalMs;
    if(wait.held&&!periodic&&
       (source.majorEventRevision===wait.majorRevision||now-wait.checkedAt<source.minEventDigestGapMs))return false;
    const preview=source.takeDigest({now,preview:true});
    if(!preview){
      // Completion can be the only change, e.g. a building already counted
      // during construction. Wake without manufacturing a snapshot receipt.
      if(wait.completed&&periodic)this.finish('woken','building_completed',true);
      return false;
    }
    if(!preview.result&&wait.completed&&periodic){
      this.finish('woken','building_completed',true);
      return true; // An independent knowledge notice is still due.
    }
    // A status can vanish before the next digest. Delivery is independent
    // of finishing this wait, which still requires a role-selected condition.
    if((this.delivery?.allows('view')!==false&&source.visibleEffects?.changed)||this.trigger(preview.result)||
       (preview.knowledgeUpdates?.length&&requested(wait.args,'knowledge_updates'))||
       (preview.result&&this.role.owner.watch?.wantsDigest(preview.result)))return true;
    wait.held=true;
    wait.checkedAt=now;
    wait.majorRevision=source.majorEventRevision;
    if(periodic)wait.periodicAt=now;
    return false;
  }
  // A preview never consumes the accumulator. Compare against the last
  // accepted digest, not the last preview or a previous episode.
  trigger(digest){
    const wait=this.active;
    digest=projectDigest(digest,this.delivery);
    if(!wait||!digest)return null;
    const own=digest.visible_losses_this_run?.own;
    if(requested(wait.args,'own_unit_lost')&&own?.units>(wait.losses?.units??0))return 'own_unit_lost';
    if(requested(wait.args,'own_building_lost')&&own?.buildings>(wait.losses?.buildings??0))return 'own_building_lost';
    const threat=digest.threat_summary?.counts;
    for(const [kind,count] of Object.entries(threat??{}))if(count>0&&requested(wait.args,kind))return kind;
    if(wait.completed)return 'building_completed';
    const id=wait.args.building_changed,delta=digest.building_changes;
    if(id&&(delta?.remove?.includes(id)||delta?.upsert?.some(row=>row.id===id)))return 'building_changed';
    return matches(wait.args,digest);
  }
  accepted(token,turnId,messages){
    if(this.baseline&&this.baseline.last!==this.role.information.states.get('tactics_macro_digest'))this.baseline=null;
    const peer=messages.some(m=>m.type==='role_message');
    if(token&&(peer||!this.current(this.latest)||this.latest.turnId!==turnId))this.firstValid=token.id;
    this.latest=token?{...token,turnId}:null;
    if(!this.active)return;
    const records=messages.filter(m=>!m.historical&&!m.replayed)
      .flatMap(m=>m.records??[]).filter(r=>!r.restored_from_cache);
    const digest=projectDigest(records.find(r=>r.source==='tactics_macro_digest')?.result,this.delivery);
    if(!this.current(this.active.token)){
      this.cancel(messages.find(m=>m.type!=='information')?.type??'context_changed');return;
    }
    const args=this.active.args;
    const reason=peer?'role_message':this.trigger(digest)??records.flatMap(r=>{
      if(r.source==='events')return (r.result?.events??[r.result])
        .filter(e=>this.delivery?.allowsEvent?.(e?.kind,e)!==false).map(e=>e?.kind);
      if(r.source==='tactics_macro_digest')return digest?[r.source]:[];
      return this.delivery?.allowsSource?.(r.source)===false?[]:[r.source];
    })
      .find(kind=>kind&&requested(args,kind));
    if(reason)this.finish('woken',reason,!!digest);
  }
  cancel(reason){
    this.finish('interrupted',reason);
  }
  reset(reason){
    this.cancel(reason);
    this.latest=null;this.lastCompletion=0;this.baseline=null;
  }
  finish(status,reason,deliveredDigest=false){
    const wait=this.active;
    if(!wait)return;
    this.active=null;
    clearTimeout(wait.timer);
    const host=this.role.owner;
    if(status!=='interrupted'&&!this.current(wait.token)){status='interrupted';reason='context_changed';}
    // A goal update can itself supply the next valid token. Never erase
    // that newer input when interrupting a wait registered under the old goal.
    if(status==='interrupted'&&this.latest===wait.token)this.latest=null;
    const result={status,triggered_by:reason,elapsed_ms:Math.floor(performance.now()-wait.started)};
    wait.resolve(result);
    host.record('tactics_wait_finished',{...result,call_id:wait.callId,turn_id:wait.turnId,
      run_ref:wait.token.run,episode_id:wait.token.episode}).catch(error=>host.fatal(error));
    if(wait.held&&!deliveredDigest&&status!=='interrupted')host.queueTacticsDigest([],null);
  }
}

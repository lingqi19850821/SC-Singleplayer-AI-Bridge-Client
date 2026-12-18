// One current public baseline per managed source for model-compaction rebase.
import {compactCard,deltaRecord,groupUnitChanges} from './information_projection.mjs';
import {isCurrentView,omitCachedCombatEffects} from './tactics_visible_effects.mjs';
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const copy=value=>structuredClone(value);
const viewportMarkers='view_minimap_markers';
function belongsToView(snapshot,view){
  const camera=view?.terrain?.camera??view?.camera;
  return isCurrentView(view)&&camera&&snapshot?.camera&&
    ['x','y','width','height'].every(k=>Number.isFinite(camera[k])&&camera[k]===snapshot.camera[k]);
}
function encode(value){
  if(typeof value==='number'&&Object.is(value,-0))return '-0';
  if(Array.isArray(value))return '['+value.map(encode).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.entries(value).map(([key,item])=>JSON.stringify(key)+':'+encode(item)).join(',')+'}';
  return JSON.stringify(value);
}
export {encode as encodeInformationInput};

const STATIC_PROSE_KEYS=new Set([
  'membership_semantics','identity_semantics','classification_source','fog_semantics',
  'geometry_source','height_levels','height_semantics','movement_semantics',
  'entity_identity','entity_identity_semantics','coordinate_system',
]);
const THREAT_EVENT_KINDS=new Set([
  'own_under_attack','enemy_in_view','offscreen_enemy_contact',
  'nuclear_launch_warning','nuclear_marker_seen',
]);
const MAX_RECENT_THREATS=8;
export function isAttackLocationAlert(event){
  return event?.kind==='own_under_attack'&&event.location_alert===true&&event.offscreen===true;
}
// v59 stored two kinds of on-screen location pulses. Restore a located weapon
// impact to the original public type-9 record. A position-only pulse had no
// pre-v59 on-screen event. Other default combat data passes through untouched.
function originalAttackEvent(event,tacticsImmediate=false){
  if(event?.kind!=='own_under_attack')return event;
  if(isAttackLocationAlert(event)){
    // Old APIs and saved deliveries may still include an individual victim.
    // Keep the location even when no type was recorded.
    if(!own(event,'victim_entity_token'))return event;
    const {victim_entity_token,...alert}=event;
    return alert;
  }
  if(tacticsImmediate)return null;
  if(event.location_alert!==true)return event;
  if(event.feedback!=='visible_weapon_impact')return null;
  const {location_alert,camera_target,victim_entity_token,...weaponEvent}=event;
  return weaponEvent;
}
function projectAttackRows(rows,project){
  let output=null;
  for(let i=0;i<rows.length;i++){
    const row=rows[i],value=project(row);
    if(value!==row&&!output)output=rows.slice(0,i);
    if(output&&(value!==null||row===null))output.push(value);
  }
  return output??rows;
}
export function normalizeAttackLocationMessages(messages,{tacticsImmediate=false}={}){
  const project=event=>originalAttackEvent(event,tacticsImmediate);
  return projectAttackRows(messages,message=>{
    if(!message||typeof message!=='object')return message;
    let result=message;
    for(const key of ['records','observations']){
      if(!Array.isArray(message[key]))continue;
      const records=projectAttackRows(message[key],record=>{
        if(record?.source!=='events'||!record.result)return record;
        if(!Array.isArray(record.result.events)){
          const event=project(record.result);
          return event===record.result?record:event&&{...record,result:event};
        }
        const original=record.result.events,events=projectAttackRows(original,project);
        // An older durable delivery may have had its last unsupported event
        // removed by the worker. It still needs an ACK, but has no model input.
        if(!events.length&&record.update==='append'&&
           (events!==original||record.result.filtered_onscreen_location===true))return null;
        if(events===original)return record;
        return events.length?{...record,result:{...record.result,events}}:null;
      });
      if(records!==message[key])result={...result,[key]:records};
    }
    if(Array.isArray(message.recent_threats)){
      const threats=projectAttackRows(message.recent_threats,event=>originalAttackEvent(event));
      if(threats!==message.recent_threats){
        result={...result};
        if(threats.length)result.recent_threats=threats;else delete result.recent_threats;
      }
    }
    if(result!==message&&message.type==='information'&&result.records?.length===0&&
       !result.observations?.length)return null;
    return result;
  });
}
function collectRecentThreats(record,items,historical){
  if(record?.source!=='events'||!Array.isArray(record.result?.events))return;
  for(const item of record.result.events){
    if(!item||typeof item!=='object'||Array.isArray(item))continue;
    if(isAttackLocationAlert(item)&&
       (historical||items.some(previous=>isAttackLocationAlert(previous)&&previous.sequence===item.sequence)))continue;
    const objective=item.kind==='text'&&typeof item.text==='string'&&
      item.text.includes('NEW MISSION OBJECTIVES');
    if(!THREAT_EVENT_KINDS.has(item.kind)&&!objective)continue;
    items.push(copy(item));
    if(items.length>MAX_RECENT_THREATS)items.splice(0,items.length-MAX_RECENT_THREATS);
  }
}
function withoutCachedThreats(message){
  // Role recovery reuses an Operator baseline object. Only the Operator's own
  // context_recovery may carry the cached threat tail to the model.
  if(!message||typeof message!=='object'||Array.isArray(message)||
      message.type==='context_recovery'||!own(message,'recent_threats'))return message;
  const {recent_threats,...rest}=message;return rest;
}

function compactUnitRow(row,mapKey=null){
  if(!row||typeof row!=='object'||Array.isArray(row))return row;
  const out={};
  for(const [k,v] of Object.entries(row)){
    if(k==='entity_token'&&mapKey!==null&&v===mapKey)continue;
    if(k==='position_basis'&&v==='unit_center')continue;
    if(k==='visible_states'&&Array.isArray(v)&&v.length===0)continue;
    if(k==='work'&&v&&typeof v==='object'&&!Array.isArray(v)&&v.research===null&&v.upgrade===null&&Object.keys(v).length===2)continue;
    if(k==='knowledge_token'&&(v===row.type_token||(typeof row.name==='string'&&v==='name:'+row.name)))continue;
    if(k==='tile_position'&&v&&typeof v==='object'&&row.position&&typeof row.position==='object'&&
       v.x===Math.floor(row.position.x/32)&&v.y===Math.floor(row.position.y/32))continue;
    out[k]=v;
  }
  return out;
}

function compactSiteRow(row,mapKey=null){
  if(!row||typeof row!=='object'||Array.isArray(row))return row;
  const out={};
  for(const [k,v] of Object.entries(row)){
    if(k==='site_token'&&mapKey!==null&&v===mapKey)continue;
    if(k==='temporal'&&v==='last_observed')continue;
    if(k==='remaining'&&v&&typeof v==='object'&&!Array.isArray(v)&&v.status==='unknown'&&Object.keys(v).length===1)continue;
    out[k]=v;
  }
  return out;
}

function compactResult(source,update,result){
  if(!result||typeof result!=='object'||Array.isArray(result))return result;
  if(update==='patch'&&(source==='own_units'||source==='observe_view')&&
     (result.set||result.remove)&&Object.keys(result).every(k=>k==='set'||k==='remove')&&
     (result.set===undefined||result.set&&typeof result.set==='object'&&!Array.isArray(result.set))&&
     (result.remove===undefined||Array.isArray(result.remove))){
    return groupUnitChanges(source,{set:result.set??{},remove:result.remove??[]},compactUnitRow);
  }
  if(update==='patch'&&result.set&&typeof result.set==='object'&&Array.isArray(result.remove)){
    const setOut=result.set;
    const out={};
    if(Object.keys(setOut).length)out.set=setOut;
    if(result.remove.length)out.remove=result.remove;
    return out;
  }
  if(source==='command_card')return compactCard(result);
  const out={};
  for(const [k,v] of Object.entries(result)){
    if(STATIC_PROSE_KEYS.has(k))continue;
    if(k==='terrain'&&v&&typeof v==='object'&&!Array.isArray(v)){
      const terrain={};
      for(const [tk,tv] of Object.entries(v))if(!STATIC_PROSE_KEYS.has(tk))terrain[tk]=tv;
      out[k]=terrain;
    }else if(k==='units'&&(source==='own_units'||source==='observe_view')){
      if(Array.isArray(v))out[k]=v.map(row=>compactUnitRow(row,null));
      else if(v&&typeof v==='object')out[k]=Object.fromEntries(Object.entries(v).map(([key,row])=>[key,compactUnitRow(row,key)]));
      else out[k]=v;
    }else if(k==='members'&&source==='current_selection'&&Array.isArray(v)){
      out[k]=v.map(row=>compactUnitRow(row));
    }else if(k==='sites'&&source==='resource_sites'&&v&&typeof v==='object'&&!Array.isArray(v)){
      out[k]=Object.fromEntries(Object.entries(v).map(([key,row])=>[key,compactSiteRow(row,key)]));
    }else{
      out[k]=v;
    }
  }
  return out;
}

function pairedRoster(records,accepted){
  const rows=records.filter(r=>r?.source==='own_units');
  if(rows.length!==1)return null;
  const record=rows[0];
  if(record.update==='replace')return record.result;
  if(record.update!=='patch'||!accepted.ownUnits)return null;
  // An old log or an already projected patch may lack a complete base.
  // In that case keep the selection's original, separately dated positions.
  try{return applyInformationPatch(accepted.ownUnits,record.result);}
  catch{return null;}
}

export function compactInformationForModel(text,accepted=null){
  let messages;
  try{messages=JSON.parse(text);}catch{return text;}
  if(!Array.isArray(messages))return text;
  // Only a live replacement can become a model delta. No mutation of the
  // accepted map: failed submissions and stale guards must leave it intact.
  const seen=new Set();
  const compacted=messages.map(message=>{
    if(!message||typeof message!=='object'||Array.isArray(message))return message;
    if(!['information','context_recovery','role_recovery'].includes(message.type))return message;
    const live=message.type==='information'&&!message.historical&&!message.replayed&&
      accepted?.run&&message.run_ref===accepted.run&&
      (!message.current_run_ref||message.current_run_ref===accepted.run);
    const out={};
    for(const [k,v] of Object.entries(message)){
      if(k==='schema'&&v==='scapi.automatic-information.v1')continue;
      if(k==='replayed'&&v===false)continue;
      if(k==='historical'&&v===false)continue;
      if(k==='current_run_ref'&&v===message.run_ref)continue;
      if((k==='records'||k==='observations')&&Array.isArray(v)){
        const linkRoster=live&&!seen.has('own_units')&&v.some(r=>r?.source==='current_selection'&&
          Number.isSafeInteger(r.result?.positions_observed_tick_ms));
        const roster=linkRoster?pairedRoster(v,accepted):null;
        out[k]=v.map(record=>{
          if(!record||typeof record!=='object'||Array.isArray(record))return record;
          const prior=live&&!seen.has(record.source)&&accepted.records?.get(record.source);
          seen.add(record.source);
          if(prior&&prior.origin!=='accepted_action_feedback'&&record.update==='replace'){
            const delta=deltaRecord(record,prior.result,roster);
            if(delta)return delta;
          }
          return {...record,result:compactResult(record.source,record.update,record.result)};
        });
      }else{
        out[k]=v;
      }
    }
    if(message.type==='context_recovery'&&!own(out,'record_defaults')&&
        Array.isArray(out.records)&&out.records.length>1&&out.records.every(r=>
          r?.restored_from_cache===true&&r.observation_time_preserved===true&&
          r.temporal==='cached_observation_not_new_observation')){
      out.record_defaults={restored_from_cache:true,observation_time_preserved:true,
        temporal:'cached_observation_not_new_observation'};
      out.records=out.records.map(({restored_from_cache,observation_time_preserved,temporal,...row})=>row);
    }
    return out;
  });
  return encode(compacted);
}
function tokens(pointer){
  if(typeof pointer!=='string'||(pointer!==''&&!pointer.startsWith('/'))||/~(?![01])/.test(pointer))
    throw new Error('invalid public information JSON pointer');
  return pointer===''?[]:pointer.slice(1).split('/').map(part=>part.replace(/~1/g,'/').replace(/~0/g,'~'));
}
function index(array,key,{append=false}={}){
  if(!/^(0|[1-9][0-9]*)$/.test(key))throw new Error('invalid public information array index');
  const n=Number(key);
  if(!Number.isSafeInteger(n)||n<0||n>array.length||(!append&&n===array.length))
    throw new Error('public information array index out of range');
  return n;
}
function member(object,key){
  if(object===null||typeof object!=='object'||!own(object,key))
    throw new Error('public information patch has no matching baseline path');
  if(Array.isArray(object))index(object,key);
  return object[key];
}
function assign(object,key,value){
  if(object===null||typeof object!=='object')throw new Error('public information patch parent is not a container');
  if(Array.isArray(object)){object[index(object,key,{append:true})]=copy(value);return;}
  Object.defineProperty(object,key,{value:copy(value),enumerable:true,writable:true,configurable:true});
}
export function applyInformationPatch(value,patch){
  if(!patch||typeof patch!=='object'||Array.isArray(patch)||
      !patch.set||typeof patch.set!=='object'||Array.isArray(patch.set)||!Array.isArray(patch.remove)||
      Object.keys(patch).some(key=>!['set','remove'].includes(key)))throw new Error('invalid public information patch');
  let result=copy(value);
  for(const pointer of patch.remove){
    const path=tokens(pointer);
    if(!path.length)throw new Error('removing public view root is unsupported');
    let parent=result;
    for(const part of path.slice(0,-1))parent=member(parent,part);
    const key=path.at(-1);member(parent,key);
    if(Array.isArray(parent))parent.splice(index(parent,key),1);else delete parent[key];
  }
  for(const [pointer,newValue] of Object.entries(patch.set)){
    const path=tokens(pointer);
    if(!path.length){result=copy(newValue);continue;}
    let parent=result;
    for(const part of path.slice(0,-1))parent=member(parent,part);
    assign(parent,path.at(-1),newValue);
  }
  return result;
}

export class PlayerInformationState {
  constructor(){this.run=null;this.states=new Map();this.records=new Map();this.context=null;
    this.versions=new Map();this.version=0;this.recentThreats=[];this.viewNeedsRefresh=false;}
  get view(){return this.states.get('observe_view');}
  get hasBaseline(){return this.states.has('observe_view');}
  get ownUnits(){return this.states.get('own_units');}
  baselineSources(){return [...this.records.keys()];}
  rememberFeedback(source,item){
    if(!this.run||item?.fresh!==true||!item.result||item.result.status==='outcome_unknown')return;
    if(item.result.status==='rejected'&&item.result.reason==='busy'&&
        this.states.get(source)?.status==='observed')return;
    this.states.set(source,copy(item.result));
    this.records.set(source,{source,update:'replace',result:copy(item.result),
      ...(item.observed_at_utc?{observed_at_utc:item.observed_at_utc}:{}),origin:'accepted_action_feedback'});
    this.versions.set(source,++this.version);
  }
  recoveryMessage({run=this.run,generation}={}){
    if(run!==this.run)throw new Error('compaction baseline run changed');
    // Only current replacement state is retained. Append/upsert events,
    // knowledge, building history and terrain/reference databases stay out.
    const recent=projectAttackRows(this.recentThreats,event=>originalAttackEvent(event));
    return {type:'context_recovery',schema:'scapi.context-recovery.v1',run_ref:run,generation,
      ...(this.context?{context:copy(this.context)}:{}),
      records:[...this.records.values()].map(record=>({...omitCachedCombatEffects(copy(record)),update:'replace',
        restored_from_cache:true,observation_time_preserved:true,
        temporal:'cached_observation_not_new_observation'})),
      ...(recent.length?{recent_threats:recent.map(item=>({...copy(item),
        restored_from_cache:true}))}:{})};
  }
  prepare(text,{rebase=false,rebaseSources=null}={}){
    const original=JSON.parse(text);
    if(!Array.isArray(original))throw new Error('information input must be a message array');
    const messages=normalizeAttackLocationMessages(original);
    let run=this.run,states=new Map(this.states),recordsState=new Map(this.records),context=this.context,
      viewNeedsRefresh=this.viewNeedsRefresh,
      recentThreats=projectAttackRows(this.recentThreats,event=>originalAttackEvent(event)).map(copy),
      hasView=false,changed=false,sanitized=messages!==original;
    const originalRun=this.run,preparedVersions=new Map(this.versions);
    const deliveredSources=new Set();
    const output=messages.map(sourceMessage=>{
      let message=withoutCachedThreats(sourceMessage);
      if(message!==sourceMessage)sanitized=true;
      // Keep the envelope and its ACK identity. A replayed minimap is never
      // evidence of what is displayed at the current camera.
      if(message.historical===true||message.replayed===true){
        const key=Array.isArray(message.records)?'records':'observations';
        if(Array.isArray(message[key])&&message[key].some(r=>r.source===viewportMarkers)){
          message={...message,[key]:message[key].filter(r=>r.source!==viewportMarkers)};
          sanitized=true;
        }
      }
      // Only the trusted host supplies the live run independently of the stored
      // batch's origin. A fresh cache can accept same-run replay without ever
      // treating an old-run historical payload as its current baseline.
      if(typeof message.current_run_ref==='string'&&message.current_run_ref!==run){
        run=message.current_run_ref;states=new Map();recordsState=new Map();context=null;recentThreats=[];viewNeedsRefresh=false;
      }
      if(message.run_ref!==undefined&&message.run_ref!==run){
        if(message.historical===true)return message;
        run=message.run_ref;states=new Map();recordsState=new Map();context=null;recentThreats=[];viewNeedsRefresh=false;
      }
      if(message.type==='context')context=copy(message);
      // During retry a tactics recovery can intentionally omit the digest.
      // The first subsequent delivery then owes the new context a full table.
      if(message.type==='role_recovery'){
        states.delete('tactics_macro_digest');
        recordsState.delete('tactics_macro_digest');
      }
      const key=Array.isArray(message.records)?'records':Array.isArray(message.observations)?'observations':null;
      if(!key)return message;
      const records=message[key].map(record=>{
        const source=record.source;
        if(typeof source!=='string'||!record.result)return record;
        if(source===viewportMarkers){
          if(record.result.status!=='observed'){
            states.delete(source);recordsState.delete(source);
            return record;
          }
          if(!belongsToView(record.result,states.get('observe_view'))){
            sanitized=true;
            return {source,update:'replace',result:{status:'unavailable',reason:'viewport_changed'}};
          }
        }
        collectRecentThreats(record,recentThreats,message.historical===true||message.replayed===true);
        const managed=['observe_view','own_units','resource_sites'].includes(source);
        const recoverable=(record.update==='replace'||managed)&&
          !['placement_preview','events','events_head','learning_status','menu_status','terrain_updates',
            'terrain','terrain_view','knowledge','knowledge_updates','tips','experience',
            'remembered_buildings','learned_observation'].includes(source);
        if(!recoverable)return record;
        if(source==='observe_view')hasView=true;
        deliveredSources.add(source);
        // The recovery text deliberately omits transient effects. It is a
        // projection of an accepted observation, never a new API baseline.
        if(message.type==='context_recovery'&&record.restored_from_cache===true&&
           (source==='observe_view'||source==='selected_panel')){
          if(source==='observe_view')viewNeedsRefresh=true;
          return record;
        }
        let projected=record;
        if(record.update==='replace'){
          // A transient busy rejection is not a new observed baseline. Keep the
          // cached current value while still emitting the live record unchanged.
          if(record.result.status==='rejected'&&record.result.reason==='busy'&&
              states.get(source)?.status==='observed')return record;
          states.set(source,copy(record.result));recordsState.set(source,copy(record));
        }else{
          if(record.update!=='patch')throw new Error('unsupported public view update');
          if(!states.has(source))throw new Error('public '+source+' patch arrived before its complete baseline');
          const value=applyInformationPatch(states.get(source),record.result);states.set(source,value);
          recordsState.set(source,{...copy(record),update:'replace',result:copy(value)});
          if(rebase&&(!rebaseSources||rebaseSources.has(source))){
            changed=true;projected=recordsState.get(source);
          }
        }
        // The first live view after a filtered input must also restore fields
        // that were unchanged on the wire. Consume this obligation on ACK only.
        if(source==='observe_view'){
          if(states.has(viewportMarkers)&&(message.historical===true||message.replayed===true||
              !belongsToView(states.get(viewportMarkers),states.get(source)))){
            states.delete(viewportMarkers);recordsState.delete(viewportMarkers);
          }
          if(message.historical===true||message.replayed===true)viewNeedsRefresh=true;
          else if(viewNeedsRefresh){
            changed=true;projected=recordsState.get(source);
            if(isCurrentView(projected.result))viewNeedsRefresh=false;
            else projected=omitCachedCombatEffects(copy(projected));
          }
        }
        // A delivered view should be readable without replaying a chain of
        // grid-index edits. Preserve the original patches for the wire baseline.
        if(source==='observe_view'&&projected.update==='patch'&&!message.historical&&
           !message.replayed&&!record.restored_from_cache&&isCurrentView(states.get(source))){
          const fighters=states.get(source).interceptors;
          if(fighters&&Object.values(fighters).some(group=>Array.isArray(group?.cell_counts))){
            const {set,remove}=projected.result;
            const outside=path=>path!=='/interceptors'&&!path.startsWith('/interceptors/');
            if(!Object.hasOwn(set,'')){
              projected={...projected,result:{
                set:{...Object.fromEntries(Object.entries(set).filter(([path])=>outside(path))),
                     '/interceptors':copy(fighters)},
                remove:remove.filter(outside)}};
              sanitized=true;
            }
          }
        }
        return projected;
      });
      return {...message,[key]:records};
    });
    // Applies even when a historical batch was correctly excluded from the
    // new run's cache. Preserve all genuine current observations and cursors.
    for(let i=0;i<output.length;i++){
      const message=output[i];
      if(message?.historical!==true&&message?.replayed!==true)continue;
      const key=Array.isArray(message.records)?'records':'observations';
      const field=r=>r?.source==='observe_view'||r?.source==='selected_panel'||r?.source==='tactics_macro_digest';
      if(!Array.isArray(message[key])||!message[key].some(field))continue;
      output[i]={...message,[key]:message[key].map(r=>field(r)?omitCachedCombatEffects(copy(r)):r)};
      sanitized=true;
    }
    let committed=false;
    return {text:(changed||sanitized)?encode(output):text,hasView,hasRebasableInformation:deliveredSources.size>0,
      deliveredSources:[...deliveredSources],rebased:changed,
      commit:()=>{
        if(committed)throw new Error('information receipt committed twice');
        // Fresh action feedback can arrive while app-server accepts this input.
        // Its newer source value must survive the staged commit of older input.
        const versions=run===this.run?new Map(this.versions):new Map();
        if(run===originalRun&&run===this.run)for(const source of this.records.keys()){
          if((this.versions.get(source)??0)>(preparedVersions.get(source)??0)){
            states.set(source,this.states.get(source));recordsState.set(source,this.records.get(source));
          }
        }
        for(const source of deliveredSources)if(run!==originalRun||(versions.get(source)??0)===(preparedVersions.get(source)??0))
          versions.set(source,++this.version);
        committed=true;this.run=run;this.states=states;this.records=recordsState;this.context=context;
        this.versions=versions;this.recentThreats=recentThreats;this.viewNeedsRefresh=viewNeedsRefresh;
      }};
  }
}

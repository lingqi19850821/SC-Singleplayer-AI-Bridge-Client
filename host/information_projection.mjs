// These projections are for the model only. Public records, outbox receipts,
// action tickets and PlayerInformationState always use the canonical values.
import {isDeepStrictEqual as equal} from 'node:util';

const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const owns=(o,k)=>Object.hasOwn(o,k);

// A button is reconstructed with {...button_base,slot:row.slot}. Keep every
// original ticket when even one row cannot be represented this way.
export function compactCard(card){
  const rows=card?.buttons;
  if(card?.status!=='observed'||!Array.isArray(rows)||rows.length<2||
     !object(rows[0]?.button)||owns(card,'button_base'))return card;
  const {slot,...base}=rows[0].button;
  if(!Number.isSafeInteger(slot)||typeof base.process_creation!=='string'||
      !Number.isSafeInteger(base.card_generation)||
      !rows.every(row=>Number.isSafeInteger(row?.slot)&&equal(row.button,{...base,slot:row.slot})))return card;
  return {...card,button_base:base,buttons:rows.map(({button,...row})=>row)};
}

// Group the existing RFC6901 changes. A pair carries x and y, with null for
// the unchanged axis. An insertion is a complete row, never a partial move.
export function groupUnitChanges(source,patch,compactRow){
  const moves=Object.create(null),added=Object.create(null),fields=Object.create(null),set=Object.create(null);
  for(const [path,value] of Object.entries(patch.set)){
    const match=/^\/units\/(entity:[a-zA-Z0-9_-]+)(?:\/(.+))?$/.exec(path);
    if(!match){set[path]=value;continue;}
    const [,token,key]=match;
    if(!key){added[token]=compactRow(value,token);continue;}
    if((key==='position/x'||key==='position/y')&&Number.isSafeInteger(value)){
      (moves[token]??=[null,null])[key.endsWith('/x')?0:1]=value;
      continue;
    }
    if(source==='observe_view'&&(key==='tile_position/x'||key==='tile_position/y')){
      const px=patch.set['/units/'+token+'/position/'+key.at(-1)];
      if(Number.isSafeInteger(px)&&Math.floor(px/32)===value)continue;
    }
    (fields[token]??=Object.create(null))[key]=value;
  }
  // When motion/state also changes the entity needs only one key.
  for(const [token,xy] of Object.entries(moves)){
    if(fields[token]&&!owns(fields[token],'xy')){
      fields[token].xy=xy;
      delete moves[token];
    }
  }
  const result={};
  if(patch.remove.length)result.remove=patch.remove;
  if(Object.keys(set).length)result.set=set;
  if(Object.keys(added).length)result.add_units=added;
  if(Object.keys(moves).length)result.xy=moves;
  if(Object.keys(fields).length)result.unit_fields=fields;
  return result;
}

function changedFields(previous,current,always=[]){
  const result=Object.create(null);
  for(const [k,v] of Object.entries(current))
    if(always.includes(k)||!owns(previous,k)||!equal(previous[k],v))result[k]=v;
  const removed=Object.keys(previous).filter(k=>!owns(current,k));
  if(removed.length)result.clear=removed;
  return result;
}

function selectionChanges(before,after,roster){
  const {members:old,positions_observed_tick_ms:priorTick,...oldHeader}=before;
  const {members,positions_observed_tick_ms:tick,...header}=after;
  const ticket=after.selection;
  if((tick===undefined)!==(priorTick===undefined))return null;
  if(!ticket||!after.owned||!equal(header,oldHeader)||!Array.isArray(members)||!Array.isArray(old)||
     !members.length||ticket.count!==members.length||old.length!==members.length)return null;
  if(new Set(members.map(row=>row?.entity_token)).size!==members.length)return null;
  const changes=Object.create(null);
  // A selection combines live panel values with positions from one earlier
  // own census. Link only to an exact, same-message copy of every position.
  const shared=Number.isSafeInteger(tick)&&roster?.status==='observed'&&
    roster.temporal!=='last_observed_not_current'&&roster.observed_tick_ms===tick&&
    members.every(row=>{
      const peer=roster.units?.[row?.entity_token];
      return peer&&object(row?.position)&&equal(row.position,peer.position)&&
        (row.type_token??row.knowledge_token)===(peer.type_token??peer.knowledge_token)&&
        ['entity_token','name','knowledge_token','owner_token','position_basis','gathering','constructing','construction_target','repairing','bounds_px']
          .every(key=>equal(row[key],peer[key]));
    });
  let linked=false;
  for(const [index,row] of members.entries()){
    const prior=old[index],id=row?.entity_token;
    if(typeof id!=='string'||!id||id!==prior?.entity_token||
       row.type_token!==prior.type_token||row.knowledge_token!==prior.knowledge_token||
       row.name!==prior.name||row.owner_token!==prior.owner_token||owns(row,'clear'))return null;
    const delta=changedFields(prior,row);
    if(shared&&owns(delta,'position')){delete delta.position;linked=true;}
    if(Object.keys(delta).length)changes[id]=delta;
  }
  return {member_changes:changes,...(tick!==undefined?{positions_observed_tick_ms:tick}:{}),
    ...(linked?{positions_from_own_units:true}:{})};
}

function keyedRows(rows){
  if(!Array.isArray(rows))return null;
  const byToken=new Map();
  for(const row of rows){
    const token=row?.token;
    if(typeof token!=='string'||!token||byToken.has(token))return null;
    byToken.set(token,row);
  }
  return byToken;
}

// Table order is not identity. Modes with distinct tokens remain separate.
// Duplicate / missing keys require a full replacement of the table.
function capabilitiesDelta(before,after){
  const old=keyedRows(before),current=keyedRows(after);
  if(!old||!current)return null;
  const upsert=after.filter(row=>!equal(old.get(row.token),row));
  const remove=[...old.keys()].filter(token=>!current.has(token));
  return {upsert,remove};
}

const persistentTables=['building_changes','building_memory','resource_changes','resource_memory'];

export function deltaRecord(record,previous,roster=null){
  if(!object(previous)||!object(record.result)||record.update!=='replace')return null;
  const {source,result}=record;
  let delta;
  if(source==='current_selection'){
    delta=selectionChanges(previous,result,roster);
  }else if(source==='learned_capabilities'||source==='tactics_macro_digest'){
    if(source==='learned_capabilities'&&(previous.status!=='observed'||result.status!=='observed'))return null;
    if(source==='tactics_macro_digest'&&(!result.run_ref||result.run_ref!==previous.run_ref))return null;
    const field=source==='learned_capabilities'?'units':'unit_capabilities';
    // Threat counts and visible effects are specific to this interval, even
    // when their values happen to be identical to the previous digest.
    delta=changedFields(previous,result,['run_ref','action_seq','threat_summary','visible_unit_effects',
      'visible_recall','recent_spell_sightings','viewport_interceptors','recent_interceptors',...persistentTables]);
    // Omission leaves the independently maintained map tables intact.
    if(source==='tactics_macro_digest'&&delta.clear){
      delta.clear=delta.clear.filter(k=>!persistentTables.includes(k));
      if(!delta.clear.length)delete delta.clear;
    }
    if(owns(delta,field)){
      const diff=capabilitiesDelta(previous[field],result[field]);
      if(diff){delete delta[field];delta.capability_changes=diff;}
      else if(source==='learned_capabilities')return null;
    }
  }
  if(!delta||JSON.stringify(delta).length>=JSON.stringify(result).length)return null;
  return {...record,update:'delta',result:delta};
}

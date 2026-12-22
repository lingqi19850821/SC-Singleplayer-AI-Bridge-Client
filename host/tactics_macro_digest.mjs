// Tactics minimap-style macro digest.
//
// This is a pure consumer of the already-delivered public information fanout.
// It never asks the game worker for another read, never reaches into the
// Operator's private RPC/delivery state, and never exposes individual units,
// terrain cells or raw observation records to the Tactics model.
import {PlayerInformationState, applyInformationPatch, isAttackLocationAlert,normalizeAttackLocationMessages} from './player_information_state.mjs';
import {TacticsBuildings} from './tactics_buildings.mjs';
import {TacticsVisibleEffects} from './tactics_visible_effects.mjs';

export const TACTICS_IMMEDIATE_SOURCES=Object.freeze([
  'objectives','events','experience','lifecycle_status','menu_status','session','state',
]);

// Raw records Tactics must not receive. The digest synthesizes the macro view
// from these records inside the trusted host, not inside the model context.
export const TACTICS_DROPPED_SOURCES=Object.freeze([
  'current_selection','command_card','selected_panel','build_sites','placement_preview',
  'own_units','observe_view','resource_sites','remembered_buildings','building_memory_status',
  'minimap_geometry','ui_counters','list_views','saved_views','list_saves','resources',
  'terrain','terrain_view','terrain_updates','screen_terrain','screen_terrain_creep','knowledge',
  'learned_capabilities','view_minimap_markers',
]);

export const TACTICS_RECOVERY_SOURCES=Object.freeze([
  'objectives','lifecycle_status','menu_status','session','state',
]);

// Routine combat pulses are folded into threat_summary, while routine
// production/building/unit completion and HUD notification events are left to
// the digest's world summary instead of being pasted into the Tactics context
// as raw immediate events.
export const TACTICS_IMMEDIATE_DROPPED_EVENT_KINDS=new Set([
  'own_under_attack','enemy_in_view','offscreen_enemy_contact','contact_no_longer_current',
  'production_completed','building_completed','unit_trained','notification',
  'ui_error','visible_death',
]);

export function tacticsAttackLocation(event){
  // Only the victim's public alert and its camera jump belong in Tactics.
  const result={kind:event.kind};
  if(event.location_alert===true)result.location_alert=true;
  for(const key of ['sequence','observed_tick_ms','minimap_pixel','camera_target','victim_type_name','victim_type_token'])
    if(Object.hasOwn(event,key))result[key]=event[key];
  if(event.offscreen===true)result.offscreen=true;
  return result;
}

const MAJOR_EVENT_KINDS=new Set([
  'own_under_attack','enemy_in_view','offscreen_enemy_contact',
  'nuclear_launch_warning','nuclear_marker_seen','minimap_ping',
]);
const THREAT_EVENT_KINDS=new Set([...MAJOR_EVENT_KINDS,'contact_no_longer_current',
  'nuclear_marker_no_longer_current']);
// Keep the compact summary bounded even during an event storm. Counts never
// expose raw event text, minimap pixels or unit details.
const MAX_PENDING_THREAT_EVENTS=999;
// Knowledge notices are token/revision references, never fact bodies. Keeping a
// bounded, ordered window lets them ride the next digest without waking Tactics.
const MAX_PENDING_KNOWLEDGE_UPDATES=128;
const SECTOR_ORDER=Object.freeze(['NW','N','NE','W','C','E','SW','S','SE']);
const SECTOR_GRID=Object.freeze([['NW','N','NE'],['W','C','E'],['SW','S','SE']]);
const OBSERVED_SOURCES=new Set(['observe_view','own_units','resource_sites','resources']);
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const isSafeInteger=value=>Number.isSafeInteger(value);
const hostActionSeq=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const clone=value=>structuredClone(value);
const valuesOf=value=>Array.isArray(value)?value:isObject(value)?Object.values(value):[];

// Keep the projection common to periodic output, recovery, queued messages
// and wait predicates. A run reference alone is never a report.
const digestFields=new Map(Object.entries({
  map:'map',player_colors:'map',
  resources:'resources',resource_clusters:'resources',resource_memory:'resources',resource_changes:'resources',
  own_summary:'own',own_groups:'own',building_changes:'buildings',building_memory:'buildings',
  enemy_observed:'view',visible_unit_effects:'view',visible_recall:'view',recent_spell_sightings:'view',
  viewport_interceptors:'view',recent_interceptors:'view',
  visible_losses_this_run:'losses',non_enemy_contacts:'contacts',threat_summary:'threats',
  unit_capabilities:'knowledge',capability_changes:'knowledge',
}));
const contactEnd='contact_no_longer_current';
const digestCategories=[...new Set(digestFields.values()),'other'];

export function projectDigest(result,delivery){
  if(!isObject(result))return null;
  if(!delivery||delivery.allEnabled)return result;
  const allowed=key=>delivery.allows(digestFields.get(key)??'other');
  const filtered={};
  let content=false;
  for(const [key,value] of Object.entries(result)){
    if(key==='run_ref'||key==='action_seq'){filtered[key]=value;continue;}
    if(key==='clear'){
      const clear=Array.isArray(value)?value.filter(allowed):[];
      if(!clear.length)continue;
      filtered.clear=clear;
    }else if(!allowed(key))continue;
    else if(key==='threat_summary'&&!delivery.allows('contacts')&&value?.counts?.[contactEnd]){
      // Legacy digests include contact expiry in the threat counter.
      const {[contactEnd]:removed,...counts}=value.counts;
      if(!Object.keys(counts).length)continue;
      filtered.threat_summary={counts,total:value.total-removed,
        last_kind:value.last_kind===contactEnd?null:value.last_kind};
    }else if(key==='own_summary'&&isObject(value)){
      const summary={...value};
      if(!delivery.allows('production'))delete summary.active_work;
      if(!delivery.allows('knowledge'))delete summary.unlearned_names;
      if(!Object.keys(summary).length)continue;
      filtered.own_summary=summary;
    }else filtered[key]=value;
    content=true;
  }
  return content?filtered:null;
}

// The all-on format includes placeholders for unobserved sources. If the
// only real sample is muted, those placeholders must not start a new turn.
function projectedWorld(result,delivery,previous){
  const world=projectDigest(result,delivery)??{run_ref:result.run_ref};
  if(!delivery||delivery.allEnabled)return world;
  if(world.map?.grid==='unknown_bounds'&&!previous?.has('map'))delete world.map;
  if(world.resources===null&&!previous?.has('resources'))delete world.resources;
  if(world.resource_clusters?.mineral_patches===null&&!previous?.has('resource_clusters'))delete world.resource_clusters;
  if(world.own_summary?.total_units===null&&!Object.keys(world.own_summary.by_name??{}).length&&
     !previous?.has('own_summary')){
    delete world.own_summary;delete world.own_groups;
  }
  if(world.enemy_observed?.currently_observed===false&&!previous?.has('enemy_observed'))delete world.enemy_observed;
  // The last active row disappearing is a real change even when this
  // subscription is the only remaining source in the digest.
  if(previous?.has('non_enemy_contacts')&&delivery.allows('contacts'))world.non_enemy_contacts??=[];
  if(previous?.has('unit_capabilities')&&delivery.allows('knowledge'))world.unit_capabilities??=[];
  return world;
}

function unitName(row){
  return typeof row?.name==='string'&&row.name.length?row.name:'unknown';
}

function unitPosition(row){
  const position=row?.position;
  return isObject(position)&&isSafeInteger(position.x)&&isSafeInteger(position.y)?
    {x:position.x,y:position.y}:null;
}

function gasRelation(row){
  return typeof row?.relation==='string'&&row.relation.length?row.relation:null;
}

function gasBuildingName(row){
  return typeof row?.name==='string'&&row.name.length?row.name:null;
}

function sparseRelationCounts(counts){
  return Object.fromEntries(Object.entries(counts).sort(([left],[right])=>left.localeCompare(right)));
}

function minimapPixel(value){
  return isObject(value)&&isSafeInteger(value.x)&&isSafeInteger(value.y)?{x:value.x,y:value.y}:null;
}

function contactKey(value){
  if(typeof value==='string'||typeof value==='number')return String(value);
  if(value===null||value===undefined)return null;
  try{return JSON.stringify(value);}catch{return null;}
}

function mapBounds(world){
  if(!isObject(world))return null;
  const width=isSafeInteger(world.width_px)?world.width_px:isSafeInteger(world.width)?world.width:null;
  const height=isSafeInteger(world.height_px)?world.height_px:isSafeInteger(world.height)?world.height:null;
  return isSafeInteger(width)&&isSafeInteger(height)&&width>0&&height>0?{width_px:width,height_px:height}:null;
}

function isColorName(value){
  return typeof value==='string'&&value.length<=32&&value===value.trim()&&
    /^[a-z]+(?:[ _-][a-z]+)*$/i.test(value);
}

function legendDisplayRules(rules){
  if(!isObject(rules))return null;
  const {own_units,neutral_units,other_players}=rules;
  const lines=[own_units,neutral_units,other_players];
  if(!lines.every(line=>typeof line==='string'&&line.length<=256&&line.trim()&&
      !/[^ -~]/.test(line)))return null;
  return {own_units,neutral_units,other_players};
}

function playerColorLegend(colors){
  if(colors?.status!=='observed'||!Array.isArray(colors.slots)||colors.slots.length!==12)return null;
  const rgb=value=>Array.isArray(value)&&value.length===3&&
    value.every(channel=>Number.isInteger(channel)&&channel>=0&&channel<=255);
  if(colors.slots.some((row,index)=>row?.player_slot!==index+1||!rgb(row.map_rgb)||!rgb(row.minimap_rgb)))
    return null;
  const {mode,own_player_slot,slots}=colors;
  const displayRules=legendDisplayRules(colors.display_rules);
  return {mode,own_player_slot,...(displayRules?{display_rules:displayRules}:{}),slots:slots.map(row=>({
    player_slot:row.player_slot,map_rgb:[...row.map_rgb],minimap_rgb:[...row.minimap_rgb],
    minimap_color_source:row.minimap_color_source,
    ...(rgb(row.remembered_minimap_rgb)?{remembered_minimap_rgb:[...row.remembered_minimap_rgb]}:{}),
    ...(isColorName(row.map_color_name)?{map_color_name:row.map_color_name}:{}),
    ...(isColorName(row.minimap_color_name)?{minimap_color_name:row.minimap_color_name}:{}),
  }))};
}

function sectorFor(position,bounds){
  if(!position)return 'unpositioned';
  if(!bounds){
    const x=Math.floor(position.x/512),y=Math.floor(position.y/512);
    return 'bucket:'+x+','+y;
  }
  const x=Math.max(0,Math.min(bounds.width_px-1,position.x));
  const y=Math.max(0,Math.min(bounds.height_px-1,position.y));
  const column=Math.min(2,Math.floor(x*3/bounds.width_px));
  const row=Math.min(2,Math.floor(y*3/bounds.height_px));
  return SECTOR_GRID[row][column];
}

function sectorOrder(sector){
  const index=SECTOR_ORDER.indexOf(sector);
  if(index>=0)return [0,index,0];
  if(sector==='unpositioned')return [2,0,0];
  const bucket=/^bucket:(-?\d+),(-?\d+)$/.exec(sector);
  if(bucket)return [1,Number(bucket[1]),Number(bucket[2])];
  return [3,0,0];
}

function compareSectors(a,b){
  const left=sectorOrder(a),right=sectorOrder(b);
  return left[0]-right[0]||left[1]-right[1]||left[2]-right[2];
}

function grouped(rows,bounds,{countsFor=unitName}={}){
  const groups=new Map();
  for(const row of rows){
    const position=unitPosition(row);
    const sector=sectorFor(position,bounds);
    let group=groups.get(sector);
    if(!group){
      group={sector,total:0,counts:{},sumX:0,sumY:0,positioned:0};
      groups.set(sector,group);
    }
    group.total++;
    const key=countsFor(row);
    group.counts[key]=(group.counts[key]??0)+1;
    if(position){group.sumX+=position.x;group.sumY+=position.y;group.positioned++;}
  }
  return [...groups.values()].sort((a,b)=>compareSectors(a.sector,b.sector)).map(group=>({
    sector:group.sector,
    center_px:group.positioned?{x:Math.round(group.sumX/group.positioned),y:Math.round(group.sumY/group.positioned)}:null,
    total:group.total,
    counts:group.counts,
  }));
}

function groupedByPlayerSlot(rows,bounds){
  const players=new Map();
  for(const row of rows){
    const slot=row.player_slot;
    const playerSlot=Number.isSafeInteger(slot)&&slot>=1&&slot<=12?slot:null;
    if(!players.has(playerSlot))players.set(playerSlot,[]);
    players.get(playerSlot).push(row);
  }
  if(![...players.keys()].some(slot=>slot!==null))return [];
  return [...players.entries()]
    .sort(([left],[right])=>(left??Infinity)-(right??Infinity))
    .flatMap(([player_slot,units])=>grouped(units,bounds).map(group=>({player_slot,...group})));
}

function groupedResources(rows,bounds){
  const groups=new Map();
  for(const row of rows){
    const position=unitPosition(row);
    const sector=sectorFor(position,bounds);
    let group=groups.get(sector);
    if(!group){
      group={sector,total:0,mineral_patches:0,natural_geysers:0,gas_buildings:0,
        gas_buildings_by_relation:{},gas_building_names:new Set(),
        known_mineral_patches:0,total_minerals_known:0,unknown_amount_count:0,sumX:0,sumY:0,positioned:0};
      groups.set(sector,group);
    }
    group.total++;
    const kind=row?.resource_kind;
    if(kind==='mineral')group.mineral_patches++;
    else if(kind==='gas'){
      if(row?.form==='gas_building'){
        group.gas_buildings++;
        const relation=gasRelation(row);
        if(relation)group.gas_buildings_by_relation[relation]=(group.gas_buildings_by_relation[relation]??0)+1;
        const name=gasBuildingName(row);
        if(name)group.gas_building_names.add(name);
      }else group.natural_geysers++;
    }
    const remaining=row?.remaining;
    const known=remaining?.status==='last_observed'&&isSafeInteger(remaining.value);
    if(known){
      if(kind==='mineral'){group.known_mineral_patches++;group.total_minerals_known+=remaining.value;}
    }else group.unknown_amount_count++;
    if(position){group.sumX+=position.x;group.sumY+=position.y;group.positioned++;}
  }
  return [...groups.values()].sort((a,b)=>compareSectors(a.sector,b.sector)).map(group=>{
    const gasBuildingNames=[...group.gas_building_names].sort();
    const gasRelations=sparseRelationCounts(group.gas_buildings_by_relation);
    return {
      sector:group.sector,
      center_px:group.positioned?{x:Math.round(group.sumX/group.positioned),y:Math.round(group.sumY/group.positioned)}:null,
      total:group.total,
      mineral_patches:group.mineral_patches,
      natural_geysers:group.natural_geysers,
      gas_buildings:group.gas_buildings,
      ...(Object.keys(gasRelations).length?{gas_buildings_by_relation:gasRelations}:{}),
      ...(gasBuildingNames.length?{gas_building_names:gasBuildingNames}:{}),
      total_minerals_known:group.known_mineral_patches?group.total_minerals_known:null,
      unknown_amount_count:group.unknown_amount_count,
    };
  });
}

export class TacticsMacroDigest {
  constructor({digestIntervalMs=15000,minEventDigestGapMs=3000,now=()=>Date.now()}={}){
    if(!Number.isSafeInteger(digestIntervalMs)||digestIntervalMs<1)throw new Error('invalid tactics digest interval');
    if(!Number.isSafeInteger(minEventDigestGapMs)||minEventDigestGapMs<0)throw new Error('invalid tactics event digest gap');
    if(typeof now!=='function')throw new Error('invalid tactics digest clock');
    this.digestIntervalMs=digestIntervalMs;
    this.minEventDigestGapMs=minEventDigestGapMs;
    this.now=now;
    this.reset(null);
  }

  reset(runRef=null){
    this.runRef=runRef??null;
    // The canonical observation state is PlayerInformationState: the same
    // RFC6901 patch semantics used by the lawful model input path.
    this.information=new PlayerInformationState();
    this.visibleEffects=new TacticsVisibleEffects(applyInformationPatch);
    this.worldBounds=null;
    this.playerColors=null;
    this.buildings=new TacticsBuildings(sectorFor);
    this.liveMapSources=new Set();
    this.discreteRecords=new Map();
    this.majorEvents=new Set();
    this.deliveryRevision=0;
    this.hiddenThreatSequence=0;
    this.knowledgeMuted=false;
    this.contactsMuted=false;
    this.majorEventRevision=0;
    this.emittedForRun=false;
    this.lastDigestKey=null;
    this.lastSections=null;
    this.lastEmittedAt=null;
    this.lastPeriodicAt=null;
    this.pendingThreatCounts=new Map();
    this.pendingFighters=new Map();
    this.pendingThreatSequences=new Map();
    this.pendingThreatTotal=0;
    this.lastThreatKind=null;
    this.visibleLosses=null;
    this.lastLossSequence=0;
    this.pendingKnowledgeUpdates=new Map();
    this.nonEnemyContacts=new Map();
    this.learnedCapabilities=[];
  }

  allows(category){return this.delivery?.allows(category)!==false;}

  deliveryChanged(previous){
    this.deliveryRevision++;
    // Closing a feed cannot turn an otherwise unchanged digest into a delta.
    if(this.lastDigestKey!==null){
      this._remember(projectedWorld(JSON.parse(this.lastDigestKey),this.delivery));
    }
    for(const category of this.majorEvents)if(!this.allows(category))this.majorEvents.delete(category);
    if(!this.allows('contacts'))this.contactsMuted=true;
    if(!this.allows('threats')){
      for(const seq of this.pendingThreatSequences.keys())this.hiddenThreatSequence=Math.max(this.hiddenThreatSequence,seq);
      this.pendingThreatCounts.clear();
      this.pendingThreatSequences.clear();
      this.pendingThreatTotal=0;
      this.lastThreatKind=null;
    }else if(!this.allows('contacts')){
      this.pendingThreatTotal-=this.pendingThreatCounts.get(contactEnd)??0;
      this.pendingThreatCounts.delete(contactEnd);
      if(this.lastThreatKind===contactEnd)this.lastThreatKind=null;
      for(const [seq,kind] of this.pendingThreatSequences)if(kind===contactEnd){
        this.hiddenThreatSequence=Math.max(this.hiddenThreatSequence,seq);
        this.pendingThreatSequences.delete(seq);
      }
    }
    if(!this.allows('knowledge')){
      this.knowledgeMuted=true;
      this.pendingKnowledgeUpdates.clear();
    }
    if(!this.allows('view')){
      this.pendingFighters.clear();
      this.visibleEffects.pending.clear();
    }
    if(previous?.allows('buildings')===false&&this.allows('buildings')&&
      (this.buildings.rows.size||this.buildings.received.size))this.buildings.buildingSnapshot=true;
    if(previous?.allows('resources')===false&&this.allows('resources')&&
      (this.buildings.sites.rows.size||this.buildings.sites.received.size))this.buildings.sites.needsSnapshot=true;
  }

  _remember(world){
    this.lastDigestKey=JSON.stringify(world);
    this.lastSections=new Set(Object.keys(world));
  }

  acceptRecovery(snapshot,{refresh=false}={}){
    const received=projectDigest(snapshot,this.delivery);
    if(received)this.buildings.accept(received);
    if(!this.hasWorldBaseline)return;
    if(!received&&(!this.delivery||this.delivery.allEnabled)){
      this.buildings.needsSnapshot=true;
      return;
    }
    // A subscription refresh has already delivered this state. Comparing to
    // the pre-mute key would send it again on the next unrelated sample.
    if(refresh&&received){
      const {action_seq,building_memory,resource_memory,threat_summary,...world}=received;
      this._remember(world);
      this.emittedForRun=true;
    }
    if(!received?.building_memory&&this.allows('buildings')&&
      (this.buildings.rows.size||this.buildings.received.size))this.buildings.buildingSnapshot=true;
    if(!received?.resource_memory&&this.allows('resources')&&
      (this.buildings.sites.rows.size||this.buildings.sites.received.size))this.buildings.sites.needsSnapshot=true;
  }

  _trackVisibleLoss(event){
    // The per-run journal is delivered in sequence order. Count each event
    // once even if the Operator receipt is retried after a digest committed.
    const {sequence,relation,category}=event;
    if(!Number.isSafeInteger(sequence)||sequence<=this.lastLossSequence||
       (relation!=='own'&&relation!=='enemy')||(category!=='unit'&&category!=='building'))return false;
    this.lastLossSequence=sequence;
    this.visibleLosses??={own:{units:0,buildings:0},enemy:{units:0,buildings:0}};
    this.visibleLosses[relation][category==='building'?'buildings':'units']++;
    return true;
  }

  _trackThreatKind(kind,sequence){
    if(typeof kind!=='string'||!THREAT_EVENT_KINDS.has(kind))return false;
    if(this.pendingThreatSequences.has(sequence))return true;
    this.lastThreatKind=kind;
    if(this.pendingThreatTotal>=MAX_PENDING_THREAT_EVENTS)return true;
    if(isSafeInteger(sequence))this.pendingThreatSequences.set(sequence,kind);
    this.pendingThreatCounts.set(kind,(this.pendingThreatCounts.get(kind)??0)+1);
    this.pendingThreatTotal++;
    return true;
  }

  _trackNonEnemyContact(event){
    if(event?.relation==='enemy')return false;
    const contact=event?.contact??event?.contact_token??event?.token;
    const key=contactKey(contact);
    if(key===null)return false;
    const isNew=!this.nonEnemyContacts.has(key);
    this.nonEnemyContacts.set(key,{
      contact,
      relation:typeof event?.relation==='string'?event.relation:null,
      minimap_pixel:minimapPixel(event?.minimap_pixel),
      observed_tick_ms:isSafeInteger(event?.observed_tick_ms)?event.observed_tick_ms:null,
    });
    return isNew;
  }

  _clearNonEnemyContact(event){
    const contact=event?.contact??event?.contact_token??event?.token;
    const key=contactKey(contact);
    return key===null?false:this.nonEnemyContacts.delete(key);
  }

  _applyRecord(message,record){
    if(!OBSERVED_SOURCES.has(record.source))return;
    const update=record.update??'replace';
    if(update==='patch'&&!['observe_view','own_units','resource_sites'].includes(record.source)){
      // PlayerInformationState only retains the three managed dynamic views.
      // A resources patch (not produced by the current worker) is still applied
      // lawfully to the cached snapshot instead of silently ignored.
      const current=this.information.states.get(record.source);
      if(current&&isObject(record.result)){
        try{this.information.states.set(record.source,applyInformationPatch(current,record.result));}catch{}
      }
      return;
    }
    try{
      const envelope={...message,records:[{...record,update}]};
      if(envelope.current_run_ref===undefined&&envelope.run_ref===undefined&&typeof this.runRef==='string')
        envelope.run_ref=this.runRef;
      const prepared=this.information.prepare(JSON.stringify([envelope]));
      prepared.commit();
      return true;
    }catch{
      // A patch without a lawful baseline cannot be reconstructed. Dropping it
      // is safer than guessing at the missing world state.
    }
  }

  _captureDiscrete(record){
    if(!TACTICS_RECOVERY_SOURCES.includes(record.source)||!isObject(record.result))return;
    const previous=this.discreteRecords.get(record.source);
    let result=clone(record.result);
    if(record.update==='patch'&&previous&&isObject(previous.result)){
      try{result=applyInformationPatch(previous.result,record.result);}catch{return;}
    }
    this.discreteRecords.set(record.source,{
      source:record.source,
      update:'replace',
      result,
      ...(record.observed_at_utc?{observed_at_utc:record.observed_at_utc}:{}),
    });
  }

  _bufferKnowledge(record){
    const entries=record.result?.entries;
    if(!Array.isArray(entries))return;
    for(const entry of entries){
      if(!isObject(entry))continue;
      const key=`${entry.token}\0${entry.revision ?? ''}`;
      if(this.pendingKnowledgeUpdates.has(key))continue;
      if(this.pendingKnowledgeUpdates.size>=MAX_PENDING_KNOWLEDGE_UPDATES)break;
      this.pendingKnowledgeUpdates.set(key,clone(entry));
    }
  }

  consume(messages,{runRef=null}={}){
    if(typeof messages==='string'){
      try{
        const parsed=JSON.parse(messages);
        messages=Array.isArray(parsed)?parsed:parsed==null?[]:[parsed];
      }catch{return {majorEvent:false};}
    }
    const list=normalizeAttackLocationMessages(Array.isArray(messages)?messages:messages==null?[]:[messages]);
    const explicitRun=runRef??null;
    if(explicitRun!==null&&explicitRun!==this.runRef)this.reset(explicitRun);
    let majorEvent=false;
    const mark=category=>{
      if(!this.allows(category))return;
      this.majorEvents.add(category);
      majorEvent=true;
    };
    for(const message of list){
      if(!isObject(message))continue;
      const messageRun=message.current_run_ref??message.run_ref;
      if(typeof messageRun==='string'&&messageRun){
        if(this.runRef===null)this.runRef=messageRun;
        else if(messageRun!==this.runRef){
          if(explicitRun!==null)continue; // a stale historical batch after the host run changed
          this.reset(messageRun);
        }
      }
      if(!Array.isArray(message.records))continue;
      const live=message.historical!==true&&(!message.run_ref||message.run_ref===this.runRef);
      for(const record of message.records){
        if(!isObject(record)||typeof record.source!=='string')continue;
        const fresh=live&&!message.replayed&&record.restored_from_cache!==true&&message.type!=='context_recovery';
        const mapSource=record.source==='own_units'||record.source==='resource_sites';
        // A same-run outbox replay may bootstrap a cold patch baseline. Once
        // live, replacing it with a cached roster would let an unrelated
        // patch revive old counts or erase already observed sites.
        if(mapSource&&!fresh&&(this.liveMapSources.has(record.source)||
          message.run_ref&&message.run_ref!==this.runRef))continue;
        const beforeView=this.information.view;
        const applied=this._applyRecord(message,record);
        if(mapSource&&!applied)continue;
        if(mapSource&&fresh)this.liveMapSources.add(record.source);
        const priorFighters=this.visibleEffects.fighters;
        if(this.visibleEffects.observe(message,record,beforeView,this.information.view)){
          if(this.allows('view'))mark('view');
          else this.visibleEffects.pending.clear();
        }
        const fighters=this.visibleEffects.fighters;
        if(fighters&&fighters!==priorFighters&&this.allows('view')){
          for(const relation of Object.keys(fighters.groups))this.pendingFighters.set(relation,fighters);
        }
        if(record.source==='minimap_geometry'&&
            message.historical!==true&&message.replayed!==true&&
            (message.run_ref===undefined||message.run_ref===this.runRef)){
          const bounds=record.result?.status==='available'?mapBounds(record.result.world_pixels):null;
          // Verified extents are fixed within one run, including blind UI gaps.
          if(bounds)this.worldBounds=bounds;
          if(record.restored_from_cache!==true&&message.type!=='context_recovery'){
            const legend=record.result?.status==='available'?playerColorLegend(record.result.player_colors):null;
            if(JSON.stringify(this.playerColors)!==JSON.stringify(legend)){
              this.playerColors=legend;
              if(legend)mark('map');
            }
          }
        }
        // The worker publishes the complete cross-mission capability union with
        // replace semantics. Keep it host-side and expose only the synthesized
        // summary through the digest.
        if(record.source==='learned_capabilities'&&(record.update??'replace')==='replace'&&
          record.result?.status==='observed'&&Array.isArray(record.result.units))
          this.learnedCapabilities=clone(record.result.units);
        this._captureDiscrete(record);
        if(live&&record.restored_from_cache!==true&&message.type!=='context_recovery'){
          if(record.source==='minimap_geometry'||record.source==='observe_view'){
            this.buildings.geometry(this.worldBounds??mapBounds(this.information.view?.terrain?.world_pixels)??
              this.buildings.bounds,this.playerColors?.own_player_slot);
          }
          if(record.source==='remembered_buildings')this.buildings.history(record,message.replayed===true);
          if(fresh&&(mapSource||record.source==='observe_view')){
            const unavailable=(record.update??'replace')==='replace'&&record.result?.status!=='observed';
            const state=unavailable?null:this.information.states.get(record.source);
            if(record.source==='resource_sites')this.buildings.observeSites(state);
            else this.buildings.observe(record.source,state);
          }
        }
        if(record.source==='knowledge_updates'){
          if(!this.allows('knowledge'))this.knowledgeMuted=true;
          else if(!this.knowledgeMuted||fresh)this._bufferKnowledge(record);
        }
        if(record.source==='events'){
          const events=Array.isArray(record.result?.events)?record.result.events:
            isObject(record.result)&&typeof record.result.kind==='string'?[record.result]:[];
          for(const event of events){
            // The located pulse is delivered immediately, including when there
            // is no world baseline. Never count or wake again for that pulse.
            if(isAttackLocationAlert(event))continue;
            const kind=event?.kind;
            if(kind==='visible_death'){
              if(message.historical!==true&&message.replayed!==true&&message.type!=='context_recovery'&&
                 record.restored_from_cache!==true&&(!message.run_ref||message.run_ref===this.runRef)&&
                 this._trackVisibleLoss(event))mark('losses');
              continue;
            }
            if(kind==='offscreen_non_enemy_contact'){
              // A newly spotted allied/rescuable or neutral contact is a major
              // event, but never a threat and never a pending-threat count.
              if(this.contactsMuted&&!fresh)continue;
              if(this._trackNonEnemyContact(event))mark('contacts');
            }else if(kind===contactEnd){
              if(this.contactsMuted&&!fresh)continue;
              this._clearNonEnemyContact(event);
            }
            if(!THREAT_EVENT_KINDS.has(kind))continue;
            if(!this.allows('threats')||(kind===contactEnd&&!this.allows('contacts'))){
              if(isSafeInteger(event.sequence))this.hiddenThreatSequence=Math.max(this.hiddenThreatSequence,event.sequence);
              continue;
            }
            if(this.hiddenThreatSequence&&(!fresh||event.sequence<=this.hiddenThreatSequence))continue;
            if(MAJOR_EVENT_KINDS.has(kind))mark('threats');
            this._trackThreatKind(kind,event.sequence);
          }
        }
      }
    }
    if(majorEvent)this.majorEventRevision++;
    return {majorEvent};
  }

  get hasWorldBaseline(){
    return this.buildings.rows.size>0||this.buildings.sites.rows.size>0||this.buildings.pending||
      [...OBSERVED_SOURCES].some(source=>this.information.states.get(source)?.status==='observed');
  }

  get hasDigestFeed(){
    return !this.delivery||this.delivery.allEnabled||digestCategories.some(category=>this.allows(category));
  }

  // The full table is only materialized for recovery and explicit snapshots.
  get payload(){
    if(!this.hasDigestFeed)return null;
    const world=projectedWorld(this._world(),this.delivery,this.lastSections);
    const tables=this.buildings.memory(this.delivery);
    if(!tables.building_memory?.length&&!tables.resource_memory?.length&&
      !this.buildings.pendingFor(this.delivery)&&!Object.keys(world).some(k=>k!=='run_ref'&&k!=='action_seq'))return null;
    return {...world,...tables};
  }

  _world(){
    const view=this.information.states.get('observe_view');
    const bounds=this.worldBounds??mapBounds(view?.terrain?.world_pixels);
    const viewObserved=view?.status==='observed';
    const map=bounds?{width_px:bounds.width_px,height_px:bounds.height_px,grid:'3x3'}:
      {width_px:null,height_px:null,grid:'unknown_bounds'};

    const resourceState=this.information.states.get('resources');
    const resources=resourceState?.status==='observed'?{
      minerals:isSafeInteger(resourceState.minerals)?resourceState.minerals:null,
      gas:isSafeInteger(resourceState.gas)?resourceState.gas:null,
      supply:Array.isArray(resourceState.supply)?clone(resourceState.supply):null,
    }:null;

    const ownState=this.information.states.get('own_units');
    const ownObserved=ownState?.status==='observed';
    const hasOwnRows=ownObserved&&(Array.isArray(ownState.units)||isObject(ownState.units));
    const ownRows=hasOwnRows?valuesOf(ownState.units):[];
    const byName={};
    if(hasOwnRows){
      for(const row of ownRows){const name=unitName(row);byName[name]=(byName[name]??0)+1;}
    }else if(ownObserved&&isObject(ownState.counts_by_name)){
      for(const [name,count] of Object.entries(ownState.counts_by_name))
        if(isSafeInteger(count)&&count>=0)byName[name]=count;
    }
    const activeWork=[],seenWork=new Set();
    if(ownObserved)for(const row of ownRows){
      const work=row?.work;
      if(!isObject(work))continue;
      for(const kind of ['research','upgrade']){
        const name=work[kind];
        if(typeof name!=='string'||!name)continue;
        const key=kind+':'+name;
        if(seenWork.has(key))continue;
        seenWork.add(key);activeWork.push({kind,name});
      }
    }
    // Strictly sparse: a calm roster with no long-stationary unit omits this
    // field entirely, so existing digest payloads/schemas remain unchanged.
    const stationary60s={};
    if(ownObserved)for(const row of ownRows){
      if(!(isSafeInteger(row?.stationary_s)&&row.stationary_s>=60))continue;
      const name=unitName(row);
      stationary60s[name]=(stationary60s[name]??0)+1;
    }
    const stationaryNames=Object.keys(stationary60s).sort();
    // Sparse like stationary_60s: only owned rows that still need the 2s
    // single-selection panel observation surface, so Tactics can ask Operator
    // to inspect those exact buildings/units first. A fully learned roster
    // omits the field completely and keeps existing payloads byte-identical.
    const unlearnedNames=new Set();
    if(ownObserved)for(const row of ownRows){
      if(row?.unlearned!==true)continue;
      unlearnedNames.add(unitName(row));
    }
    const sortedUnlearnedNames=[...unlearnedNames].sort();
    const ownSummary={
      total_units:ownObserved?(hasOwnRows?ownRows.length:isSafeInteger(ownState.count)?ownState.count:null):null,
      by_name:byName,
      active_work:activeWork,
      ...(stationaryNames.length?{stationary_60s:Object.fromEntries(
        stationaryNames.map(name=>[name,stationary60s[name]]))}:{}),
      ...(sortedUnlearnedNames.length?{unlearned_names:sortedUnlearnedNames}:{}),
    };
    // Older rosters supplied untimed pairs plus a global unassigned count.
    // Observed counts in newer rosters travel with stable building IDs instead.
    const counts=value=>isSafeInteger(value?.mineral)&&value.mineral>=0&&
      isSafeInteger(value?.gas)&&value.gas>=0?{mineral:value.mineral,gas:value.gas}:null;
    const unassigned=counts(ownState?.unassigned_gatherers);
    if(hasOwnRows&&ownState.temporal!=='last_observed_not_current'&&unassigned){
      ownSummary.gatherers_by_base=ownRows.filter(r=>counts(r?.gatherers)).map(row=>({
        name:unitName(row),sector:sectorFor(unitPosition(row),bounds),...counts(row.gatherers),
      })).sort((a,b)=>compareSectors(a.sector,b.sector)||a.name.localeCompare(b.name));
      ownSummary.unassigned_gatherers=unassigned;
    }
    const ownGroups=ownObserved?grouped(ownRows,bounds):[];

    let enemyObserved;
    if(viewObserved){
      const enemies=valuesOf(view.units).filter(row=>row?.relation==='enemy');
      const playerGroups=groupedByPlayerSlot(enemies,bounds);
      enemyObserved={
        currently_observed:true,
        observed_tick_ms:isSafeInteger(view.observed_tick_ms)?view.observed_tick_ms:null,
        total:enemies.length,
        groups:grouped(enemies,bounds),
        ...(playerGroups.length?{groups_by_player_slot:playerGroups}:{}),
      };
    }else{
      enemyObserved={currently_observed:false,observed_tick_ms:null,total:null,groups:[]};
    }

    const siteState=this.information.states.get('resource_sites');
    let resourceClusters;
    if(siteState?.status==='observed'){
      const sites=valuesOf(siteState.sites).filter(row=>row?.presence!=='visibly_absent');
      const groups=groupedResources(sites,bounds);
      const knownMinerals=sites.filter(row=>row?.resource_kind==='mineral'&&
        row?.remaining?.status==='last_observed'&&isSafeInteger(row.remaining.value));
      const gasSites=sites.filter(row=>row?.resource_kind==='gas');
      // A legacy gas row without an explicit form is a natural geyser; only an
      // explicit gas_building form is counted as a constructed Refinery-type.
      const gasBuildings=gasSites.filter(row=>row?.form==='gas_building');
      const naturalGeysers=gasSites.filter(row=>row?.form!=='gas_building');
      const gasBuildingRelations={},gasBuildingNames=new Set();
      for(const row of gasBuildings){
        const relation=gasRelation(row);
        if(relation)gasBuildingRelations[relation]=(gasBuildingRelations[relation]??0)+1;
        const name=gasBuildingName(row);
        if(name)gasBuildingNames.add(name);
      }
      const sortedGasBuildingNames=[...gasBuildingNames].sort();
      const sortedGasRelations=sparseRelationCounts(gasBuildingRelations);
      resourceClusters={
        mineral_patches:sites.filter(row=>row?.resource_kind==='mineral').length,
        natural_geysers:naturalGeysers.length,
        gas_buildings:gasBuildings.length,
        ...(Object.keys(sortedGasRelations).length?{gas_buildings_by_relation:sortedGasRelations}:{}),
        ...(sortedGasBuildingNames.length?{gas_building_names:sortedGasBuildingNames}:{}),
        total_minerals_known:knownMinerals.length?knownMinerals.reduce((total,row)=>total+row.remaining.value,0):null,
        unknown_amount_count:sites.filter(row=>!(
          row?.remaining?.status==='last_observed'&&isSafeInteger(row.remaining.value))).length,
        groups,
      };
    }else{
      resourceClusters={mineral_patches:null,natural_geysers:null,gas_buildings:null,
        total_minerals_known:null,unknown_amount_count:null,groups:[]};
    }

    // action_seq is live host delivery metadata, not world state. The getter
    // keeps it unknown until a digest/recovery delivery supplies the host value.
    const result={run_ref:this.runRef,action_seq:null,map,resources,own_summary:ownSummary,own_groups:ownGroups,
      enemy_observed:enemyObserved,resource_clusters:resourceClusters};
    if(this.playerColors)result.player_colors=clone(this.playerColors);
    if(this.visibleLosses)result.visible_losses_this_run=clone(this.visibleLosses);
    this.visibleEffects.project(result);
    // A flight can start and end between two digests. Only retain a time
    // for each such sighting, never a cached position, target or heading.
    for(const [relation,sample] of this.pendingFighters){
      if(!result.viewport_interceptors?.groups[relation])
        (result.recent_interceptors??={})[relation]=sample.observed_tick_ms;
    }
    // Strictly sparse, like the other learned/derived sections: a run without
    // learned capabilities must remain byte-identical to the old payload.
    if(this.learnedCapabilities.length)result.unit_capabilities=clone(this.learnedCapabilities);
    if(this.nonEnemyContacts.size)result.non_enemy_contacts=[...this.nonEnemyContacts.entries()]
      .sort(([left],[right])=>left.localeCompare(right)).map(([,row])=>clone(row));
    if(this.pendingThreatTotal>0)result.threat_summary={
      total:this.pendingThreatTotal,
      counts:Object.fromEntries([...this.pendingThreatCounts.entries()].sort(([left],[right])=>left.localeCompare(right))),
      last_kind:this.lastThreatKind,
    };
    return result;
  }

  takeDigest({now=this.now(),force=false,includeUnchanged=false,preview=false,stage=false,actionSeq=undefined}={}){
    if(!this.hasWorldBaseline||!this.hasDigestFeed)return null;
    const result=projectedWorld(this._world(),this.delivery,this.lastSections);
    // The cadence key deliberately excludes action_seq: a host action counter
    // advancing without any world-state change must not emit a duplicate digest.
    // Pending threat counts are part of the key so a threat-only delta is not
    // dropped when the surrounding unit/terrain snapshot stayed unchanged.
    const {action_seq:_previousActionSeq,...worldState}=result;
    const key=JSON.stringify(worldState);
    const tablesPending=this.buildings.pendingFor(this.delivery);
    const changed=tablesPending||key!==this.lastDigestKey;
    const pendingThreat=this.pendingThreatTotal>0;
    const knowledgePending=this.pendingKnowledgeUpdates.size>0;
    const hasContent=tablesPending||Object.keys(worldState).some(key=>key!=='run_ref');
    if(!hasContent&&!knowledgePending)return null;
    const emit=reason=>{
      const stagedBuildings=this.buildings.stage(this.delivery);
      const emitted=hasContent?{...worldState,...stagedBuildings,action_seq:hostActionSeq(actionSeq)}:null;
      const knowledgeKeys=[...this.pendingKnowledgeUpdates.keys()];
      const knowledgeUpdates=knowledgeKeys.map(key=>this.pendingKnowledgeUpdates.get(key));
      if(preview)return {result:emitted,reason,knowledgeUpdates};
      // The emitted digest carries the summary, but the next calm digest must
      // not be treated as a change merely because the pending counts cleared.
      const {threat_summary:_emittedThreatSummary,recent_interceptors:_recentFighters,
        recent_spell_sightings:_recentSpells,...calmWorldState}=worldState;
      const acceptSpells=this.visibleEffects.stage();
      const sightings=[...this.pendingFighters];
      const majorEventRevision=this.majorEventRevision;
      const deliveryRevision=this.deliveryRevision;
      const policyRevision=this.delivery?.revision;
      const threatCounts=[...this.pendingThreatCounts];
      const threatSequences=[...this.pendingThreatSequences];
      const generation=this.information;
      let committed=false;
      const commit=()=>{
        if(committed||generation!==this.information)return;
        committed=true;
        // A delayed receipt may still acknowledge continuously enabled
        // channels, but must never consume events from a reopened channel.
        const changed=deliveryRevision!==this.deliveryRevision;
        const kept=changed?this.delivery?.since?.(policyRevision):null;
        if(changed&&!kept)return;
        const acknowledge=category=>!kept||kept.allows(category);
        if(kept&&!projectDigest(emitted,kept)&&!(knowledgeKeys.length&&acknowledge('knowledge')))return;
        this.buildings.accept(kept?projectDigest(stagedBuildings,kept)??{}:stagedBuildings);
        if(acknowledge('view'))acceptSpells();
        if(acknowledge('knowledge'))for(const [index,key] of knowledgeKeys.entries()){
          if(this.pendingKnowledgeUpdates.get(key)===knowledgeUpdates[index])this.pendingKnowledgeUpdates.delete(key);
        }
        // Observations may arrive while the input's audit entry is written.
        // Only consume the events captured in this snapshot.
        if(acknowledge('view'))for(const [relation,sample] of sightings){
          if(this.pendingFighters.get(relation)===sample)this.pendingFighters.delete(relation);
        }
        const acceptedThreat=kind=>acknowledge('threats')&&(kind!==contactEnd||acknowledge('contacts'));
        for(const [kind,count] of threatCounts){
          if(!acceptedThreat(kind))continue;
          const remaining=(this.pendingThreatCounts.get(kind)??0)-count;
          if(remaining>0)this.pendingThreatCounts.set(kind,remaining);
          else this.pendingThreatCounts.delete(kind);
          this.pendingThreatTotal-=count;
        }
        for(const [sequence,kind] of threatSequences)if(acceptedThreat(kind))this.pendingThreatSequences.delete(sequence);
        if(!this.pendingThreatTotal)this.lastThreatKind=null;
        if(this.majorEventRevision===majorEventRevision)this.majorEvents.clear();
        this.emittedForRun=true;
        this._remember(kept?projectedWorld(calmWorldState,kept):calmWorldState);
        this.lastEmittedAt=now;
        if(reason!=='event')this.lastPeriodicAt=now;
      };
      if(stage)return {result:emitted,reason,knowledgeUpdates,commit};
      commit();
      return {result:emitted,reason,knowledgeUpdates};
    };
    if(!force&&!this.emittedForRun)return emit('initial');
    const elapsed=this.lastEmittedAt===null?Infinity:now-this.lastEmittedAt;
    const periodicDue=this.lastPeriodicAt===null||now-this.lastPeriodicAt>=this.digestIntervalMs;
    if(!changed){
      if(force&&includeUnchanged)return emit('periodic');
      // A knowledge_updates-only window never forces an early digest. The
      // entries ride the next normal periodic/event digest instead, unless the
      // caller explicitly forces an emit.
      if(knowledgePending&&(force||periodicDue))return emit('periodic');
      this.majorEvents.clear();return null;
    }
    // A burst of threats must not keep pushing the normal clock back.
    if(force||periodicDue)return emit('periodic');
    if((this.majorEvents.size||pendingThreat)&&elapsed>=this.minEventDigestGapMs)return emit('event');
    return null;
  }

  recoveryRecords({actionSeq=undefined,currentOnly=false}={}){
    const records=[];
    for(const source of TACTICS_RECOVERY_SOURCES){
      const record=this.discreteRecords.get(source);
      if(record&&this.allows(source==='objectives'?'mission':'status'))records.push(clone(record));
    }
    if(this.hasWorldBaseline){
      const result=this.payload;
      if(!result)return records;
      result.action_seq=hostActionSeq(actionSeq);
      if(currentOnly)delete result.threat_summary;
      delete result.visible_unit_effects;
      delete result.visible_recall;
      delete result.recent_spell_sightings;
      delete result.viewport_interceptors;
      delete result.recent_interceptors;
      if(!Object.keys(result).some(key=>key!=='run_ref'&&key!=='action_seq'))return records;
      records.push({source:'tactics_macro_digest',update:'replace',result});
    }
    return records;
  }
}

export default TacticsMacroDigest;

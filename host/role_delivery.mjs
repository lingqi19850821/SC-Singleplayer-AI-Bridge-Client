import {projectDigest} from './tactics_macro_digest.mjs';

// These are subscriptions to already-authorized channels. They never grant
// access to a source, change what the game samples or move the camera.
const sources={
  view:['observe_view','view_minimap_markers','screen_terrain','screen_terrain_creep','units','view_refresh'],
  own:['own_units','own_upgrades'],
  resources:['resources','resource_sites'],
  selection:['current_selection','selected_panel','command_card','build_sites','placement_preview','placement_grid'],
  buildings:['remembered_buildings','building_memory_status'],
  map:['minimap_geometry','player_colors','terrain','terrain_view','terrain_updates','list_views','saved_views'],
  threats:[],contacts:[],losses:[],production:[],
  mission:['objectives','host_opening_dialogue_visual'],
  knowledge:['knowledge','knowledge_updates','learned_capabilities','learned_observation','learning_status','tips','experience'],
  status:['state','session','lifecycle_status','menu_status','list_saves','ui_counters'],
  other:[],
};
const kinds={
  threats:['own_under_attack','enemy_in_view','offscreen_enemy_contact','nuclear_launch_warning','nuclear_launch_detected',
    'nuclear_marker_seen','nuclear_marker_no_longer_current','minimap_ping','notification'],
  resources:['vespene_geyser_depleted'],
  contacts:['offscreen_non_enemy_contact','contact_no_longer_current'],
  losses:['visible_death','own_unit_lost','own_building_lost'],
  production:['research_completed','upgrade_completed','production_completed','building_completed',
    'construction_completed','unit_trained'],
  mission:['text','objectives'],status:['ui_error'],
};
const categories=Object.freeze(Object.keys(sources));
const lookup=groups=>new Map(Object.entries(groups).flatMap(([group,list])=>list.map(name=>[name,group])));
const sourceGroups=lookup(sources),eventGroups=lookup(kinds);
const eventChannels=[...Object.keys(kinds),'other'];
const list={type:'array',items:{type:'string',enum:categories}};
export const DELIVERY_TOOL={type:'function',name:'scapi_delivery',
  description:'Control your automatic game reports. {} reads your settings. Set all first, then enable or disable categories. view includes visible enemy workers. Reopening restores available current state, never a backlog. Role messages still interrupt waits. See manual topic delivery.',
  inputSchema:{type:'object',properties:{all:{type:'boolean'},enable:list,disable:list},additionalProperties:false}};

export class RoleDelivery {
  constructor(){
    this.revision=0;
    this.enabled=new Set(categories);
    this.opened=new Map();
  }
  get allEnabled(){return this.enabled.size===categories.length;}
  allows(category){return this.enabled.has(category);}
  allowsEvent(kind){return this.allows(eventGroups.get(kind)??'other');}
  allowsSource(source){
    if(typeof source==='string'&&source.startsWith('view:'))return this.allows('map');
    // The counter covers ALL events. It cannot stand in for a muted event.
    if(source==='events_head')return eventChannels.every(group=>this.allows(group));
    return this.allows(sourceGroups.get(source)??'other');
  }
  allowsFeedback(category,row){
    if(!this.allows(category))return false;
    if(row?.fresh!==false||!this.opened.has(category))return true;
    // Both timestamps come from the Host computer. A cached sample with
    // no usable time cannot establish that it postdates the switch.
    return Date.parse(row.observed_at_utc)>this.opened.get(category).at;
  }
  // Each queued input may only use channels continuously open since enqueue.
  // One epoch per category suffices even after an arbitrary number of switches.
  since(revision){
    if(revision===this.revision)return this;
    const policy=Object.create(this);
    policy.enabled=new Set([...this.enabled].filter(key=>(this.opened.get(key)?.revision??0)<=revision));
    return policy;
  }
  settings(){
    return {status:'ok',revision:this.revision,enabled:categories.filter(k=>this.allows(k)),
      disabled:categories.filter(k=>!this.allows(k))};
  }
  change(args){
    if(!args||typeof args!=='object'||Array.isArray(args)||
      Object.keys(args).some(k=>!['all','enable','disable'].includes(k))||
      (Object.hasOwn(args,'all')&&typeof args.all!=='boolean')||
      ['enable','disable'].some(k=>Object.hasOwn(args,k)&&(!Array.isArray(args[k])||
        args[k].some(key=>!categories.includes(key))))||
      args.enable?.some(key=>args.disable?.includes(key)))return null;
    const next=new Set(args.all===false?[]:args.all===true?categories:this.enabled);
    for(const key of args.disable??[])next.delete(key);
    for(const key of args.enable??[])next.add(key);
    const previous=Object.assign(new RoleDelivery(),this);
    const reopened=categories.filter(k=>next.has(k)&&!this.allows(k));
    const closed=categories.filter(k=>!next.has(k)&&this.allows(k));
    if(reopened.length||closed.length){
      this.revision++;
      this.enabled=next;
      this.opened=new Map(this.opened);
      const epoch={revision:this.revision,at:Date.now()};
      for(const key of reopened)this.opened.set(key,epoch);
    }
    return {previous,reopened,closed};
  }
}

const control=new Set(['role_message','player_message','player_command','player_command_update','player_notice',
  'session_readiness_request','context_recovery','role_recovery','host_experience_finalize',
  'defeat_recovery_request','defeat_recovery_bound','mission_restart_bound','restored_save_context',
  'host_route_notice']);

function projectRecord(record,policy){
  if(record.source==='tactics_macro_digest'){
    const result=projectDigest(record.result,policy);
    return result?{...record,result}:null;
  }
  if(record.source!=='events')return policy.allowsSource(record.source)?record:null;
  const result=record.result;
  if(!Array.isArray(result?.events))return policy.allowsEvent(result?.kind,result)?record:null;
  const events=result.events.filter(e=>policy.allowsEvent(e?.kind,e));
  if(!events.length)return null;
  if(policy.allowsSource('events_head'))return record;
  // Counts and the last cursor describe the unfiltered page. Keep each
  // visible event's true sequence, but do not publish aggregate hidden rows.
  const {event_count,last_sequence,lost_events,...page}=result;
  return {...record,result:{...page,events}};
}

export function projectDelivery(messages,policy){
  if(!policy||policy.allEnabled)return messages;
  const output=[];
  for(const original of messages){
    const message={...original},type=message.type;
    if(type==='tips'&&!policy.allows('knowledge'))continue;
    if((type==='context'||type==='host_role_status')&&!policy.allows('status'))continue;
    const packet=type==='information'||Array.isArray(message.records)||Array.isArray(message.observations);
    if(!packet&&!control.has(type)&&!['tips','context','host_role_status'].includes(type)&&
      !policy.allows('other'))continue;
    for(const key of ['records','observations']){
      if(Array.isArray(message[key]))
        message[key]=message[key].map(r=>projectRecord(r,policy)).filter(Boolean);
    }
    if(packet&&!control.has(type)&&!message.records?.length&&!message.observations?.length)continue;
    if(Array.isArray(message.recent_threats)){
      const events=message.recent_threats.filter(e=>policy.allowsEvent(e?.kind));
      if(events.length)message.recent_threats=events;
      else delete message.recent_threats;
    }
    if(!policy.allows('status')){
      delete message.context;
      delete message.last_action;
    }
    if(!policy.allows('mission')){
      for(const field of ['briefing','briefing_text','objectives_text','in_game_objectives'])delete message[field];
    }
    output.push(message);
  }
  return output;
}

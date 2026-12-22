// Only a current, player-visible observation can establish these effects and fighter groups.
// Damage events, selected-unit values, historical buildings and own-unit lists cannot.
const effects=['locked_down','irradiated','defensive_matrix','stasis_field','plagued'];
const relations=new Set(['own','allied','enemy','neutral']);
const isObject=value=>value!==null&&typeof value==='object';

export function isCurrentView(view){
  return view?.status==='observed'&&view.temporal!=='last_observed_not_current'&&
    view.active!==false&&view.session_changed!==true&&isObject(view.units);
}

function visibleRows(view){
  if(!isCurrentView(view))return [];
  const result=[];
  for(const [key,row] of Object.entries(view.units)){
    if(!Array.isArray(row?.visible_states))continue;
    const states=effects.filter(state=>row.visible_states.includes(state));
    if(!states.length)continue;
    const token=row.entity_token??key;
    if(typeof token!=='string'||!token.startsWith('entity:'))continue;
    result.push({entity_token:token,...(relations.has(row.relation)?{relation:row.relation}:{}),
      ...(typeof row.name==='string'?{name:row.name}:{}),
      ...(Number.isInteger(row.player_slot)&&row.player_slot>=1&&row.player_slot<=12?{player_slot:row.player_slot}:{}),
      visible_states:states});
  }
  return result.sort((a,b)=>a.entity_token.localeCompare(b.entity_token));
}

// A visible patch of Recall gives no authority to identify a caster or a destination.
function recallCount(view){
  if(!isCurrentView(view)||!Array.isArray(view.visible_effects))return 0;
  let count=0;
  for(const area of view.visible_effects){
    if(area?.kind!=='recall')continue;
    const {left,top,right,bottom}=area.visible_bounds_px??{};
    if([left,top,right,bottom].every(n=>Number.isSafeInteger(n)&&n>=0)&&left<=right&&top<=bottom)count++;
  }
  return count;
}

const headings=new Set(['N','NE','E','SE','S','SW','W','NW','mixed']);

// This grid belongs to the camera, not to the map sectors in enemy_observed.
// Older APIs supply only a total and occupied cells. Never guess their split.
function visibleFighters(view){
  if(!isCurrentView(view)||!Number.isSafeInteger(view.observed_tick_ms)||!isObject(view.interceptors))return null;
  const groups={};
  for(const relation of relations){
    const row=view.interceptors[relation];
    if(!Number.isSafeInteger(row?.count)||row.count<=0||!Array.isArray(row.cells)||
       !row.cells.length||row.cells.length>9||row.cells.length>row.count||
       !row.cells.every((n,i)=>Number.isInteger(n)&&n>=1&&n<=9&&(!i||n>row.cells[i-1])))continue;
    const group={count:row.count,cells:[...row.cells]};
    const counts=row.cell_counts;
    if(Array.isArray(counts)&&counts.length===9&&
       counts.every((n,i)=>Number.isSafeInteger(n)&&n>=0&&((n>0)===row.cells.includes(i+1)))&&
       counts.reduce((sum,n)=>sum+n,0)===row.count){
      group.cell_counts=[...counts];
      if(headings.has(row.trend))group.trend=row.trend;
    }
    groups[relation]=group;
  }
  return Object.keys(groups).length?{observed_tick_ms:view.observed_tick_ms,groups}:null;
}

export class TacticsVisibleEffects {
  constructor(applyPatch){
    this.applyPatch=applyPatch;
    this.baseline=null;
    this.fighters=null;
    this.rows=[];
    this.key=this.acceptedKey='[[],0]';
    this.tick=null;
    this.recall=0;
    this.counts=new Map();
    this.pending=new Map();
  }

  observe(message,record,beforeView,afterView){
    if(record?.source!=='observe_view'||message.historical===true||message.replayed===true||
       record.restored_from_cache===true||message.type==='context_recovery'||
       (message.current_run_ref&&message.run_ref&&message.current_run_ref!==message.run_ref))return false;
    const update=record.update??'replace';
    let view=null;
    if(update==='replace'){
      // A busy result leaves the aggregate's lawful old baseline intact, but it
      // cannot establish that the previous unit is still on this screen.
      if(record.result?.status!=='rejected'||record.result.reason!=='busy'){
        this.baseline=view=record.result;
        if(afterView!==beforeView)this.baseline=afterView;
      }
    }else if(update==='patch'&&this.baseline){
      try{
        // Reuse the already-applied host snapshot in ordinary play. A replay
        // may also maintain the host's general cache. Never inherit its effects.
        this.baseline=view=this.baseline===beforeView&&afterView!==beforeView?afterView:
          this.applyPatch(this.baseline,record.result);
      }catch{this.baseline=null;}
    }
    // Keep the existing spell wakeup decision independent of fighter motion.
    this.fighters=visibleFighters(view);
    const rows=visibleRows(view);
    const tick=view?.observed_tick_ms;
    this.tick=Number.isSafeInteger(tick)&&tick>=0?tick:null;
    this.recall=this.tick===null?0:recallCount(view);
    const key=JSON.stringify([rows,this.recall]);
    if(key===this.key)return false;
    this.key=key;this.rows=rows;
    const counts=new Map();
    for(const row of rows)for(const state of row.visible_states)
      counts.set(state,(counts.get(state)??0)+1);
    if(this.recall)counts.set('recall',this.recall);
    // Keep a single observation per kind, never off-screen identities, locations or timers.
    for(const [kind,count] of counts){
      if(this.tick!==null&&this.counts.get(kind)!==count)
        this.pending.set(kind,{observed_tick_ms:this.tick,count});
    }
    this.counts=counts;
    return true;
  }

  get changed(){
    return this.pending.size>0||this.key!==this.acceptedKey;
  }

  stage(){
    const sightings=[...this.pending],key=this.key;
    return ()=>{
      this.acceptedKey=key;
      for(const [kind,row] of sightings)if(this.pending.get(kind)===row)this.pending.delete(kind);
    };
  }

  project(result){
    if(this.recall)result.visible_recall={observed_tick_ms:this.tick,count:this.recall};
    for(const [kind,row] of this.pending)if(!this.counts.has(kind))
      (result.recent_spell_sightings??={})[kind]={...row};
    if(this.fighters)result.viewport_interceptors=structuredClone(this.fighters);
    if(this.rows.length)result.visible_unit_effects={observed_tick_ms:this.tick,units:structuredClone(this.rows)};
    return result;
  }
}

// Receives an isolated copy of a cached replacement. A compaction/reconnect
// cannot make these screen-only fields current. Leave all other history intact.
export function omitCachedCombatEffects(record){
  const stripView=view=>{
    if(!isObject(view))return;
    delete view.visible_effects;
    delete view.ground_remains;
    delete view.interceptors;
  };
  const strip=row=>{
    if(Array.isArray(row?.visible_states))row.visible_states=row.visible_states.filter(state=>!effects.includes(state));
  };
  if(record.source==='observe_view'&&record.update==='patch'&&isObject(record.result?.set)){
    const transient=/^\/(visible_effects|ground_remains|interceptors)(?:\/|$)/;
    if(Array.isArray(record.result.remove))
      record.result.remove=record.result.remove.filter(path=>!transient.test(path));
    const set=record.result.set;
    for(const [path,value] of Object.entries(set)){
      if(path==='')stripView(value);
      if(transient.test(path)){delete set[path];continue;}
      if(path===''&&isObject(value?.units)){for(const row of Object.values(value.units))strip(row);continue;}
      if(path==='/units'&&isObject(value)){for(const row of Object.values(value))strip(row);continue;}
      if(/^\/units\/[^/]+$/.test(path)){strip(value);continue;}
      if(/^\/units\/[^/]+\/visible_states$/.test(path)&&Array.isArray(value)){
        set[path]=value.filter(state=>!effects.includes(state));continue;
      }
      if(/^\/units\/[^/]+\/visible_states\/\d+$/.test(path)&&effects.includes(value))delete set[path];
    }
    return record;
  }
  if(record.source==='tactics_macro_digest'&&isObject(record.result)){
    delete record.result.visible_unit_effects;
    delete record.result.visible_recall;
    delete record.result.recent_spell_sightings;
    delete record.result.viewport_interceptors;
    delete record.result.recent_interceptors;
  }
  if(record.source==='observe_view')stripView(record.result);
  if(record.source==='observe_view'&&isObject(record.result?.units)){
    for(const row of Object.values(record.result.units))strip(row);
  }else if(record.source==='selected_panel'){
    const panel=record.result?.panel;
    strip(panel);
    if(Array.isArray(panel?.visible_states)&&!panel.visible_states.length)delete panel.visible_states;
  }
  return record;
}

// Per-run, host-owned map. Keys on the wire never grant a unit handle.
// Only the own census is exhaustive. Losing sight of a foreign building
// changes its observation status, not its identity or last position.
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const slot=value=>Number.isSafeInteger(value)&&value>=1&&value<=12?value:null;
const label=value=>typeof value==='string'&&value.length?value:null;
const point=value=>Number.isSafeInteger(value?.x)&&Number.isSafeInteger(value.y)?
  {x:value.x,y:value.y}:null;
const current=s=>s?.status==='observed'&&s.temporal!=='last_observed_not_current'&&
  s.active!==false&&s.session_changed!==true;
const natural=value=>Number.isSafeInteger(value)&&value>=0;
const exact=value=>natural(value?.mineral)&&natural(value.gas)&&natural(value.observed_tick_ms)?
  {mineral:value.mineral,gas:value.gas,observed_tick_ms:value.observed_tick_ms}:null;

// The API decides when a depot was seen and what precision the look allows.
// Never recreate assignments from worker rows, zones or the roster clock.
function observation(value){
  if(value?.status==='unknown')return {status:'unknown'};
  if(!natural(value?.observed_tick_ms))return null; // legacy counts stay in own_summary
  if(!natural(value.total_at_least))return exact(value);
  const last=exact(value.last_exact);
  return {total_at_least:value.total_at_least,observed_tick_ms:value.observed_tick_ms,
    ...(last?{last_exact:last}:{})};
}

// Retain fresh source times for recovery, but clocks alone are not a change.
const sameObservation=(a,b)=>a===b||!!a&&!!b&&a.status===b.status&&
  a.mineral===b.mineral&&a.gas===b.gas&&a.total_at_least===b.total_at_least&&
  a.last_exact?.mineral===b.last_exact?.mineral&&a.last_exact?.gas===b.last_exact?.gas;
const sameSite=(a,b)=>a===b||!!a&&!!b&&a.resource_kind===b.resource_kind&&a.form===b.form&&
  a.relation===b.relation&&a.position.x===b.position.x&&a.position.y===b.position.y;
const same=(a,b)=>a===b||!!a&&!!b&&a.relation===b.relation&&a.player_slot===b.player_slot&&
  a.name===b.name&&a.appearance_token===b.appearance_token&&a.sector===b.sector&&
  a.position?.x===b.position?.x&&a.position?.y===b.position?.y&&
  a.nydus_peer===b.nydus_peer&&sameObservation(a.gatherers,b.gatherers)&&
  a.currently_observed===b.currently_observed&&
  (a.currently_observed===true||a.last_seen_tick_ms===b.last_seen_tick_ms);

// Compare against the last accepted rows, including when an observation
// changes again or reverts while its predecessor is awaiting a receipt.
class ObservedTable {
  constructor(equal){
    this.equal=equal;
    this.rows=new Map();
    this.received=new Map();
    this.dirty=new Set();
  }

  _mark(id){
    if(this.equal(this.rows.get(id),this.received.get(id)))this.dirty.delete(id);
    else this.dirty.add(id);
  }

  snapshot(){return structuredClone([...this.rows.values()]);}

  changes(){
    const upsert=[],remove=[];
    for(const id of this.dirty){
      const row=this.rows.get(id);
      if(row)upsert.push(structuredClone(row));
      else remove.push(id);
    }
    return {upsert,remove};
  }

  acknowledge(snapshot,changes){
    if(snapshot){
      this.received=new Map(snapshot.map(row=>[row.id,row]));
      this.dirty.clear();
      for(const id of this.received.keys())this._mark(id);
      for(const id of this.rows.keys())this._mark(id);
    }else if(changes){
      for(const row of changes.upsert){this.received.set(row.id,row);this._mark(row.id);}
      for(const id of changes.remove){this.received.delete(id);this._mark(id);}
    }
  }
}

export class TacticsBuildings extends ObservedTable {
  constructor(sectorFor){
    super(same);
    this.sectorFor=sectorFor;
    this.bounds=null;
    this.ownSlot=null;
    this.nextId=1;
    this.own=new Map();
    this.other=new Map();
    this.enemy=new Map();
    this.visibleEnemies=new Set();
    this.sites=new ObservedTable(sameSite);
    this.siteIds=new Map();
    this.needsSnapshot=false;
    this.viewAvailable=false;
  }

  // A deferred recovery owes both tables. A single feed can also reopen
  // independently without replacing the other table.
  set needsSnapshot(value){this.buildingSnapshot=this.sites.needsSnapshot=value;}
  get needsSnapshot(){return this.buildingSnapshot||this.sites.needsSnapshot;}
  get pending(){return this.pendingFor();}

  pendingFor(delivery){
    return (delivery?.allows('buildings')!==false&&(this.buildingSnapshot||this.dirty.size>0))||
      (delivery?.allows('resources')!==false&&(this.sites.needsSnapshot||this.sites.dirty.size>0));
  }

  observeSites(state){
    if(!current(state)||!object(state.sites)&&!Array.isArray(state.sites))return;
    for(const [key,row] of Object.entries(state.sites)){
      if(!object(row))continue;
      const token=label(row.site_token)??(Array.isArray(state.sites)?null:label(key));
      if(!token)continue;
      let id=this.siteIds.get(token);
      if(row.presence==='visibly_absent'){
        if(id&&this.sites.rows.delete(id))this.sites._mark(id);
        continue;
      }
      if(row.presence!==undefined&&row.presence!=='observed_present')continue;
      const {resource_kind,form,relation,observed_tick_ms}=row;
      const position=point(row.position);
      if(!position||position.x<0||position.y<0||!natural(observed_tick_ms)||
          (resource_kind!=='mineral'&&resource_kind!=='gas'))continue;
      if(!id){id='R'+(this.siteIds.size+1);this.siteIds.set(token,id);}
      this.sites.rows.set(id,{id,resource_kind,position,observed_tick_ms,
        ...(['geyser','gas_building','mineral_field'].includes(form)?{form}:{}),
        ...(['own','allied','enemy','neutral'].includes(relation)?{relation}:{})});
      this.sites._mark(id);
    }
  }

  _set(table,key,fields){
    let id=table.get(key);
    if(!id){id='B'+this.nextId++;table.set(key,id);}
    const row={id,...fields};
    this.rows.set(id,row);
    this._mark(id);
  }

  geometry(bounds,owner){
    const next=slot(owner)??this.ownSlot;
    if(bounds?.width_px===this.bounds?.width_px&&bounds?.height_px===this.bounds?.height_px&&
       next===this.ownSlot)return;
    this.bounds=bounds;
    this.ownSlot=next;
    for(const [id,row] of this.rows){
      this.rows.set(id,{...row,sector:this.sectorFor(row.position,bounds),
        ...(row.relation==='own'&&next?{player_slot:next}:{})});
      this._mark(id);
    }
  }

  _forget(id){
    this.rows.delete(id);
    this._mark(id);
  }

  // The native journal was enemy-only before relation and player_slot
  // were added. A page is an upsert even when no units remain on screen.
  history({result,update},replayed){
    if(!Array.isArray(result?.buildings)||result.status&&result.status!=='observed')return;
    const keep=!replayed&&update==='replace'?new Set():null;
    for(const row of result.buildings){
      const key=label(row?.record_token);
      if(!key||row.relation&&row.relation!=='enemy')continue;
      keep?.add(key);
      const old=this.rows.get(this.enemy.get(key));
      // A reconnect can supply otherwise missing history, never live sight.
      if(replayed&&old)continue;
      const position=point(row.last_seen_position)??old?.position;
      if(!position)continue;
      const player=slot(row.player_slot)??old?.player_slot;
      const appearance=label(row.appearance_token)??old?.appearance_token;
      if(!replayed&&row.currently_observed===true)this.visibleEnemies.add(key);
      else if(row.currently_observed===false)this.visibleEnemies.delete(key);
      const observed=this.visibleEnemies.has(key)?(this.viewAvailable?true:null):
        row.currently_observed===false?false:old?.currently_observed??null;
      this._set(this.enemy,key,{relation:'enemy',...(player?{player_slot:player}:{}),
        name:Object.hasOwn(row,'name')?label(row.name):old?.name??null,
        ...(appearance?{appearance_token:appearance}:{}),position,sector:this.sectorFor(position,this.bounds),
        currently_observed:observed,last_seen_tick_ms:Number.isSafeInteger(row.last_seen_tick_ms)?
          row.last_seen_tick_ms:old?.last_seen_tick_ms??null});
    }
    if(keep)for(const [key,id] of this.enemy)if(!keep.has(key)){
      this.enemy.delete(key);this.visibleEnemies.delete(key);this._forget(id);
    }
  }

  observe(source,state){
    const own=source==='own_units', table=own?this.own:this.other;
    const available=current(state)&&(object(state.units)||Array.isArray(state.units));
    if(!own&&this.viewAvailable!==available){
      this.viewAvailable=available;
      for(const key of this.visibleEnemies){
        const id=this.enemy.get(key);
        this.rows.set(id,{...this.rows.get(id),currently_observed:available?true:null});
        this._mark(id);
      }
    }
    const seen=new Set(),nydus=new Map();
    if(available)for(const [key,row] of Object.entries(state.units)){
      // Legacy own rosters only supplied 'work' for eligible structures.
      if(!object(row)||!(row.building===true||(own&&row.building===undefined&&object(row.work))))continue;
      if(!own&&row.relation!=='allied'&&row.relation!=='neutral')continue;
      const token=label(row.entity_token)??(key.startsWith('entity:')?key:null);
      if(!token)continue;
      // Preserve the API lifetime even when the position changes. An
      // identical building on the same site can be a different incarnation.
      seen.add(token);
      const old=this.rows.get(table.get(token));
      const observed=point(row.position);
      const position=observed??old?.position??null;
      const player=own?this.ownSlot:slot(row.player_slot);
      const appearance=label(row.appearance_token);
      const gatherers=own?observation(row.gatherers):null;
      if(own&&Object.hasOwn(row,'nydus_peer')&&(!row.relation||row.relation==='own'))
        nydus.set(token,label(row.nydus_peer));
      this._set(table,token,{relation:own?'own':row.relation,...(player?{player_slot:player}:{}),
        name:label(row.name),...(appearance?{appearance_token:appearance}:{}),
        ...(gatherers?{gatherers}:{}),
        position,sector:this.sectorFor(position,this.bounds),currently_observed:!!observed,
        last_seen_tick_ms:observed&&Number.isSafeInteger(state.observed_tick_ms)?
          state.observed_tick_ms:old?.last_seen_tick_ms??null});
    }
    // Resolve after allocating every building ID, including peers later in
    // the same census. Never forward unit tokens or reuse a previous link.
    for(const [token,peer] of nydus){
      const id=table.get(token);
      this.rows.get(id).nydus_peer=peer!==token&&nydus.get(peer)===token?table.get(peer):null;
      this._mark(id);
    }
    for(const [token,id] of table)if(!seen.has(token)){
      if(own&&available){table.delete(token);this._forget(id);}
      else if(this.rows.get(id).currently_observed===true){
        this.rows.set(id,{...this.rows.get(id),currently_observed:false});
        this._mark(id);
      }
    }
  }

  // A role may accept one table while the other feed is off. Do not stage
  // hidden rows or advance their receipt. Reopening sends a single snapshot.
  stage(delivery,full=false){
    const result={};
    if(delivery?.allows('buildings')!==false){
      if(full||this.buildingSnapshot)result.building_memory=this.snapshot();
      else if(this.dirty.size)result.building_changes=this.changes();
    }
    if(delivery?.allows('resources')!==false){
      if(full||this.sites.needsSnapshot)result.resource_memory=this.sites.snapshot();
      else if(this.sites.dirty.size)result.resource_changes=this.sites.changes();
    }
    return result;
  }

  memory(delivery){return this.stage(delivery,true);}

  accept({building_memory,building_changes,resource_memory,resource_changes}){
    this.acknowledge(building_memory,building_changes);
    this.sites.acknowledge(resource_memory,resource_changes);
    if(building_memory)this.buildingSnapshot=false;
    if(resource_memory)this.sites.needsSnapshot=false;
  }
}

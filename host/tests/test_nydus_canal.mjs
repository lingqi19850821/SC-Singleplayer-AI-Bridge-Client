import test from 'node:test';
import assert from 'node:assert/strict';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';

const run='nydus-test';
const ids=Array.from({length:5},(_,i)=>'entity:'+String(i+1).repeat(16));
const pairs=[3,2,1,0,null];
const rows=()=>Object.fromEntries(ids.map((id,i)=>[id,{
  name:'Nydus Canal',position:{x:i*64,y:128},building:true,entity_token:id,
  nydus_peer:ids[pairs[i]]??null,
}]));
const replace=units=>({source:'own_units',update:'replace',result:{status:'observed',units}});
const feed=(d,...records)=>d.consume([{type:'information',run_ref:run,records}],{runRef:run});

test('own canals map both directions to building IDs and preserve link changes across receipts',()=>{
  const d=new TacticsMacroDigest();
  feed(d,replace(rows()));
  const pending=d.takeDigest({stage:true});
  const initial=pending.result.building_changes.upsert;
  const names=initial.map(r=>r.id);
  assert.deepEqual(initial.map(r=>r.nydus_peer),[names[3],names[2],names[1],names[0],null]);
  assert(!JSON.stringify(initial).includes('entity:'));
  const set=Object.fromEntries([0,3].map(i=>['/units/'+ids[i]+'/nydus_peer',null]));
  feed(d,{source:'own_units',update:'patch',result:{set,remove:[]}});
  pending.commit();
  const changes=d.takeDigest({force:true}).result.building_changes;
  assert.deepEqual(changes.upsert.map(r=>[r.id,r.nydus_peer]),[[names[0],null],[names[3],null]]);
  const recovery=d.recoveryRecords().find(r=>r.source==='tactics_macro_digest').result;
  assert.deepEqual(recovery.building_memory.map(r=>r.nydus_peer),[null,names[2],names[1],null,null]);
  const rebuilt=rows(),next='entity:6666666666666666';
  rebuilt[next]={...rebuilt[ids[3]],entity_token:next};
  delete rebuilt[ids[3]];
  rebuilt[ids[0]].nydus_peer=next;
  feed(d,replace(rebuilt));
  const delta=d.takeDigest({force:true}).result.building_changes;
  assert.deepEqual(delta.remove,[names[3]]);
  const peer=delta.upsert.find(r=>r.id===names[0]).nydus_peer;
  assert.notEqual(peer,names[3]);
  assert.equal(delta.upsert.find(r=>r.id===peer).nydus_peer,names[0]);
  feed(d,replace(rebuilt));
  assert.equal(d.takeDigest({force:true}),null);
});

test('missing, foreign, self and non-reciprocal links cannot form a pair',()=>{
  const d=new TacticsMacroDigest(),units=rows();
  delete units[ids[3]].nydus_peer;
  units[ids[0]].nydus_peer=ids[0];
  units[ids[1]].nydus_peer='entity:foreign';
  const foreign={...units[ids[0]],entity_token:'entity:foreign',relation:'allied',nydus_peer:ids[1]};
  const enemy={...foreign,relation:'enemy',record_token:'building:enemy',last_seen_position:foreign.position};
  feed(d,replace(units),
    {source:'observe_view',update:'replace',result:{status:'observed',units:[foreign]}},
    {source:'remembered_buildings',update:'replace',result:{status:'observed',buildings:[enemy]}});
  const all=d.payload.building_memory;
  assert.equal(all.length,7);
  assert(all.every(r=>r.nydus_peer==null));
  assert(all.filter(r=>r.relation!=='own').every(r=>!Object.hasOwn(r,'nydus_peer')));
  assert(!Object.hasOwn(all[3],'nydus_peer'));
});

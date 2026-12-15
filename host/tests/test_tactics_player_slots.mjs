import test from 'node:test';
import assert from 'node:assert/strict';
import {TacticsMacroDigest} from '../tactics_macro_digest.mjs';

const runRef='run-player-slots';
const observed=(units)=>({status:'observed',observed_tick_ms:12,
  terrain:{world_pixels:{width_px:900,height_px:900}},units});
const zergling=(x,playerSlot)=>({name:'Zergling',relation:'enemy',position:{x,y:420},
  ...(playerSlot===undefined?{}:{player_slot:playerSlot})});
const displayRules={
  own_units:'Own units normally appear green on the minimap, regardless of their player slot.',
  neutral_units:'Neutral units normally appear light blue, including units left neutral after a faction is defeated and abandoned Terran add-ons.',
  other_players:'In player-color mode compare marks with the current slot colors. Relation colors, resources or alerts can share a color; a mark alone does not identify its owner.',
};
const slotLegend=()=>({status:'observed',mode:'player_colors',own_player_slot:2,
  slots:Array.from({length:12},(_,index)=>({player_slot:index+1,
    map_rgb:[50+index,35,175],minimap_rgb:[50+index,35,175],minimap_color_source:'player_color'}))});
const geometry=(player_colors)=>({source:'minimap_geometry',update:'replace',result:{status:'available',
  world_pixels:{width_px:900,height_px:900},player_colors}});
function send(digest,record,flags={}){
  return digest.consume({type:'information',run_ref:runRef,...flags,records:[record]},{runRef});
}
function view(digest,result,update='replace'){
  send(digest,{source:'observe_view',update,result});
  return digest.payload.enemy_observed;
}

test('the same unit name in the same sector remains separated by true player slots',()=>{
  const digest=new TacticsMacroDigest();
  const result=view(digest,observed([
    zergling(400,8),zergling(405,3),zergling(407,3),zergling(409),
    {...zergling(410,4),relation:'allied'},
  ]));
  assert.deepEqual(result.groups,[{sector:'C',center_px:{x:405,y:420},total:4,counts:{Zergling:4}}]);
  assert.deepEqual(result.groups_by_player_slot,[
    {player_slot:3,sector:'C',center_px:{x:406,y:420},total:2,counts:{Zergling:2}},
    {player_slot:8,sector:'C',center_px:{x:400,y:420},total:1,counts:{Zergling:1}},
    {player_slot:null,sector:'C',center_px:{x:409,y:420},total:1,counts:{Zergling:1}},
  ]);
  const patched=view(digest,{set:{'/units/0/player_slot':3},remove:[]},'patch');
  assert.equal(patched.groups_by_player_slot[0].total,3);
  assert.equal(patched.groups_by_player_slot[0].player_slot,3);
});

test('legacy, invalid and blind snapshots cannot imply a current player slot',()=>{
  const digest=new TacticsMacroDigest();
  const legacy=view(digest,observed([zergling(400),zergling(405,0),zergling(407,'3')]));
  assert.equal(legacy.total,3);
  assert.equal(legacy.groups.length,1);
  assert.equal(legacy.groups_by_player_slot,undefined);
  assert.equal(view(digest,observed([zergling(400,8)])).groups_by_player_slot[0].player_slot,8);
  assert.deepEqual(view(digest,{set:{'/status':'unavailable','/temporal':'last_observed_not_current'},
    remove:[]},'patch'),{currently_observed:false,observed_tick_ms:null,total:null,groups:[]});
});

test('the automatic trusted geometry contributes a sparse color legend once for this run',()=>{
  const digest=new TacticsMacroDigest();
  const oldLegend=slotLegend();
  const current=geometry(oldLegend);
  view(digest,observed([zergling(400,8)]));
  assert.equal(digest.payload.player_colors,undefined);
  assert.equal(send(digest,current).majorEvent,true);
  assert.deepEqual(digest.payload.player_colors,{mode:oldLegend.mode,own_player_slot:2,slots:oldLegend.slots});
  assert.equal(send(digest,current).majorEvent,false);
  send(digest,{...current,result:{status:'unavailable'}});
  assert.equal(digest.payload.player_colors,undefined);

  const withRules=geometry({...oldLegend,display_rules:displayRules});
  for(const flags of [{historical:true},{replayed:true},{type:'context_recovery'},
                      {run_ref:'old-run',current_run_ref:runRef}]){
    send(digest,withRules,flags);
    assert.equal(digest.payload.player_colors,undefined);
  }
  send(digest,{...withRules,restored_from_cache:true});
  assert.equal(digest.payload.player_colors,undefined);
  send(digest,withRules);
  digest.reset('new-run');
  assert.equal(digest.payload.player_colors,undefined);
});

test('current digest and recovery keep names and display rules only in the shared legend',()=>{
  const digest=new TacticsMacroDigest();
  const legend=slotLegend();
  const playerColors={map_color_name:'dark_gray',minimap_color_name:'light_blue'};
  legend.slots[7]={...legend.slots[7],...playerColors,
    map_rgb:[80,80,80],minimap_rgb:[100,170,240],remembered_minimap_rgb:[50,85,120],private_data:{}};
  legend.display_overrides={unprojected:true};
  legend.display_rules={...displayRules,unprojected:'extra field'};
  view(digest,observed([{...zergling(400,8),...playerColors}]));
  const current=geometry(legend);
  current.result.markers=[{...playerColors,minimap_pixel:{x:30,y:40}}];
  send(digest,current);
  const {result}=digest.takeDigest();
  const {private_data,...projectedSlot}=legend.slots[7];
  assert.deepEqual(result.player_colors.slots[7],projectedSlot);
  assert.deepEqual(result.player_colors.display_rules,displayRules);
  assert.equal(result.player_colors.display_overrides,undefined);
  assert.deepEqual(result.enemy_observed.groups_by_player_slot,[
    {player_slot:8,sector:'C',center_px:{x:400,y:420},total:1,counts:{Zergling:1}},
  ]);
  assert.equal(Object.hasOwn(result,'markers'),false);
  const recovery=digest.recoveryRecords().find(record=>record.source==='tactics_macro_digest');
  assert.deepEqual(recovery.result.player_colors,result.player_colors);

  send(digest,{source:'remembered_buildings',update:'upsert',result:{buildings:[{
    record_token:'remembered',name:'Hatchery',currently_observed:true,last_seen_tick_ms:12,
    last_seen_position:{x:410,y:420},...playerColors,
  }]}});
  view(digest,{status:'unavailable'});
  assert.deepEqual(digest.payload.enemy_fog_buildings,[{
    record_token:'remembered',name:'Hatchery',currently_observed:null,last_seen_tick_ms:12,
    last_seen_position:{x:410,y:420},sector:'C',
  }]);
});

test('malformed optional fields cannot poison the existing legend',()=>{
  const digest=new TacticsMacroDigest();
  const legend=slotLegend();
  Object.assign(legend.slots[0],{map_color_name:{label:'blue'},minimap_color_name:'light_blue'});
  Object.assign(legend.slots[1],{map_color_name:'blue\n',minimap_color_name:'x'.repeat(33)});
  const validSlot={...slotLegend().slots[0],minimap_color_name:'light_blue'};
  for(const malformedRules of [{own_units:displayRules.own_units},
    {...displayRules,own_units:[]},{...displayRules,neutral_units:'\t'},
    {...displayRules,other_players:'x'.repeat(257)}]){
    send(digest,geometry({...legend,display_rules:malformedRules}));
    assert.deepEqual(digest.payload.player_colors.slots[0],validSlot);
    assert.deepEqual(digest.payload.player_colors.slots[1],slotLegend().slots[1]);
    assert.equal(digest.payload.player_colors.display_rules,undefined);
  }
});

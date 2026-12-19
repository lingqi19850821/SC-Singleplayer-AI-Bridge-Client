// Read-only retrieval from the single authoritative player manual. No game IO.
import {readFileSync} from 'node:fs';

export const REFERENCE_SOURCE='host/ai-player-manual.md';
const manualUrl=new URL('./ai-player-manual.md',import.meta.url);
export const REFERENCE_TOOL={type:'function',name:'scapi_reference',
  description:'Authoritative on-demand reference for all current SCAPI capabilities/syntax, learned unit knowledge, explored terrain and available Tips. Known usage needs no lookup. source=manual (default): mode=index lists topics/operation names; mode=op or topic with query retrieves one entry. source=knowledge: omit token/name for index, give a published type_token as token, or give an exact unit/building name as name (token/name cannot combine with each other or cursor). For known own types use entry.own_upgrades for completed levels and its details for learned values at those levels. Older source details retain the level of their numbers. source=tips: omit tip_id and query to list offered tips with id/text, give an offered tip_id for one full entry, or give query to search offered tips case-insensitively by id/text/unit/button names (query cannot combine with tip_id or cursor). source=terrain: omit coordinates for explored tiles, give x,y for one tile, or rect={left,top,right,bottom} for a half-open rectangle; coordinates are 32px-aligned world tile origins. format=cells (default) returns stored tiles; format=grid returns one compact 16px-per-cell ASCII grid for a required rect (at most 1024 build tiles) with ? 0/1/2 R / # ~ symbols and sparse overlays. Add layer=resources for observed resource sites and their last selected amounts. source=minimap (no other arguments) reads the current displayed minimap, including shaded terrain and colored markers available at mission start. It returns the map image, marker pixels and world bounds when available. For a string response parse only the first line as JSON; following lines are image data URLs, minimap first. Tactics receives no main viewport or viewport_appearance. Look up slot colors in player_colors.slots and special display rules in player_colors.display_rules. SQLite sources accept cursor and limit (1..64, default32); token/tip_id/single-tile lookup cannot combine cursor; terrain cursor must retain its rectangle and layer. Omit mode for SQLite sources; query is accepted only for source=tips. All sources are read-only and cost no APM.',
  inputSchema:{type:'object',properties:{source:{type:'string',enum:['manual','knowledge','tips','terrain','minimap']},
    mode:{type:'string',enum:['index','op','topic']},query:{type:'string'},token:{type:'string'},
    name:{type:'string'},tip_id:{type:'string'},cursor:{type:'string'},limit:{type:'integer',minimum:1,maximum:64},
    layer:{type:'string',enum:['resources']},
    format:{type:'string',enum:['grid','cells']},
    x:{type:'integer',minimum:0,multipleOf:32},y:{type:'integer',minimum:0,multipleOf:32},
    rect:{type:'object',properties:Object.fromEntries(['left','top','right','bottom'].map(key=>
      [key,{type:'integer',minimum:0,multipleOf:32}])),required:['left','top','right','bottom'],additionalProperties:false}},additionalProperties:false}};

export function minimapToolResult(result, role='operator') {
  const {raster,viewport_appearance,...display}=result;
  if (result.status!=='observed'||raster?.encoding!=='png_base64'||typeof raster.data!=='string')
    return {success:false,contentItems:[{type:'inputText',text:JSON.stringify(display)}]};
  const images=[raster];
  if(role!=='tactics'&&viewport_appearance){
    const {raster:viewport,...details}=viewport_appearance;
    display.viewport_appearance=details;
    if(viewport?.encoding==='png_base64'&&typeof viewport.data==='string')images.push(viewport);
  }
  return {success:true,contentItems:[
    {type:'inputText',text:JSON.stringify(display)},
    ...images.map(image=>({type:'inputImage',imageUrl:'data:image/png;base64,'+image.data})),
  ]};
}

const topicId=title=>title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
function document() {
  const lines=readFileSync(manualUrl,'utf8').split(/\r?\n/);
  const sections=[];
  for(let i=0;i<lines.length;i++) {
    const match=/^## (.+)$/.exec(lines[i]);
    if(match) {
      if(sections.length)sections.at(-1).end=i;
      sections.push({id:topicId(match[1]),title:match[1],start:i,end:lines.length});
    }
  }
  if(!sections.length)throw new Error('authoritative manual has no sections');
  const operations=[];
  for(const section of sections)for(let i=section.start;i<section.end;i++) {
    const match=/^\| ([a-z][a-z0-9_]+) \| \{/.exec(lines[i]);
    if(match)operations.push({op:match[1],line:i,section});
  }
  return {lines,sections,operations};
}
function excerpt(lines,start,end) {
  return {start_line:start+1,end_line:end,text:lines.slice(start,end).join('\n')};
}
const rejected=reason=>({status:'rejected',reason,source:REFERENCE_SOURCE,automatic_retry:false});
export function readPlayerReference(request) {
  if(!request||typeof request!=='object'||Array.isArray(request)||
    Object.keys(request).some(key=>!['mode','query'].includes(key))||
    !['index','op','topic'].includes(request.mode)||
    (request.mode==='index'?request.query!==undefined:typeof request.query!=='string'||!request.query.trim()))
    return rejected('invalid_reference_arguments');
  let doc;
  try{doc=document();}catch{return {status:'unavailable',reason:'reference_unavailable',source:REFERENCE_SOURCE,automatic_retry:false};}
  const {lines,sections,operations}=doc;
  if(request.mode==='index')return {status:'ok',source:REFERENCE_SOURCE,
    topics:sections.map(({id,title})=>({id,title})),operations:operations.map(row=>row.op)};
  const query=request.query.trim();
  if(request.mode==='topic') {
    const section=sections.find(row=>row.id===query||row.title.toLowerCase()===query.toLowerCase());
    if(!section)return rejected('unknown_reference_topic');
    return {status:'ok',source:REFERENCE_SOURCE,topic:section.id,
      excerpts:[excerpt(lines,section.start,section.end)]};
  }
  const row=operations.find(row=>row.op===query);
  if(!row)return rejected('unknown_reference_operation');
  const excerpts=[];
  // Keep the section's shared prose and exact selected table row; exclude other ops.
  let start=null;
  for(let i=row.section.start;i<row.section.end;i++) {
    const include=!lines[i].startsWith('|')||i===row.line;
    if(include&&start===null)start=i;
    if(!include&&start!==null){excerpts.push(excerpt(lines,start,i));start=null;}
  }
  if(start!==null)excerpts.push(excerpt(lines,start,row.section.end));
  return {status:'ok',source:REFERENCE_SOURCE,op:row.op,topic:row.section.id,excerpts};
}

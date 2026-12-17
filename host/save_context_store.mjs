// Per-save context bundles for StarCraft sessions.
//
// A bundle is historical context only. Loading one never makes any old entity
// token, selection generation, run_ref or action_seq current again. Callers must
// pass every formatted payload through the explicit restored_from_save warning.
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {basename, dirname, join, resolve, sep} from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {gameStateRoot} from './game_api.mjs';

const ROLES=Object.freeze(['interaction','tactics','operator']);
const ROLE_SET=new Set(ROLES);
const PLAYER_CHAT_LIMIT=24;
const ROLE_COMM_LIMIT=32;

const defaultHostStateRoot=()=>join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),
  'SCAPI','host-data');
const defaultSaveContextRoot=()=>join(gameStateRoot()??defaultHostStateRoot(),'save-contexts');
const LEGACY_PACKAGED_SAVE_CONTEXT_DIR=fileURLToPath(new URL('../build/save-contexts',import.meta.url));
export const DEFAULT_SAVE_CONTEXT_BASE_DIR=defaultSaveContextRoot();
export const STALE_REFERENCE_WARNING=
  'Historical context from before save load; all prior entity tokens, selection generations, run_ref and action_seq are invalid; rely on fresh live observations.';

const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const cloneJson=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const asNonEmptyString=value=>typeof value==='string'&&value.length>0?value:null;
const isoFrom=value=>{
  if(typeof value!=='string'||!value.trim())return null;
  const date=new Date(value);
  return Number.isNaN(date.getTime())?null:date.toISOString();
};
const numeric=value=>{
  if(value===null||value===undefined||value==='')return null;
  const number=Number(value);
  return Number.isFinite(number)&&number>=0?number:null;
};
const integerNs=value=>{
  const number=numeric(value);
  return number===null?null:Math.trunc(number);
};
const fileMtimeNs=stats=>{
  if(typeof stats.mtimeNs==='bigint')return Number(stats.mtimeNs);
  return Math.trunc(Number(stats.mtimeMs)*1e6);
};
const insideDirectory=(parent,child)=>{
  const base=resolve(parent),target=resolve(child);
  return target===base||target.startsWith(base+sep);
};
const objectiveText=value=>{
  if(typeof value==='string')return value;
  if(isObject(value)){
    for(const key of ['text','title','objective']){
      if(typeof value[key]==='string'&&value[key].length>0)return value[key];
    }
  }
  return '';
};
const objectiveArray=value=>{
  if(Array.isArray(value))return value.filter(item=>item!==undefined);
  if(typeof value==='string')return value.trim()?[value]:[];
  if(isObject(value))return [value];
  return [];
};
const objectivesToText=values=>objectiveArray(values).map(objectiveText).filter(Boolean).join('\n');

// StarCraft can split one objective header and its bullet across separate
// event rows, and older bundles may still contain a lone "S" left behind by a
// singular-header split. These predicates only judge the cleaned token; valid
// objective text is preserved verbatim.
const OBJECTIVE_BULLET_PREFIX=/^[-*:：\s]+/;
const OBJECTIVE_RESIDUE=/^(?:[sS]|(?:NEW\s+)?MISSION\s+OBJECTIVES?[:\s]*|OBJECTIVES?[:\s]*)$/i;
const cleanedObjectiveLine=value=>{
  if(typeof value!=='string')return '';
  const trimmed=value.trim();
  if(!trimmed)return '';
  const cleaned=trimmed.replace(OBJECTIVE_BULLET_PREFIX,'').trim();
  return cleaned&&!OBJECTIVE_RESIDUE.test(cleaned)?cleaned:'';
};
const validObjectiveItem=item=>typeof item==='string'?
  cleanedObjectiveLine(item)!=='':
  isObject(item)&&cleanedObjectiveLine(objectiveText(item))!=='';
const sanitizeObjectiveItems=values=>objectiveArray(values).filter(validObjectiveItem);
const sanitizeObjectivesText=value=>{
  if(typeof value!=='string')return '';
  const lines=[];
  for(const line of value.split(/\r?\n/)){
    const trimmed=line.trim();
    if(cleanedObjectiveLine(trimmed))lines.push(trimmed);
  }
  return lines.join('\n');
};
const sanitizeMissionSummary=value=>{
  if(typeof value!=='string')return null;
  const trimmed=value.trim();
  if(!trimmed)return null;
  return cleanedObjectiveLine(trimmed)?value:null;
};
const OBJECTIVE_HEADER_INLINE=/(?:^|[\r\n]|\s)(?:(?:NEW\s+)?MISSION\s+OBJECTIVES?|OBJECTIVES?)\s*:\s*/gi;
const OBJECTIVE_HEADER_LINE=/^[ \t]*(?:(?:NEW\s+)?MISSION\s+OBJECTIVES?|OBJECTIVES?)[ \t]*:?[ \t]*\r?$/gim;
const objectivesFromBriefingText=briefingText=>{
  if(typeof briefingText!=='string'||!briefingText.trim())return '';
  let header=null;
  for(const pattern of [OBJECTIVE_HEADER_INLINE,OBJECTIVE_HEADER_LINE]){
    pattern.lastIndex=0;
    let match;
    while((match=pattern.exec(briefingText))){
      if(!header||match.index>=header.index)header=match;
      if(match[0].length===0)pattern.lastIndex++;
    }
  }
  if(!header)return '';
  const tail=briefingText.slice(header.index+header[0].length);
  const lines=[];
  for(const line of tail.split(/\r?\n/)){
    const quoted=[...line.matchAll(/'([^'\r\n]+)'|"([^"\r\n]+)"/g)];
    if(quoted.length){
      for(const match of quoted){
        const text=cleanedObjectiveLine(match[1]??match[2]);
        if(text)lines.push(text);
      }
      continue;
    }
    const text=cleanedObjectiveLine(line);
    if(text)lines.push(text);
  }
  return lines.join('\n');
};

function atomicWriteFile(file,content){
  const directory=dirname(file);
  mkdirSync(directory,{recursive:true});
  const temporary=join(directory,
    `.${basename(file)}.${process.pid}.${Date.now()}.${randomBytes(5).toString('hex')}.tmp`);
  try{
    writeFileSync(temporary,content,'utf8');
    renameSync(temporary,file);
  }finally{
    try{rmSync(temporary,{force:true});}catch{}
  }
}

function atomicWriteJson(file,value){
  atomicWriteFile(file,JSON.stringify(value,null,2)+'\n');
}

function atomicCopyFile(source,destination){
  const directory=dirname(destination);
  mkdirSync(directory,{recursive:true});
  const temporary=join(directory,
    `.${basename(destination)}.${process.pid}.${Date.now()}.${randomBytes(5).toString('hex')}.tmp`);
  try{
    copyFileSync(source,temporary);
    renameSync(temporary,destination);
  }finally{
    try{rmSync(temporary,{force:true});}catch{}
  }
}

const SQLITE_HEADER=Buffer.from('SQLite format 3\0','latin1');
const SQLITE_EXPERIMENTAL_WARNING='SQLite is an experimental feature';

// node:sqlite is lazy-loaded and still experimental on this runtime. Suppress
// only its experimental warning while the module is evaluated so a save never
// writes to stderr; every other warning is forwarded untouched.
function withSqliteWarningSuppressed(callback){
  const originalEmitWarning=process.emitWarning;
  process.emitWarning=function(warning,...args){
    const message=typeof warning==='string'?warning:
      (warning&&typeof warning.message==='string'?warning.message:'');
    if(message.includes(SQLITE_EXPERIMENTAL_WARNING))return;
    return originalEmitWarning.call(process,warning,...args);
  };
  try{
    return callback();
  }finally{
    process.emitWarning=originalEmitWarning;
  }
}

let sqliteModule=null;
function loadSqlite(){
  if(sqliteModule)return sqliteModule;
  const require=createRequire(import.meta.url);
  sqliteModule=withSqliteWarningSuppressed(()=>require('node:sqlite'));
  return sqliteModule;
}

function sqliteLiteral(value){
  return `'${String(value).replaceAll("'","''")}'`;
}

function sqliteHeader(file){
  let handle=null;
  try{
    handle=openSync(file,'r');
    const buffer=Buffer.alloc(SQLITE_HEADER.length);
    const read=readSync(handle,buffer,0,SQLITE_HEADER.length,0);
    return buffer.subarray(0,read);
  }catch{
    return null;
  }finally{
    if(handle!==null)try{closeSync(handle);}catch{}
  }
}

function hasSqliteHeader(header){
  return header!==null&&header.length===SQLITE_HEADER.length&&header.equals(SQLITE_HEADER);
}

// SQLite sidecars are siblings of the database. A non-empty one means the
// main file alone is not a consistent snapshot even when the header is absent
// (for example a database created moments ago in WAL mode).
function nonEmptySidecars(source){
  const sidecars=[];
  for(const sidecar of ['wal','journal']){
    let stats;
    try{
      stats=statSync(`${source}-${sidecar}`);
    }catch{
      continue;
    }
    if(stats.isFile()&&stats.size>0)sidecars.push(sidecar);
  }
  return sidecars;
}

function shortUniqueSuffix(){
  return `${process.pid}.${Date.now()}.${randomBytes(5).toString('hex')}`;
}

function stagingPathFor(target){
  return join(dirname(target),`.staging-${basename(target)}-${shortUniqueSuffix()}`);
}

function migrationPathExists(path){
  try{lstatSync(path);return true;}
  catch(error){
    if(error.code==='ENOENT')return false;
    throw error;
  }
}

// Seed an uninitialized store as a whole so that the index can never refer to
// partially copied slots. An initialized store is authoritative, including
// deletions. The old package/store stays available as a separate source.
export function seedSaveContextRoot({sourceDir,baseDir}){
  const source=resolve(sourceDir),target=resolve(baseDir);
  if(migrationPathExists(target))return false;
  if(!migrationPathExists(join(source,'index.json'))&&
    !migrationPathExists(join(source,'_auto_last','meta.json')))
    return false;
  const staging=stagingPathFor(target);
  mkdirSync(dirname(target),{recursive:true});
  try{
    cpSync(source,staging,{
      recursive:true,errorOnExist:true,force:false,preserveTimestamps:true,
      filter:path=>{
        const stats=lstatSync(path);
        if(!stats.isFile()&&!stats.isDirectory())
          throw new Error('legacy save context tree contains a link or special file');
        return true;
      },
    });
    if(migrationPathExists(target))return false;
    try{renameSync(staging,target);}
    catch(error){
      if(migrationPathExists(target))return false;
      throw error;
    }
    return true;
  }finally{
    try{rmSync(staging,{recursive:true,force:true});}catch{}
  }
}

// A staged bundle is renamed into place only after every file is complete.
// Moving the old directory aside first makes the final rename atomic, and a
// failed commit restores the previous directory so readers never see a mix.
function atomicSwapDirectory(staging,target){
  const previous=join(dirname(target),`.prev-${basename(target)}-${shortUniqueSuffix()}`);
  let previousMoved=false;
  if(existsSync(target)){
    renameSync(target,previous);
    previousMoved=true;
  }
  try{
    renameSync(staging,target);
  }catch(error){
    if(previousMoved){
      try{
        renameSync(previous,target);
      }catch(restoreError){
        const failure=new Error(
          `save context staging swap failed and the previous directory could not be restored: ${restoreError.message}`);
        failure.cause=error;
        throw failure;
      }
    }
    throw error;
  }
  if(previousMoved)try{rmSync(previous,{recursive:true,force:true});}catch{}
}

function openSqliteSource(DatabaseSync,source){
  try{
    return new DatabaseSync(source,{readOnly:true});
  }catch(firstError){
    // Never let the read-write fallback create a brand-new empty database if
    // the source vanished between the stat and this open.
    if(!existsSync(source)){
      const error=new Error('sqlite snapshot source disappeared before it could be opened');
      error.cause=firstError;
      throw error;
    }
    // Read-only WAL access can require the -shm file. Opening read-write lets
    // SQLite create it; VACUUM INTO still only reads the source database.
    try{
      return new DatabaseSync(source);
    }catch(secondError){
      const error=new Error(`sqlite snapshot could not open the source database: ${secondError.message}`);
      error.cause=firstError;
      throw error;
    }
  }
}

function snapshotSqlite(source,destination){
  return withSqliteWarningSuppressed(()=>{
    const {DatabaseSync}=loadSqlite();
    const directory=dirname(destination);
    mkdirSync(directory,{recursive:true});
    const temporary=join(directory,`.${basename(destination)}.${shortUniqueSuffix()}.tmp`);
    let sourceDb=null;
    let verifyDb=null;
    try{
      sourceDb=openSqliteSource(DatabaseSync,source);
      try{
        sourceDb.exec('PRAGMA busy_timeout = 3000;');
        sourceDb.exec(`VACUUM INTO ${sqliteLiteral(temporary)};`);
      }catch(error){
        throw new Error(`sqlite snapshot VACUUM INTO failed: ${error.message}`);
      }
      try{sourceDb.close();}catch{}
      sourceDb=null;

      try{
        verifyDb=new DatabaseSync(temporary,{readOnly:true});
        verifyDb.exec('PRAGMA busy_timeout = 3000;');
        const row=verifyDb.prepare('PRAGMA quick_check;').get();
        const result=row?Object.values(row)[0]:null;
        if(typeof result!=='string'||result.trim().toLowerCase()!=='ok'){
          const failure=new Error(`sqlite snapshot quick_check failed: ${String(result)}`);
          failure.snapshotCheckFailed=true;
          throw failure;
        }
      }catch(error){
        if(error?.snapshotCheckFailed===true)throw error;
        const failure=new Error(`sqlite snapshot verification failed: ${error.message}`);
        failure.cause=error;
        throw failure;
      }finally{
        try{verifyDb?.close();}catch{}
        verifyDb=null;
      }
      renameSync(temporary,destination);
    }finally{
      try{sourceDb?.close();}catch{}
      try{rmSync(temporary,{force:true});}catch{}
      try{rmSync(`${temporary}-wal`,{force:true});}catch{}
      try{rmSync(`${temporary}-shm`,{force:true});}catch{}
    }
  });
}

function readJsonFile(file,label){
  let parsed;
  try{
    parsed=JSON.parse(readFileSync(file,'utf8'));
  }catch(error){
    throw new Error(`${label} is unreadable: ${error.message}`);
  }
  if(!isObject(parsed))throw new Error(`${label} must contain a JSON object`);
  return parsed;
}

function snapshotFileName(key){
  const text=String(key??'').trim();
  if(!text)return null;
  let name=text
    .replace(/[/\\:*?"<>|\s]+/g,'_')
    .replace(/[\u0000-\u001f\u007f]/g,'_');
  const chars=Array.from(name).slice(0,96);
  name=chars.join('').replace(/^\.+/,'_');
  if(!name)name='snapshot';
  return `${name}.sqlite3`;
}

function normalizeMessages(rows,limit){
  if(!Array.isArray(rows))return [];
  return rows.filter(isObject).slice(-limit).map(row=>({
    from:typeof row.from==='string'?row.from:null,
    to:typeof row.to==='string'?row.to:null,
    kind:typeof row.kind==='string'?row.kind:null,
    text:typeof row.text==='string'?row.text:null,
    created_at_utc:typeof row.created_at_utc==='string'?row.created_at_utc:
      (typeof row.at_utc==='string'?row.at_utc:null),
    goal_version:row.goal_version??null,
  }));
}

function normalizeBriefingValues({briefing,objectives,in_game_objectives}){
  let briefingText='',objectivesText='';
  let inGame=[];

  if(typeof briefing==='string')briefingText=briefing;
  else if(isObject(briefing)){
    briefingText=typeof briefing.briefing_text==='string'?briefing.briefing_text:
      typeof briefing.text==='string'?briefing.text:'';
    if(!briefingText&&Array.isArray(briefing.transcript))
      briefingText=briefing.transcript.filter(line=>typeof line==='string').join('\n');
    if(typeof briefing.objectives_text==='string')objectivesText=briefing.objectives_text;
    if(Array.isArray(briefing.in_game_objectives))inGame=briefing.in_game_objectives;
    else if(Array.isArray(briefing.objectives))inGame=briefing.objectives;
  }

  if(typeof objectives==='string')objectivesText=objectives;
  else if(Array.isArray(objectives)){
    inGame=objectives;
    objectivesText=objectivesToText(objectives);
  }else if(isObject(objectives)){
    if(typeof objectives.objectives_text==='string')objectivesText=objectives.objectives_text;
    else if(typeof objectives.text==='string')objectivesText=objectives.text;
    if(Array.isArray(objectives.in_game_objectives))inGame=objectives.in_game_objectives;
    else if(Array.isArray(objectives.objectives))inGame=objectives.objectives;
  }

  if(in_game_objectives!==undefined&&in_game_objectives!==null)
    inGame=objectiveArray(in_game_objectives);
  inGame=sanitizeObjectiveItems(inGame);
  objectivesText=sanitizeObjectivesText(objectivesText);
  if(!objectivesText){
    // A sanitized-empty objectives field falls back to real in-game items, then
    // to the explicit objectives tail of the briefing, and finally to "" so the
    // coordinator can restore the full briefing text instead of an "S" residue.
    if(inGame.length)objectivesText=objectivesToText(inGame);
    else objectivesText=objectivesFromBriefingText(briefingText);
  }
  return {
    briefing_text:briefingText,
    objectives_text:objectivesText,
    in_game_objectives:cloneJson(inGame),
  };
}

function normalizeSaveQuery(query){
  if(query===null||query===undefined)return {};
  if(typeof query==='string')return {save_key:query};
  return isObject(query)?query:{};
}

function bareSaveName(value){
  if(typeof value!=='string')return null;
  const name=value.trim().replace(/\.sng$/i,'').trim().toLowerCase();
  return name||null;
}

function normalizedProfile(value){
  return typeof value==='string'?value.trim().toLowerCase():'';
}

const CONTROL_CHARACTERS=/[\u0000-\u001f\u007f]/;

function normalizedDeleteKey(saveKey){
  if(typeof saveKey!=='string'||!saveKey.trim()||Buffer.byteLength(saveKey,'utf8')>256||
    saveKey.includes('\\')||saveKey.includes('..')||CONTROL_CHARACTERS.test(saveKey))
    throw new Error('invalid saveKey');
  const parts=saveKey.trim().split('/');
  if(parts.length!==1&&parts.length!==2)throw new Error('invalid saveKey');
  const trimmed=parts.map(part=>part.trim());
  if(trimmed.some(part=>!part||part==='.'||part==='..'))throw new Error('invalid saveKey');
  return trimmed.map(part=>part.toLowerCase()).join('/');
}

function normalizedPathForComparison(value){
  if(typeof value!=='string'||!value.trim())return null;
  let path=resolve(value);
  if(process.platform==='win32')path=path.toLowerCase().replaceAll('/','\\');
  return path;
}

const trimmedOrNull=value=>{
  if(typeof value!=='string')return null;
  const text=value.trim();
  return text||null;
};
const outcomeValue=value=>
  typeof value==='string'&&value.trim().toLowerCase()==='normal'?'normal':'abnormal';
function normalizeSnapshotWarning(value){
  if(!isObject(value))return null;
  const snapshotKey=typeof value.snapshot_key==='string'?value.snapshot_key:null;
  const sidecar=value.sidecar==='wal'?'wal':(value.sidecar==='journal'?'journal':null);
  if(!snapshotKey||!sidecar)return null;
  const size=numeric(value.size);
  return {snapshot_key:snapshotKey,sidecar,size:size===null?0:size};
}

function normalizeStoredSaveName(value){
  return bareSaveName(value);
}

function readJsonLines(file,{optional=false}={}){
  if(typeof file!=='string'||!file.trim()){
    if(optional)return [];
    throw new Error('eventsLogPath is required');
  }
  let raw;
  try{
    raw=readFileSync(file,'utf8');
  }catch(error){
    if(optional)return [];
    throw new Error(`session events log is unreadable: ${error.message}`);
  }
  const rows=[];
  for(const line of raw.replace(/^\uFEFF/,'').split(/\r?\n/)){
    if(!line.trim())continue;
    let parsed;
    try{parsed=JSON.parse(line);}catch{continue;}
    if(Array.isArray(parsed))rows.push(...parsed.filter(isObject));
    else if(isObject(parsed))rows.push(parsed);
  }
  return rows;
}

function rowEpisode(row){
  for(const value of [
    row?.episode_id,row?.episodeId,row?.session_episode_id,row?.sessionEpisodeId,
    row?.session?.episode_id,row?.session?.episodeId,row?.context?.episode_id,
    row?.data?.episode_id,row?.episode?.episode_id,row?.episode,
  ]){
    if(typeof value==='string'&&value.trim())return value.trim();
  }
  return null;
}

function latestEpisode(rows){
  let latest=null;
  for(const row of rows){
    const episode=rowEpisode(row);
    if(episode)latest=episode;
  }
  return latest;
}

function filterRowsForEpisode(rows,episode){
  if(!episode)return rows;
  let first=null;
  for(const row of rows){
    const value=rowEpisode(row);
    if(value){first=value;break;}
  }
  if(!first)return rows;
  let current=first;
  const selected=[];
  for(const row of rows){
    const explicit=rowEpisode(row);
    if(explicit)current=explicit;
    if((explicit??current)===episode)selected.push(row);
  }
  return selected;
}

function briefingTextFrom(value){
  if(typeof value==='string')return value;
  if(Array.isArray(value)){
    const lines=value.filter(line=>typeof line==='string');
    return lines.length?lines.join('\n'):null;
  }
  if(isObject(value)){
    if(typeof value.briefing_text==='string')return value.briefing_text;
    if(typeof value.text==='string')return value.text;
    if(Array.isArray(value.transcript)){
      const lines=value.transcript.filter(line=>typeof line==='string');
      return lines.length?lines.join('\n'):null;
    }
  }
  return null;
}

function extractEventContext(rows){
  let briefingText='',objectivesText='',inGame=[],missionSummary=null;
  const setBriefing=value=>{
    if(typeof value==='string'&&value.length)briefingText=value;
  };
  const setObjectivesText=value=>{
    if(typeof value==='string'&&value.length)objectivesText=value;
  };
  const setObjectives=value=>{
    if(typeof value==='string'){
      setObjectivesText(value);
      return;
    }
    if(isObject(value)&&!Array.isArray(value)&&
      (Array.isArray(value.objectives)||Array.isArray(value.in_game_objectives))){
      setObjectives(value.objectives??value.in_game_objectives);
      setObjectivesText(value.objectives_text);
      return;
    }
    const values=objectiveArray(value);
    if(!values.length)return;
    inGame=values;
    const text=objectivesToText(values);
    if(text)objectivesText=text;
  };
  const inspectRecord=record=>{
    if(!isObject(record))return;
    const source=typeof record.source==='string'?record.source:null;
    const result=isObject(record.result)?record.result:record;
    if(source==='briefing'){
      setBriefing(briefingTextFrom(result));
      if(typeof result.briefing_text==='string')setBriefing(result.briefing_text);
    }else if(source==='objectives'){
      setObjectives(result.objectives??result.in_game_objectives);
      setObjectivesText(result.objectives_text);
      if(typeof result.text==='string'&&!result.objectives)setObjectivesText(result.text);
    }
  };

  for(const row of rows){
    const type=typeof row.type==='string'?row.type.toLowerCase():'';
    const record=isObject(row.record)?row.record:null;
    setBriefing(briefingTextFrom(row.briefing));
    setBriefing(typeof row.briefing_text==='string'?row.briefing_text:null);
    setObjectivesText(typeof row.objectives_text==='string'?row.objectives_text:null);
    setObjectives(row.objectives);
    if(row.in_game_objectives!==undefined)setObjectives(row.in_game_objectives);
    if(typeof row.mission_summary==='string'&&row.mission_summary.length)
      missionSummary=row.mission_summary;

    if(['briefing','briefing_finished','mission_briefing','game_briefing'].includes(type)){
      setBriefing(typeof row.text==='string'?row.text:null);
      setBriefing(briefingTextFrom(row.result?.briefing));
      setBriefing(typeof row.result?.briefing_text==='string'?row.result.briefing_text:null);
      setBriefing(record?briefingTextFrom(record.briefing):null);
    }
    if(type==='objectives'){
      setObjectives(row.result?.objectives);
      setObjectivesText(row.result?.objectives_text);
      setObjectives(record?.objectives);
    }

    if(isObject(row.result)){
      setBriefing(typeof row.result.briefing_text==='string'?row.result.briefing_text:null);
      setObjectivesText(typeof row.result.objectives_text==='string'?row.result.objectives_text:null);
      setObjectives(row.result.objectives);
    }
    if(record)inspectRecord(record);

    for(const message of Array.isArray(row.messages)?row.messages:[]){
      if(!isObject(message))continue;
      const records=Array.isArray(message.records)?message.records:
        (typeof message.source==='string'?[message]:[]);
      for(const item of records)inspectRecord(item);
    }
  }

  if(!objectivesText&&inGame.length)objectivesText=objectivesToText(inGame);
  if(!missionSummary)missionSummary=objectivesText||briefingText||null;
  return {
    briefing_text:briefingText,
    objectives_text:objectivesText,
    in_game_objectives:cloneJson(inGame),
    mission_summary:missionSummary,
  };
}

function extractPlayerChat(rows){
  const playerTypes=new Set(['player','player_message','player_chat','user','user_message']);
  const messages=[];
  for(const row of rows){
    const type=typeof row.type==='string'?row.type.toLowerCase():'';
    const fromPlayer=row.from==='player'||row.author==='player'||row.role==='player';
    const direct=playerTypes.has(type)||
      (type==='player_command_accepted'&&typeof row.source_text==='string')||
      ((type==='message'||type==='chat')&&fromPlayer);
    if(!direct)continue;
    const text=typeof row.text==='string'?row.text:
      typeof row.message==='string'?row.message:
      typeof row.message?.text==='string'?row.message.text:
      typeof row.content==='string'?row.content:
      typeof row.source_text==='string'?row.source_text:null;
    if(!text)continue;
    messages.push({
      from:'player',
      to:ROLE_SET.has(row.to)?row.to:'interaction',
      kind:typeof row.kind==='string'?row.kind:'player_chat',
      text,
      created_at_utc:typeof row.created_at_utc==='string'?row.created_at_utc:
        (typeof row.at_utc==='string'?row.at_utc:null),
      goal_version:row.goal_version??null,
    });
  }
  return messages;
}

function extractRoleComms(rows){
  const types=new Set([
    'route_queued','route_accepted','route_unresolved','role_message','role_route','communication','route',
  ]);
  const comms=[];
  for(const row of rows){
    const type=typeof row.type==='string'?row.type.toLowerCase():'';
    if(!ROLE_SET.has(row.from)||!ROLE_SET.has(row.to)||row.from===row.to)continue;
    if(!types.has(type)&&!(typeof row.from==='string'&&typeof row.to==='string'))continue;
    const text=typeof row.text==='string'?row.text:
      typeof row.message==='string'?row.message:
      typeof row.message?.text==='string'?row.message.text:
      typeof row.content==='string'?row.content:null;
    if(!text)continue;
    comms.push({
      message_id:typeof row.message_id==='string'?row.message_id:null,
      from:row.from,
      to:row.to,
      kind:typeof row.kind==='string'?row.kind:'information',
      text,
      created_at_utc:typeof row.created_at_utc==='string'?row.created_at_utc:
        (typeof row.at_utc==='string'?row.at_utc:null),
      goal_version:row.goal_version??null,
    });
  }
  return comms;
}

function mergeRoleComms(...groups){
  const byKey=new Map();
  for(const group of groups){
    for(const message of group){
      const key=message.message_id?
        `message:${message.message_id}`:
        JSON.stringify([message.from,message.to,message.kind,message.created_at_utc,message.text]);
      if(!byKey.has(key))byKey.set(key,message);
    }
  }
  return [...byKey.values()].map(({message_id,...message})=>message);
}

function findSessionSnapshots(sessionRunRoot){
  if(typeof sessionRunRoot!=='string'||!sessionRunRoot.trim())return {};
  const profileDir=join(sessionRunRoot,'profile');
  let entries;
  try{
    entries=readdirSync(profileDir,{withFileTypes:true});
  }catch{
    return {};
  }
  const snapshots={};
  for(const entry of entries.filter(item=>item.isFile()).sort((a,b)=>a.name.localeCompare(b.name))){
    const name=entry.name;
    const lower=name.toLowerCase();
    let key=null;
    if(lower==='panel.sqlite3')key='panel';
    else if(lower==='buildings.sqlite3')key='buildings';
    else if(lower==='experience.sqlite3')key='experience';
    else{
      const match=/^experience[-_]([a-z0-9][a-z0-9_-]*)\.sqlite3$/i.exec(name);
      if(match)key='experience_'+match[1].toLowerCase().replaceAll('-','_');
    }
    if(key)snapshots[key]=join(profileDir,name);
  }
  return snapshots;
}

function fingerprintFor(path){
  if(typeof path!=='string'||!path.trim())return {sng_path:null,sng_size:null,sng_mtime_ns:null};
  const sngPath=resolve(path);
  try{
    const stats=statSync(sngPath,{bigint:true});
    if(!stats.isFile())return {sng_path:sngPath,sng_size:null,sng_mtime_ns:null};
    return {
      sng_path:sngPath,
      sng_size:Number(stats.size),
      sng_mtime_ns:fileMtimeNs(stats),
    };
  }catch{
    return {sng_path:sngPath,sng_size:null,sng_mtime_ns:null};
  }
}

export function normalizeSaveKey({save_name,profile_name='',sng_path=''}={}){
  if(typeof save_name!=='string')throw new Error('save_name is required');
  let name=save_name.trim();
  if(!name)throw new Error('save_name must not be empty');
  name=name.replace(/\.sng$/i,'').trim();
  if(!name)throw new Error('save_name must not be empty');
  const profile=typeof profile_name==='string'?profile_name.trim():'';
  const saveKey=profile?`${profile.toLowerCase()}/${name.toLowerCase()}`:name.toLowerCase();
  const hash=createHash('sha256').update(saveKey,'utf8').digest('hex').slice(0,8);
  let slug=saveKey
    .replace(/[/\\:*?"<>|\s]+/g,'_')
    .replace(/[\u0000-\u001f\u007f]/g,'_');
  slug=Array.from(slug).slice(0,48).join('');
  if(!slug)slug='save';
  return {
    save_key:saveKey,
    save_name:name,
    profile_name:profile,
    dir_name:`${slug}--${hash}`,
  };
}

export function scanSaveFiles(saveDir,{onError}={}){
  if(typeof saveDir!=='string'||!saveDir.trim()){onError?.('');return [];}
  const root=resolve(saveDir);
  const rows=[];

  const walk=(directory,profileParts,depth)=>{
    let entries;
    try{
      entries=readdirSync(directory,{withFileTypes:true});
    }catch(error){
      onError?.(profileParts.join('/'),error);
      return;
    }
    for(const entry of entries){
      const fullPath=join(directory,entry.name);
      if(entry.isDirectory())continue;
      if(!entry.isFile()||!/\.sng$/i.test(entry.name))continue;
      let stats;
      try{
        stats=statSync(fullPath,{bigint:true});
      }catch(error){
        onError?.(profileParts.join('/'),error,entry.name.slice(0,-4));
        continue;
      }
      if(!stats.isFile())continue;
      const profileName=profileParts.join('/');
      const saveName=entry.name.slice(0,-4);
      let identity;
      try{
        identity=normalizeSaveKey({save_name:saveName,profile_name:profileName,sng_path:fullPath});
      }catch{
        continue;
      }
      const mtimeNs=integerNs(fileMtimeNs(stats));
      rows.push({
        save_key:identity.save_key,
        save_name:identity.save_name,
        profile_name:identity.profile_name,
        sng_path:fullPath,
        sng_size:Number(stats.size),
        sng_mtime_ns:mtimeNs,
        modified_at_utc:new Date(Math.floor(mtimeNs/1e6)).toISOString(),
      });
    }
    // saveDir is depth 0, a profile directory is depth 1, and a save inside it
    // is depth 2. Anything deeper is deliberately outside the supported scan.
    if(depth<1){
      for(const entry of entries){
        if(entry.isDirectory())
          walk(join(directory,entry.name),[entry.name],depth+1);
      }
    }
  };

  walk(root,[],0);
  rows.sort((left,right)=>
    (Number(right.sng_mtime_ns)||0)-(Number(left.sng_mtime_ns)||0)||
    left.save_key.localeCompare(right.save_key));
  return rows;
}

export function detectNewOrUpdatedSave(beforeList,afterList,options={}){
  const profileName=typeof options==='string'?options:
    (isObject(options)?
      (options.profile_name??options.profileName??options.requestedProfile??options.profile):'');
  const requestedProfile=normalizedProfile(profileName);
  const beforeAvailable=Array.isArray(beforeList);
  const before=new Map();
  for(const row of beforeAvailable?beforeList:[]){
    if(isObject(row)&&typeof row.save_key==='string')before.set(row.save_key,row);
  }
  const changed=[];
  for(const row of Array.isArray(afterList)?afterList:[]){
    if(!isObject(row)||typeof row.save_key!=='string')continue;
    if(requestedProfile&&normalizedProfile(row.profile_name)!==requestedProfile)continue;
    const previous=before.get(row.save_key);
    if(!previous||numeric(previous.sng_size)!==numeric(row.sng_size)||
      numeric(previous.sng_mtime_ns)!==numeric(row.sng_mtime_ns))changed.push(row);
  }
  if(!changed.length)return null;
  changed.sort((left,right)=>
    (Number(right.sng_mtime_ns)||0)-(Number(left.sng_mtime_ns)||0)||
    left.save_key.localeCompare(right.save_key));
  if(requestedProfile)return changed[0];

  // Without a requested profile, identically named saves in different
  // profiles are ambiguous. The caller must scope the lookup rather than
  // silently binding whichever profile happens to be newest.
  const profilesByName=new Map();
  for(const row of Array.isArray(afterList)?afterList:[]){
    if(!isObject(row))continue;
    const name=bareSaveName(row.save_name);
    if(!name)continue;
    if(!profilesByName.has(name))profilesByName.set(name,new Set());
    profilesByName.get(name).add(normalizedProfile(row.profile_name));
  }
  const candidate=changed[0];
  const candidateName=bareSaveName(candidate.save_name);
  if(candidateName&&(profilesByName.get(candidateName)?.size??0)>1)return null;

  // A null before scan means every row is "new". If more than one profile is
  // present there is no safe way to tell which save event the caller meant.
  if(!beforeAvailable){
    const profiles=new Set(changed.map(row=>normalizedProfile(row.profile_name)));
    if(profiles.size>1)return null;
  }
  return candidate;
}

export class SaveContextStore{
  constructor({baseDir,now=()=>new Date()}={}){
    if(baseDir!==undefined&&(typeof baseDir!=='string'||!baseDir.trim()))throw new Error('baseDir is required');
    if(typeof now!=='function')throw new Error('now must be a function');
    this.baseDir=resolve(baseDir??defaultSaveContextRoot());
    if(baseDir===undefined)seedSaveContextRoot({sourceDir:LEGACY_PACKAGED_SAVE_CONTEXT_DIR,baseDir:this.baseDir});
    this._clock=now;
  }

  _nowIso(){
    const value=this._clock();
    let iso=null;
    if(value instanceof Date){
      if(!Number.isNaN(value.getTime()))iso=value.toISOString();
    }else if(typeof value==='number'){
      const date=new Date(value);
      if(!Number.isNaN(date.getTime()))iso=date.toISOString();
    }else{
      iso=isoFrom(value);
    }
    if(!iso)throw new Error('clock must return a valid timestamp');
    return iso;
  }

  _indexPath(){
    return join(this.baseDir,'index.json');
  }

  _readIndex(){
    const file=this._indexPath();
    if(!existsSync(file))return {version:1,saves:{}};
    const index=readJsonFile(file,'save context index');
    if(index.version!==1||!isObject(index.saves))
      throw new Error('save context index has an unsupported shape');
    return index;
  }

  _writeIndex(index){
    atomicWriteJson(this._indexPath(),{version:1,saves:index.saves});
  }

  _entry(entry,{withDirectory=false}={}){
    const copy={...entry};
    if(typeof copy.mission_summary==='string')
      copy.mission_summary=sanitizeMissionSummary(copy.mission_summary);
    if(withDirectory)copy.bundle_dir=join(this.baseDir,entry.dir_name);
    return copy;
  }

  _bundleDirectory(entry){
    if(!isObject(entry)||typeof entry.dir_name!=='string'||!entry.dir_name)return null;
    const directory=resolve(this.baseDir,entry.dir_name);
    // A bundle is always a strict descendant. Equality would make baseDir
    // itself deletable when a tampered index contains dir_name ".".
    return insideDirectory(this.baseDir,directory)&&directory!==this.baseDir?directory:null;
  }

  _saveSnapshots(bundleDir,snapshotFiles){
    const snapshotsDir=join(bundleDir,'snapshots');
    const recorded={};
    if(!isObject(snapshotFiles))return recorded;
    for(const [key,source] of Object.entries(snapshotFiles)){
      if(typeof source!=='string'||!source.trim())continue;
      let stats;
      try{
        stats=statSync(source);
      }catch{
        continue;
      }
      if(!stats.isFile())continue;
      const fileName=snapshotFileName(key);
      if(!fileName)continue;
      const destination=join(snapshotsDir,fileName);
      // A real database (or a database with live sidecars) is captured through
      // SQLite itself so committed WAL rows are included. Synthetic byte
      // fixtures without a header or sidecar stay byte-for-byte copies.
      const sqliteSource=hasSqliteHeader(sqliteHeader(source))||
        nonEmptySidecars(source).length>0;
      try{
        if(sqliteSource)snapshotSqlite(source,destination);
        else atomicCopyFile(source,destination);
      }catch(error){
        if(error?.code==='ENOENT')continue;
        throw error;
      }
      recorded[key]=`snapshots/${fileName}`;
    }
    return recorded;
  }

  _autoLastDir(){
    return join(this.baseDir,'_auto_last');
  }

  _autoLastMetaFile(){
    return join(this._autoLastDir(),'meta.json');
  }

  _readAutoLastMeta(){
    const file=this._autoLastMetaFile();
    if(!existsSync(file))return null;
    return readJsonFile(file,'auto save context meta');
  }

  _snapshotWarnings(snapshotFiles){
    const warnings=[];
    if(!isObject(snapshotFiles))return warnings;
    // SQLite sidecar files are siblings of the database. Only their presence
    // and size are recorded; the host path never leaves the store.
    for(const [key,source] of Object.entries(snapshotFiles)){
      if(typeof source!=='string'||!source.trim()||!snapshotFileName(key))continue;
      let stats;
      try{
        stats=statSync(source);
      }catch{
        continue;
      }
      if(!stats.isFile())continue;
      for(const sidecar of ['wal','journal']){
        let sidecarStats;
        try{
          sidecarStats=statSync(`${source}-${sidecar}`);
        }catch{
          continue;
        }
        if(!sidecarStats.isFile()||sidecarStats.size<=0)continue;
        warnings.push({snapshot_key:String(key),sidecar,size:Number(sidecarStats.size)});
      }
    }
    return warnings;
  }

  _hasValidSnapshotInput(snapshotFiles){
    if(!isObject(snapshotFiles))return false;
    for(const [key,source] of Object.entries(snapshotFiles)){
      if(typeof source!=='string'||!source.trim()||!snapshotFileName(key))continue;
      try{
        if(statSync(source).isFile())return true;
      }catch{}
    }
    return false;
  }

  _hasAutoContext({briefing,missionSummary,playerChat,roleComms,snapshotFiles}){
    const briefingText=typeof briefing?.briefing_text==='string'?briefing.briefing_text:'';
    const objectivesText=typeof briefing?.objectives_text==='string'?briefing.objectives_text:'';
    const inGame=Array.isArray(briefing?.in_game_objectives)?briefing.in_game_objectives:[];
    if(briefingText.trim()||objectivesText.trim()||inGame.length)return true;
    if(typeof missionSummary==='string'&&missionSummary.trim())return true;
    return playerChat.length>0||roleComms.length>0||this._hasValidSnapshotInput(snapshotFiles);
  }

  saveAutoLast({
    reason=null,outcome=null,worker_closed=false,episode_id=null,run_root=null,
    briefing=null,objectives=null,in_game_objectives=undefined,
    player_chat=[],role_comms=[],mission_summary=null,snapshot_files={},ended_at_utc=null,
  }={}){
    const normalizedBriefing=normalizeBriefingValues({briefing,objectives,in_game_objectives});
    const playerChat=normalizeMessages(player_chat,PLAYER_CHAT_LIMIT);
    const roleComms=normalizeMessages(role_comms,ROLE_COMM_LIMIT);
    const rawMissionSummary=typeof mission_summary==='string'?mission_summary:null;
    const missionSummary=sanitizeMissionSummary(rawMissionSummary)??(rawMissionSummary?.trim()?
      normalizedBriefing.objectives_text||null:null);

    // Both guards run before any filesystem mutation so a skipped call can
    // never disturb the rolling _auto_last slot.
    if(!this._hasAutoContext({
      briefing:normalizedBriefing,missionSummary,playerChat,roleComms,snapshotFiles:snapshot_files,
    }))return {status:'skipped',reason:'empty_episode_context'};

    const episodeId=trimmedOrNull(episode_id);
    const workerClosed=worker_closed===true;
    const existing=this._readAutoLastMeta();
    if(existing&&episodeId&&existing.episode_id===episodeId&&
      existing.worker_closed===true&&!workerClosed)
      return {status:'skipped',reason:'already_captured_closed'};

    const autoDir=this._autoLastDir();
    const now=this._nowIso();
    const endedAt=isoFrom(ended_at_utc)??now;
    const snapshotWarnings=this._snapshotWarnings(snapshot_files);
    // Build the whole capture in a sibling directory. The previous rolling
    // slot stays readable and untouched until every staged file is complete.
    const stagingDir=stagingPathFor(autoDir);
    mkdirSync(stagingDir,{recursive:true});
    try{
      const snapshots=this._saveSnapshots(stagingDir,snapshot_files);
      const meta={
        version:1,
        episode_id:episodeId,
        reason:trimmedOrNull(reason),
        outcome:outcomeValue(outcome),
        worker_closed:workerClosed,
        run_root:trimmedOrNull(run_root),
        mission_summary:missionSummary,
        ended_at_utc:endedAt,
        updated_at_utc:now,
        snapshot_files:snapshots,
        snapshot_warnings:snapshotWarnings,
        // A fresh capture is unbound until bindAutoLastToSave attaches it to a
        // real .sng file.
        bound_save_key:null,
        bound_at_utc:null,
      };
      atomicWriteJson(join(stagingDir,'briefing.json'),normalizedBriefing);
      atomicWriteJson(join(stagingDir,'dialogue.json'),{
        player_chat:playerChat,
        role_comms:roleComms,
      });
      // meta.json is written last inside the staging directory: readers never
      // observe a summary that claims a capture whose other files are absent.
      atomicWriteJson(join(stagingDir,'meta.json'),meta);
      atomicSwapDirectory(stagingDir,autoDir);
    }finally{
      try{rmSync(stagingDir,{recursive:true,force:true});}catch{}
    }
    return {status:'saved',...this.getAutoLastSummary()};
  }

  getAutoLastSummary(){
    const autoDir=this._autoLastDir();
    const metaFile=this._autoLastMetaFile();
    if(!existsSync(metaFile))return null;
    const meta=readJsonFile(metaFile,'auto save context meta');
    const snapshotNames=this._snapshotNames(autoDir,meta);
    const snapshotWarnings=[];
    if(Array.isArray(meta.snapshot_warnings)){
      for(const value of meta.snapshot_warnings){
        const warning=normalizeSnapshotWarning(value);
        if(warning)snapshotWarnings.push(warning);
      }
    }
    // Deliberately an allowlist: run_root, the auto directory, snapshot source
    // paths and any other internal path must never cross this boundary.
    return {
      exists:true,
      episode_id:asNonEmptyString(meta.episode_id),
      reason:asNonEmptyString(meta.reason),
      outcome:outcomeValue(meta.outcome),
      worker_closed:meta.worker_closed===true,
      ended_at_utc:isoFrom(meta.ended_at_utc),
      updated_at_utc:isoFrom(meta.updated_at_utc),
      snapshot_count:snapshotNames.length,
      snapshot_names:snapshotNames,
      snapshot_warnings:snapshotWarnings,
      mission_summary:sanitizeMissionSummary(meta.mission_summary),
      briefing_preview:this._readBriefingPreview(autoDir),
      bound_save_key:asNonEmptyString(meta.bound_save_key),
      bound_at_utc:isoFrom(meta.bound_at_utc),
    };
  }

  saveBundle({
    save_name,profile_name='',sng_path='',sng_size=null,sng_mtime_ns=null,
    episode_id=null,run_root=null,briefing=null,objectives=null,in_game_objectives=undefined,
    player_chat=[],role_comms=[],mission_summary=null,snapshot_files={},saved_at_utc=null,
  }){
    const identity=normalizeSaveKey({save_name,profile_name,sng_path});
    const bundleDir=join(this.baseDir,identity.dir_name);

    const now=this._nowIso();
    const savedAt=isoFrom(saved_at_utc)??now;
    const normalizedSngPath=typeof sng_path==='string'&&sng_path.trim()?resolve(sng_path):null;
    const normalizedSngSize=integerNs(sng_size);
    const normalizedSngMtime=integerNs(sng_mtime_ns);
    const normalizedBriefing=normalizeBriefingValues({briefing,objectives,in_game_objectives});
    const rawMissionSummary=typeof mission_summary==='string'?mission_summary:null;
    const normalizedMissionSummary=sanitizeMissionSummary(rawMissionSummary)??(rawMissionSummary?.trim()?
      normalizedBriefing.objectives_text||null:null);
    const dialogue={
      player_chat:normalizeMessages(player_chat,PLAYER_CHAT_LIMIT),
      role_comms:normalizeMessages(role_comms,ROLE_COMM_LIMIT),
    };
    const snapshotWarnings=this._snapshotWarnings(snapshot_files);
    // The replacement bundle is assembled off to the side and swapped in only
    // after snapshots, briefing and dialogue are complete. A failed snapshot
    // therefore leaves the previous bundle (including its snapshots) intact.
    const stagingDir=stagingPathFor(bundleDir);
    mkdirSync(stagingDir,{recursive:true});
    let meta;
    try{
      const normalizedSnapshots=this._saveSnapshots(stagingDir,snapshot_files);
      meta={
        version:1,
        save_key:identity.save_key,
        save_name:identity.save_name,
        profile_name:identity.profile_name,
        dir_name:identity.dir_name,
        sng_path:normalizedSngPath,
        sng_size:normalizedSngSize,
        sng_mtime_ns:normalizedSngMtime,
        fingerprint:{
          sng_size:normalizedSngSize,
          sng_mtime_ns:normalizedSngMtime,
        },
        episode_id:asNonEmptyString(episode_id),
        run_root:asNonEmptyString(run_root),
        mission_summary:normalizedMissionSummary,
        saved_at_utc:savedAt,
        updated_at_utc:now,
        snapshot_files:normalizedSnapshots,
        snapshot_warnings:snapshotWarnings,
      };
      atomicWriteJson(join(stagingDir,'briefing.json'),normalizedBriefing);
      atomicWriteJson(join(stagingDir,'dialogue.json'),dialogue);
      atomicWriteJson(join(stagingDir,'meta.json'),meta);
      atomicSwapDirectory(stagingDir,bundleDir);
    }finally{
      try{rmSync(stagingDir,{recursive:true,force:true});}catch{}
    }

    const summary={
      save_key:identity.save_key,
      save_name:identity.save_name,
      profile_name:identity.profile_name,
      dir_name:identity.dir_name,
      sng_path:normalizedSngPath,
      sng_size:normalizedSngSize,
      sng_mtime_ns:normalizedSngMtime,
      episode_id:meta.episode_id,
      run_root:meta.run_root,
      mission_summary:meta.mission_summary,
      saved_at_utc:savedAt,
      updated_at_utc:now,
      snapshot_count:Object.keys(meta.snapshot_files).length,
      snapshot_warnings:snapshotWarnings,
    };
    const index=this._readIndex();
    index.saves[identity.save_key]=summary;
    this._writeIndex(index);
    return {...summary,bundle_dir:bundleDir};
  }

  findBundle(query){
    const input=normalizeSaveQuery(query);
    const index=this._readIndex();
    const entries=Object.values(index.saves).filter(isObject);
    const requestedProfile=normalizedProfile(input.profile_name);

    const requestedKey=typeof input.save_key==='string'&&input.save_key.trim()?
      input.save_key.trim().toLowerCase():null;
    if(requestedKey){
      const stored=Object.hasOwn(index.saves,requestedKey)?index.saves[requestedKey]:null;
      // An explicit profile must never resolve to another profile's key.
      if(isObject(stored)&&
        (!requestedProfile||normalizedProfile(stored.profile_name)===requestedProfile))
        return this._entry(stored,{withDirectory:true});
      if(requestedProfile&&!requestedKey.includes('/')){
        const scopedKey=`${requestedProfile}/${requestedKey}`;
        const scoped=Object.hasOwn(index.saves,scopedKey)?index.saves[scopedKey]:null;
        if(isObject(scoped))return this._entry(scoped,{withDirectory:true});
      }
    }

    const requestedPath=normalizedPathForComparison(input.sng_path);
    if(requestedPath){
      let matches=entries.filter(entry=>normalizedPathForComparison(entry.sng_path)===requestedPath);
      if(requestedProfile)
        matches=matches.filter(entry=>normalizedProfile(entry.profile_name)===requestedProfile);
      if(matches.length){
        matches.sort((left,right)=>
          String(right.updated_at_utc??'').localeCompare(String(left.updated_at_utc??'')));
        return this._entry(matches[0],{withDirectory:true});
      }
    }

    const requestedName=bareSaveName(input.save_name);
    if(!requestedName)return null;
    let matches=entries.filter(entry=>normalizeStoredSaveName(entry.save_name)===requestedName);
    if(requestedProfile)matches=matches.filter(entry=>normalizedProfile(entry.profile_name)===requestedProfile);
    if(!matches.length)return null;
    if(matches.length===1)return this._entry(matches[0],{withDirectory:true});

    const profiles=new Set(matches.map(entry=>normalizedProfile(entry.profile_name)));
    if(requestedProfile||profiles.size===1){
      matches.sort((left,right)=>
        String(right.updated_at_utc??'').localeCompare(String(left.updated_at_utc??'')));
      return this._entry(matches[0],{withDirectory:true});
    }
    matches.sort((left,right)=>String(left.save_key).localeCompare(String(right.save_key)));
    return {
      ambiguous:true,
      matches:matches.map(entry=>this._entry(entry)),
    };
  }

  _fingerprintMatched(entry,meta){
    const storedPath=typeof meta.sng_path==='string'&&meta.sng_path.trim()?
      meta.sng_path:entry.sng_path;
    if(typeof storedPath!=='string'||!storedPath.trim())return 'unknown';
    let stats;
    try{
      stats=statSync(resolve(storedPath),{bigint:true});
      if(!stats.isFile())return false;
    }catch{
      return false;
    }
    const storedSize=numeric(meta.sng_size??meta.fingerprint?.sng_size??entry.sng_size);
    const storedMtime=numeric(meta.sng_mtime_ns??meta.fingerprint?.sng_mtime_ns??entry.sng_mtime_ns);
    if(storedSize===null||storedMtime===null)return 'unknown';
    return Number(stats.size)===storedSize&&fileMtimeNs(stats)===storedMtime;
  }

  _sngFileExists(value){
    if(typeof value!=='string'||!value.trim())return false;
    try{return statSync(resolve(value)).isFile();}catch{return false;}
  }

  _scannedMatch(entry,scanned){
    if(!Array.isArray(scanned)||!scanned.length)return null;
    const requestedPath=normalizedPathForComparison(entry.sng_path);
    if(requestedPath){
      for(const row of scanned){
        if(normalizedPathForComparison(row.sng_path)===requestedPath)return row;
      }
    }
    const requestedName=normalizeStoredSaveName(entry.save_name);
    if(!requestedName)return null;
    const requestedProfile=normalizedProfile(entry.profile_name);
    for(const row of scanned){
      if(normalizeStoredSaveName(row.save_name)===requestedName&&
        normalizedProfile(row.profile_name)===requestedProfile)return row;
    }
    return null;
  }

  _readBundleMeta(bundleDir){
    if(!bundleDir)return {};
    try{return readJsonFile(join(bundleDir,'meta.json'),'save bundle meta');}catch{return {};}
  }

  _readBriefingPreview(bundleDir){
    if(!bundleDir)return '';
    let briefing;
    try{
      briefing=readJsonFile(join(bundleDir,'briefing.json'),'save bundle briefing');
    }catch{
      return '';
    }
    const normalized=normalizeBriefingValues({briefing});
    return Array.from((normalized.briefing_text||normalized.objectives_text).trim())
      .slice(0,400).join('');
  }

  _snapshotNames(bundleDir,meta){
    if(!bundleDir)return [];
    let resolved={};
    try{resolved=this._resolvedSnapshots(bundleDir,meta);}catch{return [];}
    return Object.entries(resolved)
      .filter(([,absolute])=>typeof absolute==='string'&&absolute.toLowerCase().endsWith('.sqlite3'))
      .map(([key])=>key)
      .sort();
  }

  _resolvedSnapshots(bundleDir,meta){
    const snapshotsDir=join(bundleDir,'snapshots');
    const resolved={};
    const known=new Set();
    if(isObject(meta.snapshot_files)){
      for(const [key,relative] of Object.entries(meta.snapshot_files)){
        if(typeof relative!=='string'||!relative.trim())continue;
        const absolute=resolve(bundleDir,relative);
        if(!insideDirectory(snapshotsDir,absolute))continue;
        try{
          if(!statSync(absolute).isFile())continue;
        }catch{
          continue;
        }
        resolved[key]=absolute;
        known.add(absolute);
      }
    }
    if(existsSync(snapshotsDir)){
      let entries=[];
      try{entries=readdirSync(snapshotsDir,{withFileTypes:true});}catch{}
      for(const entry of entries){
        if(!entry.isFile()||!entry.name.toLowerCase().endsWith('.sqlite3'))continue;
        const absolute=join(snapshotsDir,entry.name);
        if(known.has(absolute))continue;
        resolved[entry.name.slice(0,-'.sqlite3'.length)]=absolute;
        known.add(absolute);
      }
    }
    return resolved;
  }

  loadBundle(query){
    const found=this.findBundle(query);
    if(!found)return null;
    if(found.ambiguous)return {status:'ambiguous',matches:found.matches};
    const bundleDir=found.bundle_dir??this._bundleDirectory(found);
    if(!bundleDir)throw new Error('save bundle directory is invalid');
    const meta=readJsonFile(join(bundleDir,'meta.json'),'save bundle meta');
    const briefing=readJsonFile(join(bundleDir,'briefing.json'),'save bundle briefing');
    const dialogue=readJsonFile(join(bundleDir,'dialogue.json'),'save bundle dialogue');
    const snapshots=this._resolvedSnapshots(bundleDir,meta);
    const fingerprintMatched=this._fingerprintMatched(found,meta);
    const sngPath=typeof meta.sng_path==='string'?meta.sng_path:
      (typeof found.sng_path==='string'?found.sng_path:null);
    const playerChat=Array.isArray(dialogue.player_chat)?dialogue.player_chat:[];
    const roleComms=Array.isArray(dialogue.role_comms)?dialogue.role_comms:[];
    const normalizedBriefing=normalizeBriefingValues({briefing});
    const rawMissionSummary=meta.mission_summary??found.mission_summary??null;
    const missionSummary=sanitizeMissionSummary(rawMissionSummary)??(
      typeof rawMissionSummary==='string'&&rawMissionSummary.trim()?
        normalizedBriefing.objectives_text||null:null);
    return {
      save_key:meta.save_key??found.save_key,
      save_name:meta.save_name??found.save_name,
      profile_name:meta.profile_name??found.profile_name??'',
      dir_name:meta.dir_name??found.dir_name,
      bundle_dir:bundleDir,
      sng_path:sngPath,
      sng_size:meta.sng_size??found.sng_size??null,
      sng_mtime_ns:meta.sng_mtime_ns??found.sng_mtime_ns??null,
      episode_id:meta.episode_id??found.episode_id??null,
      run_root:meta.run_root??found.run_root??null,
      mission_summary:missionSummary,
      saved_at_utc:meta.saved_at_utc??found.saved_at_utc??null,
      updated_at_utc:meta.updated_at_utc??found.updated_at_utc??null,
      fingerprint_matched:fingerprintMatched,
      meta,
      briefing,
      dialogue,
      briefing_text:normalizedBriefing.briefing_text,
      objectives_text:normalizedBriefing.objectives_text,
      in_game_objectives:normalizedBriefing.in_game_objectives,
      player_chat:playerChat,
      role_comms:roleComms,
      snapshots,
      snapshot_files:snapshots,
    };
  }

  listBundles({limit=50,offset=0,query=''}={}){
    if(!Number.isSafeInteger(limit)||limit<0)throw new Error('limit must be a non-negative integer');
    if(!Number.isSafeInteger(offset)||offset<0)throw new Error('offset must be a non-negative integer');
    const filter=typeof query==='string'?query.trim().toLowerCase():'';
    const all=Object.values(this._readIndex().saves).filter(isObject);
    const filtered=filter?all.filter(entry=>{
      for(const value of [entry.save_name,entry.profile_name,entry.mission_summary]){
        if(typeof value==='string'&&value.toLowerCase().includes(filter))return true;
      }
      return false;
    }):all.slice();
    filtered.sort((left,right)=>
      String(right.updated_at_utc??'').localeCompare(String(left.updated_at_utc??''))||
      String(right.saved_at_utc??'').localeCompare(String(left.saved_at_utc??''))||
      String(left.save_key??'').localeCompare(String(right.save_key??'')));
    const entries=filtered.slice(offset,offset+limit).map(entry=>this._entry(entry));
    return {total:filtered.length,entries,has_more:offset+entries.length<filtered.length};
  }

  listManagedBundles({saveDir=null,limit=200,offset=0,query=''}={}){
    const listed=this.listBundles({limit,offset,query});
    let scanned=[];
    if(typeof saveDir==='string'&&saveDir.trim()){
      try{scanned=scanSaveFiles(saveDir);}catch{scanned=[];}
    }
    const entries=listed.entries.map(entry=>{
      // Bundle directories may be invalid after an index tamper. Listing is a
      // read surface and degrades to empty derived fields instead of throwing.
      const bundleDir=this._bundleDirectory(entry);
      const meta=bundleDir?this._readBundleMeta(bundleDir):{};
      const scannedMatch=this._scannedMatch(entry,scanned);
      const sngExists=this._sngFileExists(entry.sng_path)||!!scannedMatch;
      const snapshotNames=this._snapshotNames(bundleDir,meta);
      return {
        ...entry,
        sng_exists:sngExists,
        fingerprint_matched:sngExists?this._fingerprintMatched(entry,meta):false,
        briefing_preview:this._readBriefingPreview(bundleDir),
        snapshot_names:snapshotNames,
        snapshot_count:snapshotNames.length,
      };
    });
    return {total:listed.total,has_more:listed.has_more,entries};
  }

  listManagedSaveFiles({saveDir=null,limit=200,offset=0,query=''}={}){
    if(!Number.isSafeInteger(limit)||limit<0)throw new Error('limit must be a non-negative integer');
    if(!Number.isSafeInteger(offset)||offset<0)throw new Error('offset must be a non-negative integer');
    const filter=typeof query==='string'?query.trim().toLowerCase():'';
    const index=this._readIndex();
    const scanned=typeof saveDir==='string'&&saveDir.trim()?scanSaveFiles(saveDir):[];
    const rows=scanned.map(row=>{
      const entry=Object.hasOwn(index.saves,row.save_key)&&isObject(index.saves[row.save_key])?
        index.saves[row.save_key]:null;
      const bundleDir=entry?this._bundleDirectory(entry):null;
      const meta=bundleDir?this._readBundleMeta(bundleDir):{};
      let fingerprintMatched=false;
      if(entry){
        const storedSize=numeric(meta.sng_size??meta.fingerprint?.sng_size??entry.sng_size);
        const storedMtime=numeric(meta.sng_mtime_ns??meta.fingerprint?.sng_mtime_ns??entry.sng_mtime_ns);
        fingerprintMatched=storedSize===null||storedMtime===null?'unknown':
          (numeric(row.sng_size)===storedSize&&numeric(row.sng_mtime_ns)===storedMtime);
      }
      // scanSaveFiles emits host paths; only this explicit allowlist crosses
      // the store boundary.
      return {
        save_key:row.save_key,
        save_name:row.save_name,
        profile_name:row.profile_name,
        sng_size:row.sng_size,
        modified_at_utc:row.modified_at_utc,
        has_context_bundle:!!entry,
        fingerprint_matched:fingerprintMatched,
      };
    });
    const filtered=filter?rows.filter(row=>{
      for(const value of [row.save_name,row.profile_name,row.save_key]){
        if(typeof value==='string'&&value.toLowerCase().includes(filter))return true;
      }
      return false;
    }):rows;
    const entries=filtered.slice(offset,offset+limit);
    const hasMore=offset+entries.length<filtered.length;
    return {
      total:filtered.length,
      offset,
      limit,
      has_more:hasMore,
      next_offset:hasMore?offset+entries.length:null,
      entries,
    };
  }

  deleteBundle(saveKey){
    const key=normalizedDeleteKey(saveKey);
    const index=this._readIndex();
    // Own-key lookup only: inherited names such as "__proto__" are not rows.
    const entry=Object.hasOwn(index.saves,key)?index.saves[key]:undefined;
    if(!isObject(entry))return {status:'not_found',deleted:false,save_key:key};
    // The index only supplies a directory name; containment is re-checked here
    // so a tampered row can never delete anything outside this.baseDir.
    const bundleDir=this._bundleDirectory(entry);
    if(!bundleDir)throw new Error('save bundle directory is invalid');
    rmSync(bundleDir,{recursive:true,force:true});
    delete index.saves[key];
    this._writeIndex(index);
    return {
      status:'deleted',
      deleted:true,
      save_key:key,
      save_name:entry.save_name??null,
      profile_name:entry.profile_name??'',
    };
  }

  bindAutoLastToSave({save_key,saveDir=null}={}){
    let key;
    try{
      key=normalizedDeleteKey(save_key);
    }catch{
      throw new Error('invalid save_key');
    }
    const autoMeta=this._readAutoLastMeta();
    if(!autoMeta)return {status:'not_found',reason:'no_auto_save_context'};

    const scanned=typeof saveDir==='string'&&saveDir.trim()?scanSaveFiles(saveDir):[];
    const row=scanned.find(entry=>entry.save_key===key)??null;
    if(!row)return {status:'not_found',reason:'save_file_not_found'};

    const autoDir=this._autoLastDir();
    // A summary/meta can outlive its detail files if a prior write was torn.
    // Binding still proceeds with whatever context is readable.
    let briefing={},dialogue={};
    try{briefing=readJsonFile(join(autoDir,'briefing.json'),'auto save context briefing');}catch{}
    try{dialogue=readJsonFile(join(autoDir,'dialogue.json'),'auto save context dialogue');}catch{}
    const snapshotFiles=this._resolvedSnapshots(autoDir,autoMeta);
    const overwroteExisting=Object.hasOwn(this._readIndex().saves,key);
    const saved=this.saveBundle({
      save_name:row.save_name,
      profile_name:row.profile_name,
      sng_path:row.sng_path,
      sng_size:row.sng_size,
      sng_mtime_ns:row.sng_mtime_ns,
      episode_id:autoMeta.episode_id??null,
      run_root:autoMeta.run_root??null,
      briefing,
      player_chat:Array.isArray(dialogue.player_chat)?dialogue.player_chat:[],
      role_comms:Array.isArray(dialogue.role_comms)?dialogue.role_comms:[],
      mission_summary:autoMeta.mission_summary??null,
      snapshot_files:snapshotFiles,
    });

    const boundAt=typeof saved.updated_at_utc==='string'?saved.updated_at_utc:this._nowIso();
    atomicWriteJson(this._autoLastMetaFile(),{
      ...autoMeta,
      mission_summary:sanitizeMissionSummary(autoMeta.mission_summary)??saved.mission_summary??null,
      bound_save_key:typeof saved.save_key==='string'?saved.save_key:key,
      bound_at_utc:boundAt,
    });

    let bundleMeta={};
    if(typeof saved.bundle_dir==='string'){
      try{bundleMeta=readJsonFile(join(saved.bundle_dir,'meta.json'),'save bundle meta');}catch{}
    }
    const snapshotNames=typeof saved.bundle_dir==='string'?
      this._snapshotNames(saved.bundle_dir,bundleMeta):Object.keys(snapshotFiles).sort();
    let briefingPreview=typeof saved.bundle_dir==='string'?
      this._readBriefingPreview(saved.bundle_dir):'';
    if(!briefingPreview){
      const fallback=normalizeBriefingValues({briefing});
      briefingPreview=Array.from((fallback.briefing_text||fallback.objectives_text).trim())
        .slice(0,400).join('');
    }
    // Explicit allowlist again: saveBundle's result contains bundle_dir and
    // sng_path, which must not leave the store.
    return {
      status:'bound',
      overwrote_existing:overwroteExisting,
      save_key:typeof saved.save_key==='string'?saved.save_key:key,
      save_name:typeof saved.save_name==='string'?saved.save_name:row.save_name,
      profile_name:typeof saved.profile_name==='string'?saved.profile_name:row.profile_name,
      saved_at_utc:typeof saved.saved_at_utc==='string'?saved.saved_at_utc:null,
      updated_at_utc:typeof saved.updated_at_utc==='string'?saved.updated_at_utc:boundAt,
      snapshot_count:snapshotNames.length,
      snapshot_names:snapshotNames,
      mission_summary:typeof saved.mission_summary==='string'?saved.mission_summary:null,
      briefing_preview:briefingPreview,
      auto_context:this.getAutoLastSummary(),
    };
  }

  formatRoleContext(bundle,role){
    if(!ROLE_SET.has(role))throw new Error(`invalid role: ${role}`);
    if(!isObject(bundle))throw new Error('bundle is required');
    const briefing=isObject(bundle.briefing)?bundle.briefing:{};
    const dialogue=isObject(bundle.dialogue)?bundle.dialogue:{};
    const playerChat=Array.isArray(dialogue.player_chat)?dialogue.player_chat:
      (Array.isArray(bundle.player_chat)?bundle.player_chat:[]);
    const roleComms=Array.isArray(dialogue.role_comms)?dialogue.role_comms:
      (Array.isArray(bundle.role_comms)?bundle.role_comms:[]);
    const rawBriefingText=typeof briefing.briefing_text==='string'?briefing.briefing_text:
      (typeof bundle.briefing_text==='string'?bundle.briefing_text:'');
    const rawObjectivesText=typeof briefing.objectives_text==='string'?briefing.objectives_text:
      (typeof bundle.objectives_text==='string'?bundle.objectives_text:'');
    const rawInGame=Array.isArray(briefing.in_game_objectives)?briefing.in_game_objectives:
      (Array.isArray(bundle.in_game_objectives)?bundle.in_game_objectives:[]);
    const normalized=normalizeBriefingValues({briefing:rawBriefingText,
      objectives:rawObjectivesText,in_game_objectives:rawInGame});
    const briefingText=normalized.briefing_text;
    const objectivesText=normalized.objectives_text;
    const inGame=normalized.in_game_objectives;
    const common={
      type:'restored_save_context',
      role,
      save_name:bundle.save_name??bundle.meta?.save_name??null,
      profile_name:bundle.profile_name??bundle.meta?.profile_name??'',
      saved_at_utc:bundle.saved_at_utc??bundle.meta?.saved_at_utc??null,
      fingerprint_matched:bundle.fingerprint_matched??'unknown',
      restored_from_save:true,
      historical_runtime_tokens_valid:false,
      stale_reference_warning:STALE_REFERENCE_WARNING,
    };

    if(role==='interaction'){
      return {
        ...common,
        briefing_text:briefingText,
        objectives_text:objectivesText,
        in_game_objectives:cloneJson(inGame),
        recent_player_chat:cloneJson(playerChat.slice(-12)),
        recent_interaction_notices:cloneJson(roleComms
          .filter(message=>message?.from==='interaction'||message?.to==='interaction')
          .slice(-10)),
      };
    }
    if(role==='tactics'){
      return {
        ...common,
        briefing_text:briefingText,
        objectives_text:objectivesText,
        in_game_objectives:cloneJson(inGame),
        recent_role_comms:cloneJson(roleComms
          .filter(message=>message?.from==='tactics'||message?.to==='tactics')
          .slice(-16)),
      };
    }

    return {
      ...common,
      objectives_text:objectivesText,
      in_game_objectives:cloneJson(inGame),
      latest_tactical_plan:cloneJson(roleComms
        .filter(message=>message?.from==='tactics'&&message?.to==='operator'&&
          (!message.kind||['plan','info','information','tactical_plan'].includes(message.kind)))
        .slice(-3)),
      latest_operator_status:cloneJson(roleComms
        .filter(message=>message?.from==='operator'&&message?.to==='tactics')
        .slice(-2)),
    };
  }

  importFromSessionLogs({
    save_name,profile_name='',sng_path='',eventsLogPath,communicationLogPath,
    sessionRunRoot=null,episodeId=null,
  }){
    if(typeof save_name!=='string'||!save_name.trim())
      throw new Error('save_name is required');
    const eventRows=readJsonLines(eventsLogPath);
    const communicationRows=readJsonLines(communicationLogPath,{optional:true});
    const requestedEpisode=typeof episodeId==='string'&&episodeId.trim()?episodeId.trim():null;
    const targetEpisode=requestedEpisode??latestEpisode(eventRows)??latestEpisode(communicationRows);
    const filteredEvents=filterRowsForEpisode(eventRows,targetEpisode);
    const filteredCommunications=filterRowsForEpisode(communicationRows,targetEpisode);

    const context=extractEventContext(filteredEvents);
    const playerChat=extractPlayerChat(filteredEvents);
    const roleComms=mergeRoleComms(
      extractRoleComms(filteredCommunications),
      extractRoleComms(filteredEvents),
    );
    const snapshots=findSessionSnapshots(sessionRunRoot);
    const fingerprint=fingerprintFor(sng_path);
    return this.saveBundle({
      save_name,
      profile_name,
      sng_path:fingerprint.sng_path,
      sng_size:fingerprint.sng_size,
      sng_mtime_ns:fingerprint.sng_mtime_ns,
      episode_id:targetEpisode,
      run_root:sessionRunRoot,
      briefing:context.briefing_text,
      objectives:context.objectives_text,
      in_game_objectives:context.in_game_objectives,
      player_chat:playerChat,
      role_comms:roleComms,
      mission_summary:context.mission_summary,
      snapshot_files:snapshots,
    });
  }
}

export default SaveContextStore;

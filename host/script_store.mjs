// Host-owned source storage. Executed in a worker, never in a game or model process.
// The role and directory come only from the host. No script text is ever executed here.
import {randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,realpathSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isMainThread,parentPort,workerData} from 'node:worker_threads';
import {ROLES} from '../shared/protocol.mjs';

const reject=reason=>({status:'rejected',reason,automatic_retry:false});
const text=s=>typeof s==='string'&&s.trim().length>0&&!s.includes('\0')&&s.isWellFormed();
const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
const fields={
  list:['view','query','session_id','cursor','limit'],get:['id'],
  save:['name','source','base_id','description','dependencies'],retire:['id'],
};
function valid(a){
  if(!a||typeof a!=='object'||Array.isArray(a)||!Object.hasOwn(fields,a.operation)||
     typeof a.operation!=='string'||Object.keys(a).some(k=>k!=='operation'&&!fields[a.operation].includes(k)))return false;
  if(a.operation==='get'||a.operation==='retire')return uuid(a.id);
  if(a.operation==='list')return (!Object.hasOwn(a,'view')||['saved','versions','calls'].includes(a.view))&&
    (!Object.hasOwn(a,'limit')||(Number.isSafeInteger(a.limit)&&a.limit>0&&a.limit<=64))&&
    (!Object.hasOwn(a,'cursor')||uuid(a.cursor))&&(!Object.hasOwn(a,'session_id')||uuid(a.session_id))&&
    (!Object.hasOwn(a,'query')||text(a.query));
  return text(a.name)&&text(a.source)&&(!Object.hasOwn(a,'description')||text(a.description))&&
    (!Object.hasOwn(a,'base_id')||uuid(a.base_id))&&(!Object.hasOwn(a,'dependencies')||
    (Array.isArray(a.dependencies)&&a.dependencies.every(uuid)&&new Set(a.dependencies).size===a.dependencies.length));
}

function directory(path){
  mkdirSync(path,{recursive:true});
  const info=lstatSync(path);
  if(!info.isDirectory()||info.isSymbolicLink()||resolve(realpathSync.native(path))!==resolve(path))
    throw new Error('untrusted script directory');
}
function openStore(root,role,isolated){
  if(!isAbsolute(root)||!ROLES.includes(role))throw new Error('missing script scope');
  directory(root);
  const dir=join(root,role);
  directory(dir);
  const file=join(dir,isolated?'isolated-'+isolated+'.sqlite3':'scripts.sqlite3');
  for(const suffix of ['','-wal','-shm','-journal']){
    const stat=lstatSync(file+suffix,{throwIfNoEntry:false});
    if(stat&&(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1))throw new Error('untrusted script file');
  }
  const db=new DatabaseSync(file);
  try{
    db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS sources (key INTEGER PRIMARY KEY, body TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS entries (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, origin TEXT NOT NULL UNIQUE,
        name TEXT, version INTEGER, base_id TEXT UNIQUE REFERENCES entries(id),
        description TEXT, dependencies TEXT NOT NULL, source_key INTEGER NOT NULL REFERENCES sources(key),
        session_id TEXT NOT NULL, episode_id TEXT, model TEXT NOT NULL, effort TEXT, created_at TEXT NOT NULL,
        retired INTEGER NOT NULL DEFAULT 0, UNIQUE(name,version));
      CREATE INDEX IF NOT EXISTS script_sessions ON entries(session_id,seq);
      CREATE TABLE IF NOT EXISTS receipts (
        entry_id TEXT PRIMARY KEY REFERENCES entries(id), detail TEXT NOT NULL, refs TEXT NOT NULL);`);
    return db;
  }catch(error){db.close();throw error;}
}

const columns='e.id,e.name,e.version,e.base_id,e.description,e.dependencies,e.session_id,e.episode_id,e.model,e.effort,e.created_at,e.retired';
const head='NOT EXISTS (SELECT 1 FROM entries child WHERE child.base_id=e.id)';
function format(row){
  return {...row,kind:row.name===null?'call':'script',dependencies:JSON.parse(row.dependencies),retired:!!row.retired};
}
function list(db,{view='saved',query,session_id,cursor,limit=32}){
  const where=[view==='calls'?'e.name IS NULL':'e.name IS NOT NULL'],args=[];
  if(view==='saved')where.push('e.retired=0',head);
  if(session_id){where.push('e.session_id=?');args.push(session_id);}
  if(cursor){
    const anchor=db.prepare('SELECT seq FROM entries WHERE id=?').get(cursor);
    if(!anchor)return reject('invalid_script_cursor');
    where.push('e.seq<?');args.push(anchor.seq);
  }
  if(query){
    where.push('(instr(e.name,?) OR instr(e.description,?) OR instr(s.body,?))');
    args.push(query,query,query);
  }
  const joinSource=query?'JOIN sources s ON s.key=e.source_key':'';
  const rows=db.prepare(`SELECT ${columns} FROM entries e ${joinSource}
    WHERE ${where.join(' AND ')} ORDER BY e.seq DESC LIMIT ?`).all(...args,limit+1);
  const entries=rows.slice(0,limit).map(format);
  return {status:'ok',entries,next_cursor:rows.length>limit?entries.at(-1).id:null};
}
function get(db,id){
  const row=db.prepare(`SELECT ${columns},s.body AS source FROM entries e
    JOIN sources s ON s.key=e.source_key WHERE e.id=?`).get(id);
  return row?{status:'ok',entry:format(row)}:reject('script_not_found');
}

function write(db,ctx,a,call){
  if(a.operation==='retire'){
    const row=db.prepare(`SELECT e.name FROM entries e WHERE e.id=? AND ${head}`).get(a.id);
    if(!row?.name)return reject('script_not_found');
    db.prepare('UPDATE entries SET retired=1 WHERE id=?').run(a.id);
    return {status:'retired',id:a.id};
  }
  const origin=JSON.stringify([ctx.session,ctx.thread,ctx.turn,call?'call':'save',ctx.callId]);
  const prior=db.prepare('SELECT id,version FROM entries WHERE origin=?').get(origin);
  if(prior){
    const {entry}=get(db,prior.id);
    if(entry.source!==a.source||entry.name!==(a.name??null)||entry.base_id!==(a.base_id??null)||
        entry.description!==(a.description??null)||JSON.stringify(entry.dependencies)!==JSON.stringify(a.dependencies??[]))
      return reject('script_call_conflict');
    return {status:'saved',...prior};
  }
  let version=null;
  if(!call){
    const last=db.prepare('SELECT id,version FROM entries WHERE name=? ORDER BY version DESC LIMIT 1').get(a.name);
    if(last?.id!==a.base_id)return reject('script_version_conflict');
    version=(last?.version??0)+1;
    const exists=db.prepare('SELECT name FROM entries WHERE id=?');
    for(const id of a.dependencies??[])if(!exists.get(id)?.name)return reject('script_dependency_not_found');
  }
  // Equal source text has a single backing row across runs and revisions in this role.
  db.prepare('INSERT OR IGNORE INTO sources(body) VALUES(?)').run(a.source);
  const id=randomUUID();
  db.prepare(`INSERT INTO entries(id,origin,name,version,base_id,description,dependencies,
    session_id,episode_id,model,effort,created_at,source_key)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,(SELECT key FROM sources WHERE body=?))`).run(
      id,origin,a.name??null,version,a.base_id??null,a.description??null,JSON.stringify(a.dependencies??[]),
      ctx.session,ctx.episode,ctx.model,ctx.effort,ctx.at,a.source);
  return {status:'saved',id,version};
}

// No paths, author fields, execution flags or role selectors in the public interface.
export class ScriptStore {
  constructor(root){this.root=root;this.dbs=new Map();}
  request(ctx,args,call=false){
    const privateOp=call==='viewer'||call==='receipt';
    if(!ROLES.includes(ctx.role)||!uuid(ctx.session)||!['official_standard','isolated_scope'].includes(ctx.mode)||
       (!privateOp&&(!text(ctx.model)||!text(ctx.thread)||!text(ctx.turn)||!text(ctx.callId))))
      return reject('invalid_script_binding');
    if(!privateOp&&(call?!text(args.source):!valid(args)))return reject('invalid_script_arguments');
    const isolated=ctx.mode==='isolated_scope'?ctx.session:null;
    const key=ctx.role+':'+(isolated??'official');
    if(!this.dbs.has(key))this.dbs.set(key,openStore(this.root,ctx.role,isolated));
    const db=this.dbs.get(key);
    if(call==='viewer'){
      if(!valid(args)||!['get','list'].includes(args.operation))return reject('invalid_script_arguments');
      if(args.operation==='list')return list(db,args);
      const result=get(db,args.id);
      if(result.entry?.kind==='call'){
        const receipt=db.prepare('SELECT detail,refs FROM receipts WHERE entry_id=?').get(args.id);
        if(receipt){
          const {dependencies,op}=JSON.parse(receipt.refs);
          Object.assign(result.entry,{detail:receipt.detail,dependencies,op});
        }
      }
      return result;
    }
    if(call==='receipt'){
      if(!uuid(args.id)||!['completed','failed','yielded','interrupted'].includes(args.detail)||
         !Array.isArray(args.dependencies)||!args.dependencies.every(uuid))return reject('invalid_script_receipt');
      // A yielded call can yield again or finish. A terminal result is final,
      // even when a duplicate or delayed notification reaches this worker.
      const update=db.prepare(`INSERT INTO receipts(entry_id,detail,refs)
        SELECT id,?,? FROM entries WHERE id=? AND session_id=? AND name IS NULL
        ON CONFLICT(entry_id) DO UPDATE SET detail=excluded.detail,refs=excluded.refs
        WHERE receipts.detail='yielded'`)
        .run(args.detail,JSON.stringify({dependencies:args.dependencies,op:args.op}),args.id,ctx.session);
      return update.changes?{status:'recorded'}:reject('stale_script_receipt');
    }
    if(!call&&args.operation==='list')return list(db,args);
    if(!call&&args.operation==='get')return get(db,args.id);
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=write(db,ctx,args,call);
      db.exec('COMMIT');
      return result;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  close(){for(const db of this.dbs.values())db.close();this.dbs.clear();}
}

if(!isMainThread&&workerData?.scriptRoot){
  const store=new ScriptStore(workerData.scriptRoot);
  parentPort.on('message',request=>{
    if(request===null){store.close();parentPort.close();return;}
    const {id,ctx,args,call}=request;
    try{parentPort.postMessage({id,result:store.request(ctx,args,call)});}
    catch{parentPort.postMessage({id,result:{status:'unavailable',reason:'script_store_unavailable',automatic_retry:false}});}
  });
}

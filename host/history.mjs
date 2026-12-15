import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readdir,realpath,rename,unlink} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';

const MARKER='.scapi-history-closed-v1.json';
const UUID='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const SESSION=new RegExp('^'+UUID+'$');
const LOG=new RegExp('^(events|communication)-'+UUID+'\\.jsonl$');
const ROLLOUT=new RegExp('^rollout-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-'+UUID+'\\.jsonl$');
const DATABASE=/^(logs|thread_history|turn_metadata|state)_\d+\.sqlite(?:-shm|-wal|-journal)?$/;
const CAPTURE=/^capture-\d{8}T\d{6}_\d{6}Z\.png$/;
const BRIEFING=/^briefing-\d{8}T\d{6}_\d{6}Z$/;
const FRAME=/^(briefing-manifest\.json|keyframe-\d{4,}-[a-f0-9]{8}\.png|digest-\d{2,}-(slide|sheet-\d{2,}|briefing_objectives|briefing_final)\.png)$/;

// Only visit paths emitted by the respective writers. In particular a private
// CODEX_HOME can contain credentials, helper code and unrelated linked trees.
const tree={dirs:{
  logs:{file:LOG},
  cu_captures:{file:CAPTURE,child:BRIEFING,next:{file:FRAME}},
  'codex-home':{file:DATABASE,dirs:{sessions:{
    child:/^\d{4}$/,next:{child:/^\d\d$/,next:{child:/^\d\d$/,next:{file:ROLLOUT}}},
  }}},
}};

function requireSafe(ok,reason='history_unavailable'){
  if(!ok)throw new Error(reason);
}
function exact(value,fields){
  return value!==null&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype&&
    Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key));
}
function validSettings({enabled,limit_mib}){
  return typeof enabled==='boolean'&&Number.isSafeInteger(limit_mib)&&limit_mib>=1&&limit_mib<=1048576;
}
const identity=s=>[s.dev,s.ino,s.birthtimeNs].join(':');
const stamp=s=>[identity(s),s.ctimeNs,s.mtimeNs,s.size].join(':');
const missing=error=>{if(error.code!=='ENOENT')throw error;return null;};
const safeTotal=n=>{requireSafe(Number.isSafeInteger(n));return n;};

async function checked(path,directory=false){
  const s=await lstat(path,{bigint:true});
  requireSafe(!s.isSymbolicLink()&&(directory?s.isDirectory():s.isFile()&&s.nlink===1n));
  requireSafe(s.ino!==0n&&relative(path,await realpath(path))==='');
  return s;
}
async function localRoot(path,create){
  // Check the existing components before accepting a Windows 8.3 expansion.
  const components=[];
  for(let part=path;dirname(part)!==part;part=dirname(part))components.unshift(part);
  for(const part of components){
    let s=await lstat(part).catch(missing);
    if(!s){
      if(!create)return null;
      await mkdir(part);
      s=await lstat(part);
    }
    requireSafe(s.isDirectory()&&!s.isSymbolicLink());
  }
  return realpath(path);
}
async function smallRecord(path){
  const before=await checked(path).catch(missing);
  if(!before)return null;
  // Both formats have fixed-size fields. Never read an arbitrary log as JSON.
  requireSafe(before.size>0n&&before.size<=1024n);
  const handle=await open(path,'r');
  try{
    requireSafe(stamp(await handle.stat({bigint:true}))===stamp(before));
    const buffer=Buffer.alloc(Number(before.size));
    const {bytesRead}=await handle.read(buffer);
    requireSafe(bytesRead===buffer.length&&stamp(await handle.stat({bigint:true}))===stamp(before));
    return {value:JSON.parse(buffer.toString('utf8')),stat:before};
  }finally{await handle.close();}
}
async function writeNew(path,value){
  const file=await open(path,'wx',0o600);
  try{await file.writeFile(JSON.stringify(value));await file.sync();}
  finally{await file.close();}
}

async function inventory(dir,rules,device,marker,hash,files){
  let bytes=0,count=0;
  for(const name of (await readdir(dir)).sort()){
    const child=rules.dirs&&Object.hasOwn(rules.dirs,name)?rules.dirs[name]:rules.child?.test(name)?rules.next:null;
    if(!child&&!rules.file?.test(name))continue;
    const path=join(dir,name),stat=await checked(path,!!child);
    requireSafe(stat.dev===device);
    if(child){
      hash?.update(name+'='+identity(stat)+'\n');
      const entry=await inventory(path,child,device,marker,hash,files);
      bytes=safeTotal(bytes+entry.bytes);count+=entry.count;
    }else{
      // Files written or replaced after closure are never reclaimed.
      if(marker)requireSafe(stat.birthtimeNs<=marker.mtimeNs&&stat.mtimeNs<=marker.mtimeNs&&stat.ctimeNs<=marker.mtimeNs);
      hash?.update(path+'='+stamp(stat)+'\n');
      files?.push({path,stamp:stamp(stat),size:Number(stat.size)});
      bytes=safeTotal(bytes+Number(stat.size));count++;
    }
  }
  return {bytes,count};
}

async function inspect(base,id,profile,files){
  const dir=join(base,id),session=await checked(dir,true);
  const markerPath=join(dir,MARKER),record=await smallRecord(markerPath);
  if(!record)return null;
  const {value,stat}=record;
  requireSafe(exact(value,['version','profile','id','identity','closed_at'])&&value.version===1&&
    ['public','test'].includes(value.profile)&&
    value.id===id&&value.identity===identity(session)&&stat.dev===session.dev&&
    Number.isSafeInteger(value.closed_at)&&value.closed_at>0);
  if(value.profile!==profile)return null;
  const hash=createHash('sha256').update(stamp(stat));
  const {bytes,count}=await inventory(dir,tree,stat.dev,stat,hash,files);
  if(!count)return null;
  return {id,closed_at:value.closed_at,bytes,digest:hash.digest('hex'),markerPath,markerStamp:stamp(stat)};
}

// The Host owns one store. Only its verified terminal close path may mark the
// unique default runtime. A directory name, process exit or age is never proof.
export class HistoryStore{
  #root;#profile;#preview;
  #tail=Promise.resolve();
  constructor({root,profile}){
    requireSafe(['public','test'].includes(profile)&&typeof root==='string'&&isAbsolute(root)&&
      !/^[/\\]{2}/.test(root)&&dirname(resolve(root))!==resolve(root));
    this.#root=resolve(root);this.#profile=profile;
  }
  #run(operation,create=false){
    const result=this.#tail.then(async()=>operation(await localRoot(this.#root,create))).catch(error=>{
      if(/^history_(unavailable|preview_expired|settings_invalid)$/.test(error.message))throw error;
      throw new Error('history_unavailable');
    });
    this.#tail=result.catch(()=>{});
    return result;
  }
  #settingsPath(root){return join(root,'history-'+this.#profile+'.json');}
  async #settings(root){
    const profile=this.#profile;
    try{
      const record=root&&await smallRecord(this.#settingsPath(root));
      if(!record)return {profile,enabled:profile==='public',limit_mib:1024};
      const value=record.value;
      requireSafe(exact(value,['version','profile','enabled','limit_mib'])&&value.version===1&&
        value.profile===profile&&validSettings(value));
      return {profile,enabled:value.enabled,limit_mib:value.limit_mib};
    }catch{return {profile,enabled:false,limit_mib:1024,warning:'history_settings_invalid'};}
  }
  markClosed(runtimeRoot){
    return this.#run(async root=>{
      requireSafe(root&&typeof runtimeRoot==='string'&&isAbsolute(runtimeRoot));
      const id=basename(runtimeRoot),base=join(root,'prototype');
      requireSafe(SESSION.test(id)&&runtimeRoot===join(this.#root,'prototype',id));
      const parent=await checked(base,true),dir=join(base,id),session=await checked(dir,true);
      requireSafe(parent.dev===session.dev);
      await writeNew(join(dir,MARKER),{version:1,profile:this.#profile,id,identity:identity(session),closed_at:Date.now()});
    });
  }
  async #scan(root,includeProtected=false){
    const settings=await this.#settings(root),items=[];
    let eligible_bytes=0,protectedBytes=0,skipped_count=0,warning=settings.warning;
    // Only explicit UI queries walk active, legacy and other-channel history.
    // This aggregate has no role in deciding what the cleaner may remove.
    const countProtected=async (path,rules)=>{
      try{
        const dir=await checked(path,true).catch(missing);
        if(dir)protectedBytes=safeTotal(protectedBytes+(await inventory(path,rules,dir.dev)).bytes);
      }catch{warning??='history_scan_incomplete';}
    };
    if(root&&includeProtected)await countProtected(join(root,'host-data'),{dirs:{cu_captures:tree.dirs.cu_captures}});
    const base=root&&join(root,'prototype');
    if(base){
      try{
        if(await checked(base,true).catch(missing)){
          for(const id of await readdir(base)){
            if(!SESSION.test(id))continue;
            try{
              const item=await inspect(base,id,this.#profile);
              if(!item){
                skipped_count++;
                if(includeProtected)await countProtected(join(base,id),tree);
                continue;
              }
              eligible_bytes=safeTotal(eligible_bytes+item.bytes);
              items.push(item);
            }catch{
              skipped_count++;warning??='history_scan_incomplete';
              if(includeProtected)await countProtected(join(base,id),tree);
            }
          }
        }
      }catch{warning??='history_scan_incomplete';}
    }
    items.sort((a,b)=>a.closed_at-b.closed_at||a.id.localeCompare(b.id));
    const info={...settings,total_bytes:safeTotal(eligible_bytes+protectedBytes),eligible_bytes,
      eligible_count:items.length,skipped_count,...(warning?{warning}:{})};
    return {info,items,base};
  }
  #signature({info,items}){
    return createHash('sha256').update(JSON.stringify([info.profile,info.enabled,info.limit_mib,
      items.map(item=>[item.id,item.digest])])).digest('hex');
  }
  #issue(scan){
    const preview_token=randomUUID();
    this.#preview={preview_token,signature:this.#signature(scan)};
    return {...scan.info,preview_token};
  }
  status(){return this.#run(async root=>this.#issue(await this.#scan(root,true)));}
  async configure(settings){
    requireSafe(exact(settings,['enabled','limit_mib'])&&validSettings(settings),'history_settings_invalid');
    const value={version:1,profile:this.#profile,...settings};
    return this.#run(async root=>{
      const path=this.#settingsPath(root),temp=path+'.'+randomUUID()+'.tmp';
      await checked(path).catch(missing);
      await writeNew(temp,value);
      try{await rename(temp,path);}
      catch(error){await unlink(temp).catch(()=>{});throw error;}
      return this.#issue(await this.#scan(root,true));
    },true);
  }
  async #remove(root,{info,base,items},automatic){
    let deleted_count=0,deleted_bytes=0;
    try{
      for(const item of items){
        if(automatic){
          if(info.eligible_bytes-deleted_bytes<info.limit_mib*1048576)break;
          const current=await this.#settings(root);
          if(!current.enabled||current.limit_mib!==info.limit_mib)break;
        }
        await checked(base,true);
        const files=[],fresh=await inspect(base,item.id,this.#profile,files);
        requireSafe(fresh?.digest===item.digest);
        // Recheck each target immediately before unlink. Never recursively
        // remove or rename an entire runtime, even after a successful preview.
        for(const file of files){
          requireSafe(stamp(await lstat(item.markerPath,{bigint:true}))===item.markerStamp);
          requireSafe(stamp(await checked(file.path))===file.stamp);
          await unlink(file.path);
          deleted_bytes+=file.size;
        }
        requireSafe(stamp(await checked(item.markerPath))===item.markerStamp);
        await unlink(item.markerPath);
        deleted_count++;
      }
      return {deleted_count,deleted_bytes};
    }catch{return {deleted_count,deleted_bytes,warning:'history_cleanup_incomplete'};}
  }
  async clear(request){
    requireSafe(exact(request,['preview_token'])&&typeof request.preview_token==='string','history_preview_expired');
    const {preview_token}=request;
    return this.#run(async root=>{
      requireSafe(this.#preview?.preview_token===preview_token,'history_preview_expired');
      const {signature}=this.#preview;
      this.#preview=null;
      const scan=await this.#scan(root);
      requireSafe(this.#signature(scan)===signature,'history_preview_expired');
      const result=await this.#remove(root,scan,false);
      return {...this.#issue(await this.#scan(root,true)),...result};
    });
  }
  autoClean(){
    return this.#run(async root=>{
      const {enabled,warning}=await this.#settings(root);
      if(!enabled)return {deleted_count:0,deleted_bytes:0,...(warning?{warning}:{})};
      const scan=await this.#scan(root);
      const result=await this.#remove(root,scan,true);
      return {...(scan.info.warning?{warning:scan.info.warning}:{}),...result};
    });
  }
}

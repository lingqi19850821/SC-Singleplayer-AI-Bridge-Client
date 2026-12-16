import {mkdir,open} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID,randomBytes,createHmac,timingSafeEqual} from 'node:crypto';

const pageBytes=512*1024;

// The JSONL body can span several pages. Derive byte positions from a tiny
// copy of the envelope so pages can read the original text in forward order.
function bodyLayout(row,length){
  if(length<=pageBytes||typeof row.text!=='string')return null;
  const {text,...fields}=row;
  const envelope=Buffer.from(JSON.stringify({...row,text:''}));
  const marker=envelope.indexOf('"text":""');
  if(marker<0||envelope.length>=pageBytes)return null;
  return {fields,offset:marker+8,length:length-envelope.length};
}

function decodePiece(buffer,more,escaped){
  let raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer,{stream:more});
  if(more&&escaped){
    // A boundary may split a JSON escape (including a run of backslashes).
    const tail=/\\(?:u[0-9a-f]{0,3})?$/i.exec(raw);
    if(tail){
      let at=tail.index;
      while(at>0&&raw[at-1]==='\\')at--;
      if((tail.index-at)%2===0)raw=raw.slice(0,tail.index);
    }
  }
  return {bytes:Buffer.byteLength(raw),text:escaped?JSON.parse('"'+raw+'"'):raw};
}

// Append order is also message order. Keep offsets and receipt details, never
// a second copy of the message bodies. Old readers still see the raw JSONL.
class CommunicationIndex {
  rows=[];
  byMessage=new Map();
  size=0;
  version=0;
  add(row,bytes){
    const offset=this.size;
    this.size+=bytes;
    const id=typeof row.message_id==='string'&&row.message_id;
    const previous=this.byMessage.get(id);
    if(previous!==undefined){
      if(row.type==='route_queued')return;
      const receipt={type:row.type,sequence:row.sequence,at_utc:row.at_utc};
      for(const key of ['error','timeout_ms','recipient_phase','delivery_pending','after_compaction_timeout'])
        if(Object.hasOwn(row,key))receipt[key]=row[key];
      const entry=this.rows[previous];
      entry.receipts=[...entry.receipts,receipt];
    }else{
      // Timeouts already have a durable event and an indexed queued message.
      // No extra write to the log tail is needed for this view.
      if(!bytes)return;
      if(id)this.byMessage.set(id,this.rows.length);
      this.rows.push({sequence:row.sequence,offset,length:bytes-1,receipts:[],body:bodyLayout(row,bytes-1)});
    }
    this.version=row.sequence;
  }
}

async function readBlock(file,offset,length){
  const buffer=Buffer.alloc(length);
  let used=0;
  while(used<length){
    const {bytesRead}=await file.read(buffer,used,length-used,offset+used);
    if(!bytesRead)throw new Error('incomplete communication record');
    used+=bytesRead;
  }
  return buffer;
}

// Coordination history is separate from the game's learned-fact SQLite. It is
// never loaded into a fresh role and is never automatically replayed on restart.
export class EventStore {
  constructor(directory){this.directory=directory;this.tail=Promise.resolve();this.seq=0;
    this.retiredCommunicationIds=new Set();this.retiredCommunicationKeys=new Map();}
  async start(){await mkdir(this.directory,{recursive:true});this.path=join(this.directory,`events-${randomUUID()}.jsonl`);
    this.communicationIndex=new CommunicationIndex();
    this.file=await open(this.path,'wx');this.communicationId=randomUUID();this.cursorKey=randomBytes(32);
    this.communicationPath=join(this.directory,`communication-${this.communicationId}.jsonl`);
    try{this.communicationFile=await open(this.communicationPath,'wx+');}catch(error){await this.file.close();this.file=null;throw error;}}
  append(type,data={}){
    const row={...data,sequence:++this.seq,at_utc:new Date().toISOString(),type};
    const task=this.tail.then(async()=>{if(!this.file)throw new Error('event store unavailable');
      const line=JSON.stringify(row)+'\n';await this.file.write(line);
      if(['route_queued','route_accepted','route_unresolved','route_unresponsive'].includes(type)){
        // Windows positioned reads can move a shared descriptor's current
        // position. Always append at the committed end, including short writes.
        let bytes=0;
        if(type!=='route_unresponsive'){
          const buffer=Buffer.from(line);
          while(bytes<buffer.length){
            const {bytesWritten}=await this.communicationFile.write(
              buffer,bytes,buffer.length-bytes,this.communicationIndex.size+bytes);
            if(!bytesWritten)throw new Error('incomplete communication write');
            bytes+=bytesWritten;
          }
        }
        this.communicationIndex.add(row,bytes);
        this.scheduleCommunicationNotice();
      }
      return row;});
    // Recover the serialization tail immediately: one failed disk write must not
    // permanently poison every later append/rotation/close. The caller still gets
    // the real rejecting task and can surface the failure.
    this.tail=task.catch(()=>{});return task;
  }
  scheduleCommunicationNotice(){
    if(!this.onCommunicationChanged||this.noticeTimer)return;
    // Coalesce bursts off the serialized log/delivery path. No idle polling.
    this.noticeTimer=setTimeout(()=>{
      this.noticeTimer=null;
      this.onCommunicationChanged?.(this.communicationId,this.communicationIndex.version);
    },50);
    this.noticeTimer.unref?.();
  }
  rotateCommunication(){
    const task=this.tail.then(async()=>{
      if(!this.file)throw new Error('event store unavailable');
      const previousId=this.communicationId,previousFile=this.communicationFile,previousKey=this.cursorKey;
      const nextId=randomUUID(),nextKey=randomBytes(32);
      const nextPath=join(this.directory,`communication-${nextId}.jsonl`);
      // Open before changing any visible state. If this fails, the current
      // communication handle, cursor key and path must remain exactly as they
      // were, and a later append may still use the old log.
      const nextFile=await open(nextPath,'wx+');
      let swapped=false;
      try{
        // Keep the retired HMAC key so a well-formed cursor can still be
        // authenticated before it is answered as stale.
        this.retiredCommunicationKeys.set(previousId,previousKey);
        this.retiredCommunicationIds.add(previousId);
        this.communicationFile=nextFile;
        this.communicationId=nextId;
        this.cursorKey=nextKey;
        this.communicationPath=nextPath;
        this.communicationIndex=new CommunicationIndex();
        swapped=true;
      }finally{
        // Close the retired descriptor once, after the synchronous swap. On an
        // open failure this block is never reached, so the old log stays usable.
        if(swapped)await previousFile?.close();
      }
      return {previous_communication_id:previousId,communication_id:nextId};
    });
    // A failed rotation must not poison the serialization tail: later appends
    // still run against the unchanged current communication log.
    this.tail=task.catch(()=>{});
    return task;
  }
  // Legacy pages serialize with appends and rotation. The indexed view waits
  // only for preceding writes and rejects a result if the log changed identity.
  async communicationPage({cursor,limit=32,newest_first=false,known_sequences=[]}={}){
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('communication page limit must be 1..100');
    if(newest_first){
      await this.tail;
      return this.newestPage(cursor,limit,new Set(known_sequences));
    }
    const task=this.tail.then(()=>this.readCommunicationPage({cursor,limit}));
    this.tail=task.then(()=>{},()=>{});
    return task;
  }
  // Signed position in the append-only message index. Unlike the legacy file
  // cursor this stays anchored when a new message arrives or a receipt changes.
  async newestPage(cursor,limit,known){
    const {communicationId:id,communicationIndex:index,communicationFile:file,cursorKey}=this;
    if(!file)throw new Error('communication log unavailable');
    const stale=()=>({items:[],next_cursor:null,stale_cursor:true,communication_id:this.communicationId});
    let position=index.rows.length-1,part=0;
    if(cursor!==undefined){
      const match=typeof cursor==='string'&&/^([0-9a-f-]{36}):new:(\d{1,16}):(\d{1,16}):([0-9a-f]{64})$/.exec(cursor);
      const key=match&&(match[1]===id?cursorKey:this.retiredCommunicationKeys.get(match[1]));
      if(!key||!timingSafeEqual(Buffer.from(match[4],'hex'),createHmac('sha256',key).update(cursor.slice(0,-65)).digest()))
        throw new Error('invalid communication cursor');
      if(match[1]!==id)return stale();
      position=Number(match[2]);part=Number(match[3]);
    }
    const next=()=>{
      if(position<0)return null;
      const value=id+':new:'+position+':'+part;
      return value+':'+createHmac('sha256',cursorKey).update(value).digest('hex');
    };
    const result={communication_id:id,version:index.version,order:[],items:[]};
    const reads=[];
    let budget=pageBytes;
    // Snapshot just this page before yielding. The separate positioned reads
    // never become part of the append tail or hold up a rotation.
    while(position>=0&&result.order.length<limit){
      const {sequence,receipts,offset,length,body}=index.rows[position];
      if(length>budget&&result.order.length)break;
      result.order.push({sequence,receipts});
      if(part||length>pageBytes){
        const start=part,total=body?.length??length,at=offset+(body?.offset??0)+start;
        reads.push(readBlock(file,at,Math.min(pageBytes,total-start)).then(buffer=>{
          const piece=decodePiece(buffer,start+buffer.length<total,!!body);
          part+=piece.bytes;
          result.record_fragment={text:piece.text,continued:start>0,complete:part===total,
            ...(body?{fields:body.fields}:{})};
          if(part===total){position--;part=0;}
        }));
        break;
      }
      if(!known.has(sequence))reads.push(readBlock(file,offset,length).then(buffer=>JSON.parse(buffer.toString('utf8'))));
      budget-=length;
      position--;
    }
    try{
      const rows=await Promise.all(reads);
      if(!result.record_fragment)result.items=rows;
    }catch(error){
      if(this.communicationId!==id)return stale();
      throw error;
    }
    if(this.communicationId!==id)return stale();
    return {...result,next_cursor:next()};
  }
  async readCommunicationPage({cursor,limit=32}={}){
    let offset=0,fragment=false,stale=false,cursorId;
    if(cursor!==undefined){const match=typeof cursor==='string'&&/^([0-9a-f-]{36}):(\d{1,16}):([01]):([0-9a-f]{64})$/.exec(cursor);
      if(!match)throw new Error('invalid communication cursor');
      cursorId=match[1];
      offset=Number(match[2]);fragment=match[3]==='1';}
    // Snapshot the live communication identity only after the serialized tail
    // settled. Every later read uses these captured values, never mutable state.
    const communicationFile=this.communicationFile,communicationId=this.communicationId,cursorKey=this.cursorKey;
    if(!communicationFile)throw new Error('communication log unavailable');
    if(cursorId!==undefined){
      const key=cursorId===communicationId?cursorKey:this.retiredCommunicationKeys.get(cursorId);
      if(key===undefined)throw new Error('invalid communication cursor');
      const supplied=Buffer.from(/[0-9a-f]{64}$/.exec(cursor)[0],'hex');
      const expected=Buffer.from(createHmac('sha256',key).update(cursor.slice(0,-65)).digest('hex'),'hex');
      // Authenticate before trusting retired identity: a forged cursor may not
      // get a stale_cursor answer merely by naming an old communication ID.
      if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))
        throw new Error('invalid communication cursor');
      if(cursorId!==communicationId)stale=true;
    }
    const sign=value=>createHmac('sha256',cursorKey).update(value).digest('hex');
    const nextCursor=(at,part)=>{const value=communicationId+':'+at+':'+Number(part);return value+':'+sign(value);};
    if(stale)return {items:[],next_cursor:null,stale_cursor:true,communication_id:communicationId};
    const size=(await communicationFile.stat()).size;
    if(!Number.isSafeInteger(offset)||offset>size)throw new Error('invalid communication offset');
    // Bound disk IO/rendering. Huge single records use explicit lossless text
    // fragments, with authenticated cursors; they cannot trap all later records.
    // Leave wire headroom for escaping a fragment that consists of backslashes.
    const buffer=Buffer.alloc(Math.min(pageBytes,size-offset));
    const {bytesRead}=await communicationFile.read(buffer,0,buffer.length,offset);
    const decode=value=>new TextDecoder('utf-8',{fatal:true}).decode(value);
    const fragmentPage=(start,continued)=>{
      const newline=buffer.indexOf(10,start);let end=newline<0?bytesRead:newline;
      if(newline<0){while(end>start){try{decode(buffer.subarray(start,end));break;}catch{end--;if(bytesRead-end>3)throw new Error('invalid communication UTF-8');}}}
      const next=offset+end+(newline<0?0:1);
      return {items:[],record_fragment:{text:decode(buffer.subarray(start,end)),continued,complete:newline>=0},
        next_cursor:next<size?nextCursor(next,newline<0):null};
    };
    if(fragment)return fragmentPage(0,true);
    let at=0;const items=[];
    while(at<bytesRead&&items.length<limit){const end=buffer.indexOf(10,at);
      if(end<0){if(at===0)return fragmentPage(0,false);break;}
      items.push(JSON.parse(decode(buffer.subarray(at,end))));at=end+1;}
    const next=offset+at;
    return {items,next_cursor:next<size?nextCursor(next,false):null};
  }
  async close(){try{await this.tail;}finally{clearTimeout(this.noticeTimer);this.onCommunicationChanged=null;
    await this.file?.close();await this.communicationFile?.close();this.file=null;this.communicationFile=null;}}
}

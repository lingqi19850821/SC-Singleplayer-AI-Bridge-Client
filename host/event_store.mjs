import {mkdir,open} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID,randomBytes,createHmac,timingSafeEqual} from 'node:crypto';

// Coordination history is separate from the game's learned-fact SQLite. It is
// never loaded into a fresh role and is never automatically replayed on restart.
export class EventStore {
  constructor(directory){this.directory=directory;this.tail=Promise.resolve();this.seq=0;
    this.retiredCommunicationIds=new Set();this.retiredCommunicationKeys=new Map();}
  async start(){await mkdir(this.directory,{recursive:true});this.path=join(this.directory,`events-${randomUUID()}.jsonl`);
    this.file=await open(this.path,'wx');this.communicationId=randomUUID();this.cursorKey=randomBytes(32);
    this.communicationPath=join(this.directory,`communication-${this.communicationId}.jsonl`);
    try{this.communicationFile=await open(this.communicationPath,'wx+');}catch(error){await this.file.close();this.file=null;throw error;}}
  append(type,data={}){
    const row={...data,sequence:++this.seq,at_utc:new Date().toISOString(),type};
    const task=this.tail.then(async()=>{if(!this.file)throw new Error('event store unavailable');
      const line=JSON.stringify(row)+'\n';await this.file.write(line);
      if(['route_queued','route_accepted','route_unresolved'].includes(type))await this.communicationFile.write(line);
      return row;});
    // Recover the serialization tail immediately: one failed disk write must not
    // permanently poison every later append/rotation/close. The caller still gets
    // the real rejecting task and can surface the failure.
    this.tail=task.catch(()=>{});return task;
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
  // Pages are serialized with appends/rotation as well as reading a snapshotted
  // descriptor. That makes the file/id/key tuple atomic and prevents a
  // concurrent rotate from closing the descriptor mid-read or mixing offsets.
  async communicationPage({cursor,limit=32}={}){
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error('communication page limit must be 1..100');
    const task=this.tail.then(()=>this.readCommunicationPage({cursor,limit}));
    this.tail=task.then(()=>{},()=>{});
    return task;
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
    const buffer=Buffer.alloc(Math.min(512*1024,size-offset));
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
  async close(){try{await this.tail;}finally{await this.file?.close();await this.communicationFile?.close();this.file=null;this.communicationFile=null;}}
}

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {inspectOwnedLocalTree} from './local-tree-removal.mjs';

const ROOT_KEYS = new Set(['externalTurns', 'agySessionId', 'dshSessionId']);
const TURN_KEYS = new Set(['engine', 'sessionId', 'engineSessionId', 'nativeSessionId', 'status']);
const MAX_RECEIPT = 4 * 1024 * 1024;
const MAX_REFS = 20_000;
const MAX_REF_BYTES = 2 * 1024 * 1024;
export const ledgerVersion = st => [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].map(String).join(':');
const fail = message => { throw new Error(`Ledger reference scan: ${message}`); };

// Strict incremental JSON grammar. Only reference-bearing scalars are retained;
// tool strings (including base64), arrays and objects are validated and discarded.
// All lexer state is serializable, including partial escapes and UTF-8 sequences.
export class LedgerReferenceParser {
  constructor(saved = null) {
    this.state = saved || {stack:[], started:false, done:false, turnsSeen:false, token:null,
      refs:{agy:[],dsh:[]}, refBytes:0, turnCount:0, inProgress:false};
    this.sets = Object.fromEntries(Object.entries(this.state.refs).map(([k,v]) => [k,new Set(v)]));
  }
  add(engine, value) {
    if (typeof value !== 'string' || !value.trim()) return;
    value=value.trim();
    if(this.sets[engine].has(value)) return;
    const s=this.state;
    if(Object.values(this.sets).reduce((n,v)=>n+v.size,0)>=MAX_REFS || s.refBytes+Buffer.byteLength(value)>MAX_REF_BYTES) fail('reference budget exceeded');
    this.sets[engine].add(value);s.refs[engine].push(value);s.refBytes+=Buffer.byteLength(value);
  }
  scalar(value) {
    const s=this.state, f=s.stack.at(-1);
    if(!f || f.expect!=='value') fail('unexpected scalar');
    if(f.scope==='root' && f.key==='externalTurns') fail('externalTurns is not an array');
    if(f.scope==='turns') fail('turn is not an object');
    if(f.scope==='root' && ROOT_KEYS.has(f.key)) {
      if(value!==null && typeof value!=='string') fail('invalid root session ID');
      this.add(f.key.slice(0,-9),value); // agySessionId -> agy
    }
    if(f.scope==='turn' && TURN_KEYS.has(f.key)) {
      if(value!==null && typeof value!=='string') fail('invalid turn metadata');
      f.meta[f.key]=value;
    }
    f.expect='commaOrEnd';
  }
  open(kind) {
    const s=this.state, parent=s.stack.at(-1);let scope=null;
    if(!s.started){if(kind!=='object')fail('root is not an object');s.started=true;scope='root';}
    else {
      if(!parent || parent.expect!=='value')fail('unexpected container');
      if(parent.scope==='root' && parent.key==='externalTurns') {if(kind!=='array')fail('externalTurns is not an array');scope='turns';s.turnsSeen=true;}
      else if(parent.scope==='turns'){if(kind!=='object')fail('turn is not an object');scope='turn';}
      else if((parent.scope==='root'&&ROOT_KEYS.has(parent.key)) || (parent.scope==='turn'&&TURN_KEYS.has(parent.key)))fail('metadata is not scalar');
      parent.expect='commaOrEnd';
    }
    if(s.stack.length>=128)fail('nesting budget exceeded');
    s.stack.push({kind,scope,expect:kind==='object'?'keyOrEnd':'valueOrEnd',key:null,seen:[],...(scope==='turn'?{meta:{}}:{})});
  }
  close(kind) {
    const s=this.state,f=s.stack.at(-1);
    if(!f || f.kind!==kind || !['commaOrEnd',kind==='object'?'keyOrEnd':'valueOrEnd'].includes(f.expect))fail('unexpected container end');
    if(f.scope==='turn') {
      const engines=['agy','dsh'].includes(f.meta.engine)?[f.meta.engine]:['agy','dsh'];
      for(const k of ['sessionId','engineSessionId','nativeSessionId']) for(const engine of engines)this.add(engine,f.meta[k]);
      s.turnCount++;if(f.meta.status==='inProgress')s.inProgress=true;
    }
    s.stack.pop();if(!s.stack.length){if(!s.turnsSeen)fail('missing externalTurns');s.done=true;}
  }
  startString() {
    const s=this.state,f=s.stack.at(-1);if(!f)fail('unexpected string');
    const key=['key','keyOrEnd'].includes(f.expect)&&f.kind==='object';
    if(!key && f.expect!=='value')fail('unexpected string');
    const capture=key || (f.scope==='root'&&ROOT_KEYS.has(f.key)) || (f.scope==='turn'&&TURN_KEYS.has(f.key));
    s.token={kind:'string',key,capture,bytes:[34],length:1,escape:false,unicode:0,utf8:0,min:128,max:191};
  }
  finishString() {
    const s=this.state,t=s.token,f=s.stack.at(-1);s.token=null;
    let value=null;
    if(t.capture){t.bytes.push(34);value=JSON.parse(Buffer.from(t.bytes).toString('utf8'));}
    if(t.key){
      f.key=value;f.expect='colon';
      const relevant=f.scope==='root'?ROOT_KEYS:f.scope==='turn'?TURN_KEYS:null;
      if(relevant?.has(value)){if(f.seen.includes(value))fail('duplicate reference field');f.seen.push(value);}
    } else this.scalar(value);
  }
  push(bytes) {
    const s=this.state;
    for(let i=0;i<bytes.length;i++) {
      const b=bytes[i],t=s.token;
      if(t?.kind==='string') {
        if(t.utf8){if(b<t.min||b>t.max)fail('invalid UTF-8');t.utf8--;t.min=128;t.max=191;}
        else if(t.unicode){if(!((b>=48&&b<=57)||(b>=65&&b<=70)||(b>=97&&b<=102)))fail('invalid unicode escape');t.unicode--;}
        else if(t.escape){t.escape=false;if(b===117)t.unicode=4;else if(![34,92,47,98,102,110,114,116].includes(b))fail('invalid escape');}
        else if(b===34){this.finishString();continue;}
        else if(b===92)t.escape=true;
        else if(b<32)fail('control byte in string');
        else if(b>=128){
          if(b>=194&&b<=223)t.utf8=1;
          else if(b>=224&&b<=239){t.utf8=2;if(b===224)t.min=160;if(b===237)t.max=159;}
          else if(b>=240&&b<=244){t.utf8=3;if(b===240)t.min=144;if(b===244)t.max=143;}
          else fail('invalid UTF-8 lead');
        }
        if(t.capture){t.bytes.push(b);if(t.bytes.length>(t.key?256:4096)){if(!t.key)fail('metadata string budget exceeded');t.capture=false;t.bytes=[];}}
        continue;
      }
      if(t?.kind==='atom') {
        if([9,10,13,32,44,93,125].includes(b)) {let value;try{value=JSON.parse(t.text);}catch{fail('invalid scalar');}s.token=null;this.scalar(value);i--;continue;}
        t.text+=String.fromCharCode(b);if(t.text.length>128)fail('scalar budget exceeded');continue;
      }
      if([9,10,13,32].includes(b))continue;
      if(s.done)fail('trailing content');
      const f=s.stack.at(-1);
      if(b===125){this.close('object');continue;}if(b===93){this.close('array');continue;}
      if(b===44){if(!f||f.expect!=='commaOrEnd')fail('unexpected comma');f.expect=f.kind==='object'?'key':'value';continue;}
      if(b===58){if(!f||f.expect!=='colon')fail('unexpected colon');f.expect='value';continue;}
      if(f?.expect==='valueOrEnd')f.expect='value';
      if(b===123){this.open('object');continue;}if(b===91){this.open('array');continue;}
      if(b===34){this.startString();continue;}
      if(!f||f.expect!=='value'||![45,48,49,50,51,52,53,54,55,56,57,116,102,110].includes(b))fail('unexpected token');
      s.token={kind:'atom',text:String.fromCharCode(b)};
    }
  }
  finish(){if(this.state.token || !this.state.done || this.state.stack.length)fail('truncated JSON');return {refs:this.state.refs,turnCount:this.state.turnCount,inProgress:this.state.inProgress};}
}

async function atomicReceipt(file, data) {
  const text=JSON.stringify(data);if(Buffer.byteLength(text)>MAX_RECEIPT)fail('checkpoint budget exceeded');
  const dir=path.dirname(file);
  if(!await inspectOwnedLocalTree(dir)) {
    if(!await inspectOwnedLocalTree(path.dirname(dir)))fail('checkpoint parent is missing');
    await fsp.mkdir(dir,{mode:0o700});
    await inspectOwnedLocalTree(dir);
  }
  const tmp=`${file}.${crypto.randomUUID()}.tmp`;let handle;
  try{handle=await fsp.open(tmp,'wx',0o600);await handle.writeFile(text);await handle.sync();await handle.close();handle=null;await fsp.rename(tmp,file);const parent=await fsp.open(dir,'r');try{await parent.sync();}finally{await parent.close();}}
  finally{await handle?.close();await fsp.rm(tmp,{force:true});}
}
function seal(data){const body=JSON.stringify(data);return {body,digest:crypto.createHash('sha256').update(body).digest('hex')};}
async function readReceipt(file) {
  try{await inspectOwnedLocalTree(file);const st=await fsp.lstat(file);if(!st.isFile()||st.size>MAX_RECEIPT)return null;
    const envelope=JSON.parse(await fsp.readFile(file,'utf8'));
    if(typeof envelope.body!=='string'||crypto.createHash('sha256').update(envelope.body).digest('hex')!==envelope.digest)return null;
    return JSON.parse(envelope.body);
  }catch(error){if(error.code==='ENOENT'||error instanceof SyntaxError)return null;throw error;}
}

export function ledgerReceiptFile(file, cacheDir) {
  return path.join(cacheDir, crypto.createHash('sha256').update(path.resolve(file)).digest('hex')+'.json');
}

export async function scanLedgerReferences(file, {cacheDir, maxBytes=8*1024*1024, maxMs=200, chunkBytes=64*1024, persist=true, afterChunk}={}) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isFinite(maxMs)||maxMs<=0)fail('invalid scan budget');
  await inspectOwnedLocalTree(file);
  const receiptFile=cacheDir?ledgerReceiptFile(file,cacheDir):null;
  if(cacheDir)await inspectOwnedLocalTree(cacheDir);
  const handle=await fsp.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const st=await handle.stat({bigint:true});if(!st.isFile())fail('not a regular file');
    const version=ledgerVersion(st),size=Number(st.size);
    let saved=receiptFile?await readReceipt(receiptFile):null;
    if(saved?.schema!==1||saved.version!==version||!Number.isSafeInteger(saved.offset)||saved.offset<0||saved.offset>size)saved=null;
    const parser=new LedgerReferenceParser(saved?.parser),start=saved?.offset||0;let offset=start;
    const valid=async()=>{
      try{return ledgerVersion(await handle.stat({bigint:true}))===version && ledgerVersion(await fsp.lstat(file,{bigint:true}))===version;}
      catch(error){if(error.code==='ENOENT')return false;throw error;}
    };
    if(saved?.complete){const result=parser.finish();if(!await valid())return {complete:false,reason:'source_changed',bytesRead:0};return {complete:true,...result,version,bytesRead:0,cached:true};}
    const deadline=performance.now()+Math.max(1,maxMs),buffer=Buffer.alloc(Math.max(1,Math.min(64*1024,chunkBytes)));
    while(offset<size && offset-start<maxBytes && performance.now()<deadline){
      const length=Math.min(buffer.length,size-offset,maxBytes-(offset-start));
      const {bytesRead}=await handle.read(buffer,0,length,offset);if(!bytesRead)fail('unexpected EOF');
      parser.push(buffer.subarray(0,bytesRead));offset+=bytesRead;
      if(afterChunk)await afterChunk(offset);
    }
    const complete=offset===size,result=complete?parser.finish():{};
    if(!await valid())return {complete:false,reason:'source_changed',bytesRead:offset-start};
    if(receiptFile&&persist)await atomicReceipt(receiptFile,seal({schema:1,version,offset,complete,parser:parser.state}));
    return {complete,...result,version,offset,size,bytesRead:offset-start,resumed:start>0,reason:complete?null:'scan_pending'};
  }finally{await handle.close();}
}

export async function pruneReferenceReceipts(cacheDir, ledgerFiles, {dryRun=false,now=Date.now()}={}) {
  const info=await inspectOwnedLocalTree(cacheDir);if(!info)return;
  const keep=new Set(ledgerFiles.map(file=>crypto.createHash('sha256').update(path.resolve(file)).digest('hex')+'.json'));
  const entries=await fsp.readdir(cacheDir,{withFileTypes:true});
  if(entries.length>20_000)fail('receipt inventory budget exceeded');
  for(const entry of entries){
    if(!entry.isFile()||entry.isSymbolicLink())continue;
    const expired=/^[a-f0-9]{64}\.json$/.test(entry.name)&&!keep.has(entry.name);
    const temporary=/^[a-f0-9]{64}\.json\.[a-f0-9-]+\.tmp$/.test(entry.name);
    if(!expired&&!temporary)continue;
    const target=path.join(cacheDir,entry.name);await inspectOwnedLocalTree(target);
    const st=await fsp.lstat(target);
    if(st.nlink!==1||(temporary&&now-st.mtimeMs<3600_000))continue;
    if(!dryRun)await fsp.unlink(target);
  }
}

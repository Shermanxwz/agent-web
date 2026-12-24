// @ts-nocheck
// SSH-only privileged receiver. Targets come from a local administrator allowlist.
import fs from 'node:fs';
import path from 'node:path';
import {loadReceiver} from './config.mjs';
import {atomic,claudeSessionBusy,digest,fail,json,manifest,mergeCustomProviders,mergeManaged,run,serviceStartedAtNs,sleep,supportProcess,unitEnv} from './lib.mjs';

const {state,projects:targets}=loadReceiver(process.env.NATIVE_WEB_SYNC_RECEIVER_CONFIG||'/etc/native-web-sync/receiver.json');
const input=JSON.parse(fs.readFileSync(0,'utf8'));const config=targets[input.app];
if(!config)fail('UNKNOWN_APP');
fs.mkdirSync(state,{recursive:true,mode:0o700});
function environment(){return unitEnv(config.unit)}
function customProvidersFile(env){return env.CWEB_CUSTOM_PROVIDERS_FILE||path.join(env.CWEB_STATE_DIR||path.join(env.HOME||'/root','.local/state/codex-app-server-web'),'custom-providers.json')}
async function client(base,token,origin){
  const login=await fetch(base+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json',connection:'close'},body:JSON.stringify({token}),signal:AbortSignal.timeout(15000)});
  if(!login.ok)fail('BACKEND_LOGIN_FAILED');const cookie=login.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
  return async(route,body)=>{const r=await fetch(base+route,{method:body?'POST':'GET',headers:{origin,cookie,connection:'close',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});if(!r.ok)fail('BACKEND_PROBE_FAILED');return await r.json()};
}
function cgroupProcesses(){
  const cg=run('systemctl',['show',config.unit,'--property=ControlGroup','--value']).trim();
  if(!cg.startsWith('/system.slice/'))fail('UNKNOWN_CGROUP');
  return fs.readFileSync('/sys/fs/cgroup'+cg+'/cgroup.procs','utf8').trim().split('\n').filter(Boolean);
}
function workProcesses(pids){
  return pids.filter(pid=>{try{const args=fs.readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0').filter(Boolean),bin=path.basename(args[0]||'');
    return !supportProcess(args);
  }catch(e){if(e.code==='ENOENT')return false;throw e}});
}
async function idle(){
  const{env}=environment(),base='http://127.0.0.1:'+(env.CWEB_PORT||env.CAW_PORT),origin=env.CWEB_PUBLIC_ORIGIN||env.CAW_PUBLIC_ORIGIN||base;
  const token=input.token||(env.CWEB_TOKEN_FILE?fs.readFileSync(env.CWEB_TOKEN_FILE,'utf8').trim():env.CWEB_TOKEN||env.CAW_TOKEN);
  const api=await client(base,token,origin),pids=cgroupProcesses();let active=0,checked=0;
  if(input.app==='codex'){
    const inventory=await api('/api/collections');if(!Array.isArray(inventory.collections))fail('UNKNOWN_INVENTORY');
    const scopes=['',...inventory.collections.filter(c=>c.running).map(c=>c.id)];
    for(const scope of scopes){const url='/api/rpc'+(scope?'?collection='+encodeURIComponent(scope):'');const loaded=await api(url,{method:'thread/loaded/list',params:{}});const ids=loaded.result?.data??loaded.result?.threadIds;if(!Array.isArray(ids))fail('UNKNOWN_LOADED_THREADS');
      for(const id of ids){const v=await api(url,{method:'thread/read',params:{threadId:typeof id==='string'?id:id.id,includeTurns:false}}),t=v.result?.thread;if(!t)fail('UNKNOWN_THREAD_STATE');checked++;const status=typeof t.status==='string'?t.status:t.status?.type;if(!['idle','notLoaded','archived'].includes(status))active++;}}
  }else{
    const clients=[api];
    const listeners=run('ss',['-ltnpH']);
    for(const pid of pids){let e;try{e=Object.fromEntries(fs.readFileSync('/proc/'+pid+'/environ','utf8').split('\0').filter(Boolean).map(v=>{const i=v.indexOf('=');return[v.slice(0,i),v.slice(i+1)]}))}catch(err){if(err.code==='ENOENT')continue;throw err}
      const args=fs.readFileSync('/proc/'+pid+'/cmdline','utf8');
      if(!e.CAW_COLLECTION_CONTEXT||!args.includes('/src/collection-worker.mjs'))continue;
      const matches=listeners.split('\n').filter(l=>l.includes('pid='+pid+','));if(matches.length!==1)fail('UNKNOWN_WORKER_LISTENER');
      const port=matches[0].trim().split(/\s+/)[3].split(':').at(-1);if(!/^\d+$/.test(port))fail('UNKNOWN_WORKER_PORT');
      clients.push(await client('http://127.0.0.1:'+port,e.CAW_TOKEN,origin));
    }
    for(const current of clients){let cursor='';const seen=new Set();do{const v=await current('/api/sessions?limit=500'+(cursor?'&cursor='+encodeURIComponent(cursor):''));if(!Array.isArray(v.sessions))fail('UNKNOWN_SESSION_STATE');for(const s of v.sessions){checked++;if(claudeSessionBusy(s.live))active++}cursor=v.nextCursor||'';if(cursor&&seen.has(cursor))fail('REPEATED_SESSION_CURSOR');seen.add(cursor)}while(cursor)}
  }
  const work=workProcesses(pids);return{idle:active===0&&work.length===0,active,workProcesses:work.length,checked};
}
function code(){let m;try{m=manifest(config.root)}catch{fail('REMOTE_SOURCE_DRIFT')};const start=serviceStartedAtNs(config.unit);
  const newer=file=>fs.statSync(file,{bigint:true}).mtimeNs>start;
  const needsRestart=m.files.some(f=>f.startsWith('src/')&&newer(path.join(config.root,f)))||(input.app==='codex'&&newer(path.join(config.codexHome,'config.toml')));
  return{hash:m.hash,needsRestart};
}
async function inspect(){
  const{env}=environment(),home=env.HOME||'/root',claudeFile=path.join(home,'.claude.json'),codexFile=path.join(config.codexHome,'config.toml');
  const result={code:code(),claudeFile:input.app==='claude'?claudeFile:undefined,managedNames:json(path.join(state,input.app+'-mcp.json')).names||[]};
  if(input.app==='codex'){result.codexText=fs.readFileSync(codexFile,'utf8');result.codexHash=digest(result.codexText);const cpFile=customProvidersFile(env);let cpText='';try{cpText=fs.readFileSync(cpFile,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}result.customProvidersHash=digest(cpText)}
  if(!input.skipActivity){try{result.activity=await idle()}catch{result.activity={idle:false,unknown:true}}}
  return result;
}
function syncMcp(){
  const statusFile=path.join(state,input.app+'-mcp.json'),oldStatus=json(statusFile),names=Object.keys(input.servers);
  let changed=false;
  if(input.app==='claude'){
    const{env}=environment(),file=path.join(env.HOME,'.claude.json');
    for(let attempt=0;attempt<3;attempt++){const text=fs.readFileSync(file,'utf8'),current=JSON.parse(text),next={...current,mcpServers:mergeManaged(current.mcpServers||{},input.servers,oldStatus.names||[])};
      if(JSON.stringify(current.mcpServers||{})===JSON.stringify(next.mcpServers))break;
      try{changed=atomic(file,JSON.stringify(next,null,2)+'\n',digest(text));break}catch(e){if(e.code!=='CONCURRENT_EDIT'||attempt===2)throw e}}
  }else{
    const file=path.join(config.codexHome,'config.toml'),previous=fs.readFileSync(file,'utf8');
    changed=atomic(file,input.codexText,input.expected);
    if(changed){try{const{env}=environment();JSON.parse(run(env.CWEB_CODEX_BIN||'codex',['mcp','list','--json'],{env:{...env,HOME:env.HOME,CODEX_HOME:config.codexHome}}))}catch{atomic(file,previous);fail('CODEX_MCP_VALIDATION_FAILED')}}
    let providersChanged=false,providerIds;
    if(Array.isArray(input.customProviders)){
      const{env}=environment(),cpFile=customProvidersFile(env),cpStatus=path.join(state,'codex-providers.json'),oldIds=json(cpStatus).ids||[];
      let cpPrev='';try{cpPrev=fs.readFileSync(cpFile,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}
      const cpNext=mergeCustomProviders(cpPrev,input.customProviders,oldIds);
      providersChanged=atomic(cpFile,cpNext,input.expectedCustomProviders??null);
      providerIds=input.customProviders.map(p=>p.id);
      atomic(cpStatus,JSON.stringify({ids:providerIds,updatedAt:new Date().toISOString()}));
    }
    atomic(statusFile,JSON.stringify({names,updatedAt:new Date().toISOString()}));
    return{changed,names,...(providerIds!==undefined?{providersChanged,providerIds}:{})};
  }
  atomic(statusFile,JSON.stringify({names,updatedAt:new Date().toISOString()}));return{changed,names};
}
async function activate(){
  const before=code();if(before.hash!==input.expected)fail('REMOTE_SOURCE_DRIFT');
  let staged,old;
  if(input.release){if(!/^[a-f0-9]{64}$/.test(input.release))fail('INVALID_RELEASE');staged=path.join(state,'releases',input.app+'-'+input.release);if(manifest(staged).hash!==input.release)fail('INVALID_STAGED_RELEASE')}
  for(let i=0;i<2;i++){const activity=await idle();if(!activity.idle)return{pending:true,activity};await sleep(1000)}
  // The caller has stopped only this application's HTTP tunnel. Require its
  // old HTTP streams to be gone before stopping any idle native runtime.
  const{env}=environment(),port=Number(env.CWEB_PORT||env.CAW_PORT);
  const connections=run('ss',['-tnH','state','established',`( sport = :${port} )`]).trim();if(connections)return{pending:true,activity:{idle:false,connections:true}};
  // Reuse an already verified immutable release for rollback; do not create
  // unregistered whole-project operational backups on every activation.
  old=manifest(config.root);
  const rollback=path.join(state,'releases',input.app+'-'+before.hash);
  if(staged){
    try{if(manifest(rollback).hash!==before.hash)fail('ROLLBACK_RELEASE_MISSING')}catch{fail('ROLLBACK_RELEASE_MISSING')}
    if(fs.existsSync(path.join(staged,'node_modules'))&&fs.existsSync(path.join(rollback,'node_modules')))fail('ROLLBACK_DEPENDENCIES_EXIST');
  }
  run('systemctl',['stop',config.unit]);let movedOldModules=false,installedModules=false;
  try{
    if(staged){const next=manifest(staged);for(const f of [...next.files,'SOURCE_MANIFEST.sha256']){const dest=path.join(config.root,f);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(staged,f),dest)}
      for(const f of old.files)if(!next.files.includes(f))fs.unlinkSync(path.join(config.root,f));
      if(fs.existsSync(path.join(staged,'node_modules'))){if(fs.existsSync(path.join(config.root,'node_modules'))){fs.renameSync(path.join(config.root,'node_modules'),path.join(rollback,'node_modules'));movedOldModules=true;}fs.renameSync(path.join(staged,'node_modules'),path.join(config.root,'node_modules'));installedModules=true;}}
    run('systemctl',['start',config.unit]);await ready();
    return{activated:true,hash:code().hash,...(staged?{rollbackRelease:before.hash}:{})};
  }catch(error){
    run('systemctl',['stop',config.unit]);
    if(staged){const next=manifest(staged);for(const f of next.files)if(!old.files.includes(f)&&fs.existsSync(path.join(config.root,f)))fs.unlinkSync(path.join(config.root,f))}
    if(staged)for(const f of [...old.files,'SOURCE_MANIFEST.sha256']){const dest=path.join(config.root,f);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(rollback,f),dest)}
    if(installedModules)fs.renameSync(path.join(config.root,'node_modules'),path.join(staged,'node_modules'));
    if(movedOldModules)fs.renameSync(path.join(rollback,'node_modules'),path.join(config.root,'node_modules'));
    run('systemctl',['start',config.unit]);await ready();fail('UPDATE_ROLLED_BACK');
  }
}
async function ready(){
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){try{const{env}=environment(),base='http://127.0.0.1:'+(env.CWEB_PORT||env.CAW_PORT),token=input.token||(env.CWEB_TOKEN_FILE?fs.readFileSync(env.CWEB_TOKEN_FILE,'utf8').trim():env.CWEB_TOKEN||env.CAW_TOKEN),api=await client(base,token,env.CWEB_PUBLIC_ORIGIN||env.CAW_PUBLIC_ORIGIN||base),v=await api('/api/meta');if(input.app==='codex'&&v.status!=='ready')throw Error();return}catch{await sleep(1000)}}fail('UPDATED_BACKEND_NOT_READY');
}
let result;
try{if(input.action==='inspect')result=await inspect();else if(input.action==='activity'){try{result={activity:await idle()}}catch{result={activity:{idle:false,unknown:true}}}}else if(input.action==='mcp')result=syncMcp();else if(input.action==='activate')result=await activate();else fail('UNKNOWN_ACTION');process.stdout.write(JSON.stringify({ok:true,...result}))}catch(e){process.stdout.write(JSON.stringify({ok:false,code:e.code||e.name}));process.exitCode=1}

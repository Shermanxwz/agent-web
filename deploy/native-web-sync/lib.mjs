// @ts-nocheck
// Deployment-only helpers, covered by the standalone and repository test suites.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';

export const digest = value => crypto.createHash('sha256').update(value).digest('hex');
export function fail(code) { throw Object.assign(new Error(code), {code}); }
export function run(bin, args, options = {}) {
  return execFileSync(bin, args, {encoding:'utf8',timeout:60_000,maxBuffer:32*1024*1024,stdio:['pipe','pipe','pipe'],...options});
}
export function json(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch (e) { if(e.code==='ENOENT')return fallback;throw e; }
}
export function atomic(file, content, expected = null, backup = null) {
  let old;try{const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink())fail('UNSAFE_TARGET');old=fs.readFileSync(file)}catch(e){if(e.code!=='ENOENT')throw e}
  if(expected!==null&&digest(old||'')!==expected)fail('CONCURRENT_EDIT');
  if(old?.equals(Buffer.from(content)))return false;
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  if(backup&&old){fs.mkdirSync(path.dirname(backup),{recursive:true,mode:0o700});fs.writeFileSync(backup,old,{mode:0o600,flag:'wx'})}
  const temporary=file+'.sync-'+crypto.randomUUID();
  fs.writeFileSync(temporary,content,{mode:0o600,flag:'wx'});
  try{if(expected!==null){let current;try{current=fs.readFileSync(file)}catch(e){if(e.code!=='ENOENT')throw e}if(digest(current||'')!==expected)fail('CONCURRENT_EDIT')};fs.renameSync(temporary,file)}finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary)}
  return true;
}
export function unitEnv(unit, user=false) {
  const pid=run('systemctl',[...(user?['--user']:[]),'show',unit,'--property=MainPID','--value']).trim();
  if(!/^[1-9][0-9]*$/.test(pid))fail('SERVICE_NOT_RUNNING');
  const env=Object.fromEntries(fs.readFileSync('/proc/'+pid+'/environ','utf8').split('\0').filter(Boolean).map(v=>{const i=v.indexOf('=');return[v.slice(0,i),v.slice(i+1)]}));
  return{pid,env};
}
export function manifest(root) {
  const text=fs.readFileSync(path.join(root,'SOURCE_MANIFEST.sha256'),'utf8'),files=[];
  for(const line of text.trimEnd().split('\n')){
    const m=/^([a-f0-9]{64})  (.+)$/.exec(line);if(!m)fail('BAD_MANIFEST');
    const rel=m[2];if(path.isAbsolute(rel)||rel.split('/').some(p=>['..','.git','node_modules','.state'].includes(p)))fail('UNSAFE_MANIFEST_PATH');
    const file=path.join(root,rel),s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||digest(fs.readFileSync(file))!==m[1])fail('SOURCE_CHANGED');
    files.push(rel);
  }
  if(new Set(files).size!==files.length)fail('DUPLICATE_MANIFEST_PATH');
  return{hash:digest(text),files,text};
}
export function mergeCustomProviders(text, desired = [], previous = []) {
  let current = { version: 1, providers: [] };
  if (typeof text === 'string' && text.trim()) {
    try { current = JSON.parse(text); } catch { fail('CUSTOM_PROVIDERS_INVALID'); }
    if (!current || typeof current !== 'object' || Array.isArray(current) || !Array.isArray(current.providers)) fail('CUSTOM_PROVIDERS_INVALID');
  }
  if (!Array.isArray(desired) || !Array.isArray(previous)) fail('CUSTOM_PROVIDERS_INVALID');
  const seen = new Set();
  for (const p of desired) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || !/^[a-z0-9][a-z0-9_]{0,31}$/.test(String(p.id || ''))) fail('UNSAFE_PROVIDER_ID');
    if (seen.has(p.id)) fail('DUPLICATE_PROVIDER_ID');
    seen.add(p.id);
  }
  const managed = new Set([...previous, ...seen]);
  const kept = current.providers.filter(p => {
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'string') fail('CUSTOM_PROVIDERS_INVALID');
    return !managed.has(p.id);
  });
  return JSON.stringify({ version: 1, providers: [...kept, ...desired] }, null, 2) + '\n';
}
export function mergeManaged(current, desired, previous=[]) {
  const result={...current};for(const name of previous)if(!Object.hasOwn(desired,name))delete result[name];
  for(const[name,value]of Object.entries(desired)){if(!/^[A-Za-z0-9_.:@ -]{1,100}$/.test(name))fail('UNSAFE_MCP_NAME');Object.defineProperty(result,name,{value,enumerable:true,configurable:true,writable:true})}
  return result;
}
export function parseToml(text) {
  const program = `import sys,json
try:
    import tomllib
except ModuleNotFoundError as error:
    if error.name != 'tomllib':
        raise
    import tomli as tomllib
print(json.dumps(tomllib.loads(sys.stdin.read())))`;
  return JSON.parse(run('python3',['-c',program],{input:text}));
}
function valueToml(value) {
  if(typeof value==='string')return JSON.stringify(value);
  if(typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return String(value);
  if(Array.isArray(value))return'['+value.map(valueToml).join(', ')+']';
  if(value&&typeof value==='object')return'{ '+Object.entries(value).map(([k,v])=>JSON.stringify(k)+' = '+valueToml(v)).join(', ')+' }';
  fail('UNSUPPORTED_TOML_VALUE');
}
export function mergeCodexConfig(text, desired, previous=[]) {
  const original=parseToml(text),servers=mergeManaged(original.mcp_servers||{},desired,previous);
  // Remove only MCP table ranges, and prove with the TOML parser that every
  // non-MCP setting is semantically unchanged. Exotic layouts fail closed.
  const headers=[...text.matchAll(/^\[([^\r\n]*)\][ \t]*(?:#[^\r\n]*)?\r?$/gm)],ranges=[];
  for(let i=0;i<headers.length;i++){
    let parsed;try{parsed=parseToml(headers[i][0])}catch{continue}
    if(Object.keys(parsed).includes('mcp_servers'))ranges.push([headers[i].index,headers[i+1]?.index??text.length]);
  }
  let kept=text;for(const[start,end]of ranges.reverse())kept=kept.slice(0,start)+kept.slice(end);
  const tables=Object.entries(servers).map(([name,d])=>'[mcp_servers.'+JSON.stringify(name)+']\n'+Object.entries(d).map(([k,v])=>JSON.stringify(k)+' = '+valueToml(v)).join('\n')).join('\n\n');
  const output=kept.trimEnd()+'\n\n'+tables+'\n',parsed=parseToml(output);
  const before={...original},after={...parsed};delete before.mcp_servers;delete after.mcp_servers;
  if(JSON.stringify(before)!==JSON.stringify(after)||JSON.stringify(parsed.mcp_servers||{})!==JSON.stringify(servers))fail('TOML_MERGE_NOT_SAFE');
  return output;
}
export const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
// A native foreground turn may be idle while its background tools, queue or approvals are still alive.
export function claudeSessionBusy(live) {
  if(live===null)return false;
  if(!live||typeof live!=='object'||Array.isArray(live))return true;
  // Older gateways can say idle while streaming. Let their live query close naturally before the first upgrade.
  if(live.state!=='idle'||live.busy!==false)return true;
  if(!Number.isFinite(live.backgroundTasks)||live.backgroundTasks!==0||!Number.isFinite(live.pendingCount)||live.pendingCount!==0)return true;
  if(live.turn!=null||live.lockedBy!=null||live.context?.compacting)return true;
  if(live.tasks!=null&&(typeof live.tasks!=='object'||Array.isArray(live.tasks)))return true;
  const terminal=new Set(['completed','failed','killed','stopped','inactive']);
  return Object.values(live.tasks||{}).some(task=>!task||typeof task!=='object'||task.ambient!==true&&!terminal.has(task.status));
}
// --timestamp=us + UTC avoids both local-zone ambiguity and second-rounded false positive restarts.
export function systemdTimestampNs(text) {
  const match=/^(.*:\d{2})(?:\.(\d{1,6}))? UTC$/.exec(text.trim());
  const seconds=match?Date.parse(match[1]+' UTC'):NaN;
  if(!Number.isFinite(seconds))fail('UNKNOWN_SERVICE_START_TIME');
  return BigInt(seconds)*1_000_000n+BigInt((match[2]||'').padEnd(6,'0'))*1000n;
}
export function serviceStartedAtNs(unit) {
  return systemdTimestampNs(run('systemctl',['show',unit,'--property=ActiveEnterTimestamp','--timestamp=us','--value'],{env:{...process.env,TZ:'UTC'}}).trim());
}
export function supportProcess(args) {
  const bin=path.basename(args[0]||'');
  if(['codex','claude','bwrap','codex-code-mode-host'].includes(bin))return true;
  if(bin!=='node')return false;
  const file=args[1]||'';
  return file.endsWith('/src/server.mjs')||file.endsWith('/src/collection-worker.mjs')||file.endsWith('/src/collection-sdk-call.mjs')||/\/(?:codex|cli)\.js$/.test(file)||path.basename(file)==='codex'&&args.includes('app-server');
}

// Install only locked production dependencies inside the validation snapshot.
// Never borrow mutable modules from the running gateway or execute package hooks.
export function snapshotDependencyArgs(root) {
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  if(!Object.keys(pkg.dependencies||{}).length)return null;
  if(!fs.existsSync(path.join(root,'package-lock.json')))fail('RUNTIME_LOCKFILE_REQUIRED');
  return ['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'];
}

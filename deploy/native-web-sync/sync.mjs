// @ts-nocheck
// Optional privileged deployment utility; never imported by the Web gateway.
import fs from 'node:fs';
import path from 'node:path';
import {loadSender,shellQuote} from './config.mjs';
import {atomic,digest,fail,json,manifest,mergeCodexConfig,parseToml,run,snapshotDependencyArgs,unitEnv} from './lib.mjs';

const config=loadSender(process.env.NATIVE_WEB_SYNC_CONFIG||'/etc/native-web-sync/sender.json');
fs.mkdirSync(config.state,{recursive:true,mode:0o700});
const statusFile=path.join(config.state,'status.json'),status=json(statusFile),now=new Date().toISOString();
const onlyMcp=process.argv.includes('--mcp-only'),dry=process.argv.includes('--dry-run');
const requested=process.argv.find(a=>a.startsWith('--app='))?.slice(6),apps=requested?[requested]:Object.keys(config.projects);
function remote(payload){
  let raw;try{raw=run('ssh',[...config.ssh,`NATIVE_WEB_SYNC_RECEIVER_CONFIG=${shellQuote(config.remoteConfig)} node ${shellQuote(config.remoteReceiver)}`],{input:JSON.stringify(payload),timeout:180_000})}catch(e){raw=e.stdout?.toString();if(!raw)fail('SSH_TRANSPORT_FAILED')}
  const v=JSON.parse(raw);if(!v.ok)fail(v.code||'REMOTE_FAILURE');return v;
}
function endpoint(name,url){if(config.endpointOverrides[name])return config.endpointOverrides[name];const u=new URL(url);if(['127.0.0.1','localhost','[::1]'].includes(u.hostname))fail('LOOPBACK_ENDPOINT_NEEDS_MAPPING');return url}
function headersOf(d,environment){
  const headers={...(d.headers||d.http_headers||{})};
  if(d.headersHelper){const answer=JSON.parse(run('/bin/sh',['-c',d.headersHelper],{env:environment,timeout:15000,maxBuffer:65536}));for(const[k,v]of Object.entries(answer))if(typeof v!=='string')fail('INVALID_MCP_HELPER');else headers[k]=v;}
  if(d.bearer_token_env_var){const token=environment[d.bearer_token_env_var];if(!token)fail('MCP_CREDENTIAL_UNAVAILABLE');headers.Authorization='Bearer '+token}
  for(const[k,name]of Object.entries(d.env_http_headers||{})){if(!environment[name])fail('MCP_CREDENTIAL_UNAVAILABLE');headers[k]=environment[name]}
  return headers;
}
function sourceMcp(app,project){
  const{env}=unitEnv(project.sourceUnit,project.sourceUser);
  if(app==='claude'){
    const current=JSON.parse(fs.readFileSync(path.join(env.HOME,'.claude.json'),'utf8')),configured=current.mcpServers??{};if(typeof configured!=='object'||Array.isArray(configured))fail('MCP_SOURCE_INVALID');
    const servers={};for(const[name,d]of Object.entries(configured)){if(d.type==='http'||d.type==='sse'){servers[name]={...d,url:endpoint(name,d.url),headers:{...headersOf(d,env),...config.headerOverrides?.[name]}};delete servers[name].headersHelper}else servers[name]=d}
    return{servers,token:fs.readFileSync(env.CAW_COLLECTION_REMOTE_TOKEN_FILE,'utf8').trim()};
  }
  const original=parseToml(fs.readFileSync(path.join(project.sourceCodexHome,'config.toml'),'utf8')),servers={};
  const official=unitEnv(project.sourceNativeUnit,project.sourceNativeUser).env;
  for(const[name,d]of Object.entries(original.mcp_servers||{})){
    if(d.http_headers_helper)fail('CODEX_HEADERS_HELPER_NEEDS_ADAPTER');
    if(d.url){servers[name]={...d,url:endpoint(name,d.url),http_headers:{...headersOf(d,official),...config.headerOverrides?.[name]}};delete servers[name].bearer_token_env_var;delete servers[name].env_http_headers;delete servers[name].http_headers_helper;}
    else servers[name]=d;
  }
  const stateDir=env.CWEB_STATE_DIR||path.join(env.HOME||'/root','.local/state/codex-app-server-web');
  const cpFile=env.CWEB_CUSTOM_PROVIDERS_FILE||path.join(stateDir,'custom-providers.json');
  const rawCp=json(cpFile,{version:1,providers:[]});
  if(!rawCp||typeof rawCp!=='object'||Array.isArray(rawCp)||!Array.isArray(rawCp.providers))fail('CUSTOM_PROVIDERS_SOURCE_INVALID');
  const customProviders=rawCp.providers.map(p=>config.endpointOverrides[p?.id]?{...p,baseUrl:config.endpointOverrides[p.id]}:p);
  return{servers,customProviders,token:fs.readFileSync(env.CWEB_COLLECTION_REMOTE_TOKEN_FILE,'utf8').trim()};
}
function validate(root,app){
  const output=[],log=path.join(config.state,app+'-validation.log');
  const checked=(bin,args,timeout)=>{try{output.push(run(bin,args,{cwd:root,timeout,maxBuffer:64*1024*1024}))}catch(e){output.push(String(e.stdout||''),String(e.stderr||''));atomic(log,output.join('\n'));fail('SOURCE_VALIDATION_FAILED')}};
  checked('node',['scripts/source-manifest.mjs','--verify'],30000);
  if(app==='codex'){const args=snapshotDependencyArgs(root);if(args)checked('npm',args,180000);}
  checked('node',['scripts/check.mjs'],180000);
  if(app==='claude')checked('npm',['test'],600000);
  else{const files=fs.readdirSync(path.join(root,'test')).filter(f=>f.endsWith('.test.mjs')).map(f=>'test/'+f);checked('node',['--test',...files],240000)}
  atomic(log,output.join('\n'));
}
function uploadRelease(app,project,m){
  const dir=path.join(config.state,'snapshots',app+'-'+m.hash);fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const archive=path.join(config.state,app+'-'+m.hash+'.tgz'),names=[...m.files,'SOURCE_MANIFEST.sha256'].join('\n')+'\n';
  run('tar',['-czf',archive,'-C',project.source,'--verbatim-files-from','--files-from','-'],{input:names});
  run('tar',['-xzf',archive,'-C',dir]);if(manifest(dir).hash!==m.hash)fail('SOURCE_CHANGED');
  // Only Claude needs its already installed dependencies for the test suite.
  const modules=path.join(dir,'node_modules');if(app==='claude'&&!fs.existsSync(modules))fs.symlinkSync(path.join(project.source,'node_modules'),modules);
  validate(dir,app);if(manifest(project.source).hash!==m.hash)fail('SOURCE_CHANGED');
  const remoteDir=config.remoteState+'/releases/'+app+'-'+m.hash;
  try{
    run('ssh',[...config.ssh,`rm -rf -- ${shellQuote(remoteDir)} && mkdir -p -- ${shellQuote(remoteDir)}`],{timeout:60000});
    run('ssh',[...config.ssh,`tar -xzf - -C ${shellQuote(remoteDir)}`],{input:fs.readFileSync(archive),timeout:300000});
  }catch{fail('SSH_UPLOAD_FAILED')}
  // A changed lockfile is installed in staging, never in the running backend.
  const command=`cd ${shellQuote(remoteDir)} && if ! cmp -s package-lock.json ${shellQuote(project.target+'/package-lock.json')}; then npm ci --omit=dev${app==='codex'?' --ignore-scripts':''} --no-audit --no-fund >/dev/null 2>&1; fi`;
  run('ssh',[...config.ssh,command],{timeout:600000});
  return m.hash;
}
for(const app of apps){
  const project=config.projects[app];if(!project)fail('UNKNOWN_APP');
  const previous=status[app]||{},report={...previous,checkedAt:now};delete report.error;status[app]=report;
  try{
    const snapshot=sourceMcp(app,project),inspection=remote({app,action:'inspect',token:snapshot.token,skipActivity:true});
    report.mcpNames=Object.keys(snapshot.servers);
    const payload={app,action:'mcp',servers:snapshot.servers};
    if(app==='codex'){payload.expected=inspection.codexHash;payload.codexText=mergeCodexConfig(inspection.codexText,snapshot.servers,inspection.managedNames);report.providerIds=(snapshot.customProviders||[]).map(p=>p.id);payload.customProviders=snapshot.customProviders||[];payload.expectedCustomProviders=inspection.customProvidersHash}
    if(dry){report.state='dry-run';report.sourceHash=manifest(project.source).hash;report.remoteHash=inspection.code.hash;continue}
    const mcp=remote(payload);report.mcpChanged=mcp.changed;if(app==='codex'&&mcp.providersChanged!==undefined)report.providersChanged=mcp.providersChanged;
    if(app==='codex'&&mcp.changed)report.mcpActivationPending=true;
    if(onlyMcp){report.state='mcp-synchronized';continue}
    try{run('node',['scripts/source-manifest.mjs','--verify'],{cwd:project.source,timeout:30000})}catch{report.state='waiting-for-source-seal';continue}
    const m=manifest(project.source);report.sourceHash=m.hash;report.remoteHash=inspection.code.hash;
    if(previous.failedHash===m.hash&&!process.argv.includes('--retry-failed')){report.state='update-blocked-after-rollback';continue}
    if(previous.validationFailedHash===m.hash&&!process.argv.includes('--retry-failed')){report.state='source-validation-blocked';continue}
    if(process.argv.includes('--stage-only')){report.stagedHash=uploadRelease(app,project,m);report.state='validated-and-staged';continue}
    let release=null;
    if(m.hash!==inspection.code.hash){
      const seen=previous.sourceHash===m.hash?previous.firstSeenAt||now:now;report.firstSeenAt=seen;
      if(Date.now()-Date.parse(seen)<120000&&!process.argv.includes('--now')){report.state='waiting-for-stable-source';continue}
      release=previous.stagedHash===m.hash?m.hash:uploadRelease(app,project,m);report.stagedHash=release;
    }
    if(!release&&!inspection.code.needsRestart&&!report.mcpActivationPending){report.state='synchronized';continue}
    report.activity=remote({app,action:'activity',token:snapshot.token}).activity;
    if(!report.activity.idle){report.state='waiting-for-idle';continue}
    // Stop this one application's forwarding path, not the shared reverse SSH
    // connection. In-flight native work is checked again on the remote host.
    run('systemctl',['stop',project.tunnel]);
    try{
      const applied=remote({app,action:'activate',expected:inspection.code.hash,release,token:snapshot.token});
      report.state=applied.pending?'waiting-for-idle':'synchronized';report.activity=applied.activity||report.activity;
      if(applied.activated){report.remoteHash=applied.hash;report.activatedAt=new Date().toISOString();report.backup=applied.backup;delete report.stagedHash;delete report.mcpActivationPending}
    }finally{run('systemctl',['start',project.tunnel])}
  }catch(error){report.state=error.code==='SOURCE_CHANGED'?'waiting-for-source-seal':'error';report.error=error.code||error.name;if(error.code==='UPDATE_ROLLED_BACK')report.failedHash=report.sourceHash;if(error.code==='SOURCE_VALIDATION_FAILED')report.validationFailedHash=report.sourceHash}
  finally{if(!dry)atomic(statusFile,JSON.stringify(status,null,2)+'\n');console.log(JSON.stringify({app,...report}))}
}
if(Object.values(status).some(s=>s.state==='error'))process.exitCode=1;

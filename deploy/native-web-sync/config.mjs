// @ts-nocheck
// Local administrator configuration only; no targets are accepted from HTTP.
import fs from 'node:fs';
import path from 'node:path';
import {fail} from './lib.mjs';

const broad=new Set(['/','/root','/home','/opt','/srv','/var','/var/lib','/usr','/usr/local','/etc','/tmp','/var/tmp']);
function absolute(value){
  if(typeof value!=='string'||!value.startsWith('/')||value!==path.normalize(value)||value.split('/').includes('..')||/[\x00-\x1f\x7f]/.test(value)||broad.has(value))fail('UNSAFE_CONFIG_PATH');
  return value;
}
function unit(value){if(typeof value!=='string'||!/^[-A-Za-z0-9_.@]+\.service$/.test(value))fail('UNSAFE_CONFIG_UNIT')}
function projects(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||!Object.keys(value).length||Object.keys(value).some(k=>!['codex','claude'].includes(k)))fail('INVALID_PROJECTS');
}
function distinct(roots){
  for(let i=0;i<roots.length;i++)for(let j=0;j<i;j++)if(roots[i]===roots[j]||roots[i].startsWith(roots[j]+'/')||roots[j].startsWith(roots[i]+'/'))fail('OVERLAPPING_CONFIG_PATHS');
}
export function validateSender(config){
  absolute(config.state);absolute(config.remoteState);projects(config.projects);
  config.remoteReceiver??='/usr/local/libexec/native-web-sync/receiver.mjs';
  config.remoteConfig??='/etc/native-web-sync/receiver.json';
  absolute(config.remoteReceiver);absolute(config.remoteConfig);
  if(!Array.isArray(config.ssh)||!config.ssh.length||config.ssh.some(v=>typeof v!=='string'||/[\x00\r\n]/.test(v)))fail('INVALID_SSH_CONFIG');
  if(config.ssh.at(-1).startsWith('-'))fail('INVALID_SSH_HOST');
  config.endpointOverrides??={};
  for(const url of Object.values(config.endpointOverrides)){if(!['http:','https:'].includes(new URL(url).protocol))fail('INVALID_ENDPOINT')}
  const local=[config.state],remote=[config.remoteState];
  for(const[app,p]of Object.entries(config.projects)){
    absolute(p.source);absolute(p.target);unit(p.unit);unit(p.tunnel);unit(p.sourceUnit);
    if(typeof p.sourceUser!=='boolean')fail('INVALID_UNIT_SCOPE');
    if(app==='codex'){absolute(p.sourceCodexHome);unit(p.sourceNativeUnit);if(typeof p.sourceNativeUser!=='boolean')fail('INVALID_UNIT_SCOPE')}
    local.push(p.source);remote.push(p.target);
  }
  distinct(local);distinct(remote);return config;
}
export function validateReceiver(config){
  absolute(config.state);projects(config.projects);
  const roots=[config.state],units=new Set();
  for(const[app,p]of Object.entries(config.projects)){
    absolute(p.root);unit(p.unit);roots.push(p.root);
    if(units.has(p.unit))fail('DUPLICATE_TARGET_UNIT');units.add(p.unit);
    if(app==='codex')absolute(p.codexHome);
  }
  distinct(roots);return config;
}
function load(file,validate){return validate(JSON.parse(fs.readFileSync(file,'utf8')))}
export const loadSender=file=>load(file,validateSender);
export const loadReceiver=file=>load(file,validateReceiver);
export const shellQuote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";

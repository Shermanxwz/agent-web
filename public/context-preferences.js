import { laneLabel } from './gemini-channels.js';
import { dotsSubscriptions } from './dots-binding.js';
import { companions, companionKeyForModel, companionOrder } from './companion-identity.js';
import { reasoningVisible, setReasoningVisible } from './reasoning-visibility.js';
import { popoverLayout } from './popover-layout.js';
const byId=id=>document.getElementById(id);
const settingsText=(zh,en)=>document.documentElement.lang.startsWith('en')?en:zh;

const reasoningToggle=byId('showReasoning');
reasoningToggle.checked=reasoningVisible();
reasoningToggle.addEventListener('change',()=>setReasoningVisible(reasoningToggle.checked));
window.addEventListener('cweb:reasoning-visibility',()=>{reasoningToggle.checked=reasoningVisible()});
let contextSettingsSerial=0;
let savedContextSettings=null;
let latestExternalAuthData=null;

function formatCompactTokens(n){
  const v=Number(n);
  if(!Number.isFinite(v)||v<=0)return '';
  if(v>=1_000_000){
    const m=v/1_000_000;
    return (Number.isInteger(m)?m:m.toFixed(1).replace(/\.0$/,''))+'M';
  }
  if(v>=1000){
    const k=v/1000;
    return (k>=100||Number.isInteger(k)?Math.round(k):k.toFixed(1).replace(/\.0$/,''))+'K';
  }
  return String(v);
}

function setCompactionExpanded(open){
  const card=byId('contextSettingsForm'),body=byId('earlyCompactionBody'),trigger=byId('earlyCompactionToggleBtn');
  if(!body||!trigger)return;
  const next=Boolean(open);
  body.hidden=!next;
  trigger.setAttribute('aria-expanded',String(next));
  card?.classList.toggle('is-open',next);
}

function syncCompactionSummary(){
  const pill=byId('earlyCompactionSummary'),enabled=byId('earlyCompactionEnabled'),threshold=byId('earlyCompactionThreshold');
  if(!pill||!enabled||!threshold)return;
  enabled.setAttribute('aria-label',settingsText('提前自动压缩','Early automatic compaction'));
  if(!savedContextSettings){
    pill.textContent=settingsText('读取中…','Loading…');
    pill.className='cp-compaction-pill';
    pill.removeAttribute('title');
    return;
  }
  const curOn=Boolean(enabled.checked);
  const curVal=Number(threshold.value);
  const dirty=curOn!==savedContextSettings.enabled||(curOn&&curVal!==savedContextSettings.thresholdTokens);
  const shortVal=formatCompactTokens(Number.isFinite(curVal)&&curVal>0?curVal:savedContextSettings.thresholdTokens);
  const exactVal=Number.isFinite(curVal)&&curVal>0?`${curVal.toLocaleString()} tokens`:'';
  if(dirty){
    pill.textContent=curOn
      ?settingsText(`待保存 · ${shortVal}`,`Unsaved · ${shortVal}`)
      :settingsText('待保存 · 关闭','Unsaved · Off');
    pill.className='cp-compaction-pill is-dirty';
  }else if(curOn){
    pill.textContent=settingsText(`已开启 · ${shortVal}`,`On · ${shortVal}`);
    pill.className='cp-compaction-pill is-on';
  }else{
    pill.textContent=settingsText('引擎原生自动','Native auto');
    pill.className='cp-compaction-pill';
  }
  if(exactVal&&curOn)pill.title=exactVal;
  else pill.removeAttribute('title');
}

function compactionEngineStatus(id,data){
  const eng=data?.engines?.[id];
  if(id==='codex'){
    if(data?.codex?.enabled===false||eng?.enabled===false)return {tone:'off',text:settingsText('已停用','Disabled')};
    if(data?.codex?.available===false||eng?.status==='degraded')return {tone:'err',text:settingsText('不可用','Unavailable')};
    if(data?.codex?.authenticated||eng?.status==='ready')return {tone:'ok',text:settingsText('就绪','Ready')};
    if(data?.codex||eng)return {tone:'warn',text:settingsText('未登录','Signed out')};
    return null;
  }
  if(id==='dsh'){
    const installed=data?.custom?.runnerInstalled??data?.dsh?.installed??eng?.available;
    if(installed===false)return {tone:'err',text:settingsText('未安装','Not installed')};
    if(installed===true||eng?.status==='ready')return {tone:'ok',text:settingsText('就绪','Ready')};
    return null;
  }
  if(id==='agy'){
    if(data?.agy?.installed===false)return {tone:'err',text:settingsText('未安装','Not installed')};
    if(data?.agy?.authenticated||eng?.status==='ready')return {tone:'ok',text:settingsText('就绪','Ready')};
    if(data?.agy)return {tone:'warn',text:settingsText('未登录','Signed out')};
    return null;
  }
  return null;
}

function renderCompactionPlatforms(data=latestExternalAuthData){
  const list=byId('compactionPlatforms');
  if(!list)return;
  const specs=[
    {id:'codex',name:'Codex',zh:'下次原生加载时设置，可在任务中途触发',en:'Applied on the next native load; can trigger within a turn'},
    {id:'dsh',name:'Harness',zh:'下一轮传给原生压缩插件，可在任务中途触发',en:'Passed to the native plugin on the next turn; can trigger within a turn'},
    {id:'agy',name:'AGY',zh:'下一轮开始前检查，达到上限调用原生 /compact',en:'Checked before the next turn; invokes native /compact at the ceiling'},
  ];
  list.replaceChildren();
  for(const spec of specs){
    const row=document.createElement('div');
    const dt=document.createElement('dt');
    const name=document.createElement('span');
    name.textContent=spec.name;
    dt.append(name);
    const st=compactionEngineStatus(spec.id,data);
    if(st){
      const badge=document.createElement('span');
      badge.className='cp-engine-state is-'+st.tone;
      badge.textContent=st.text;
      dt.append(badge);
    }
    const dd=document.createElement('dd');
    dd.textContent=settingsText(spec.zh,spec.en);
    if(st?.tone==='off')row.classList.add('is-muted');
    row.append(dt,dd);
    list.append(row);
  }
}

function syncDynamicSettingsI18n(){
  syncCompactionSummary();
  renderCompactionPlatforms();
  const agyInput=byId('agyOAuthCodeInput');
  if(agyInput){
    agyInput.placeholder=settingsText(
      '第 2 步：粘贴回调 URL 或授权码',
      'Step 2: Paste the callback URL or authorization code'
    );
  }
}

byId('earlyCompactionToggleBtn')?.addEventListener('click',()=>{
  const body=byId('earlyCompactionBody');
  if(body)setCompactionExpanded(body.hidden);
});
byId('earlyCompactionEnabled')?.addEventListener('change',()=>{
  setCompactionExpanded(true);
  syncCompactionSummary();
});
byId('earlyCompactionThreshold')?.addEventListener('input',()=>syncCompactionSummary());

async function loadContextSettings(){
  const serial=++contextSettingsSerial,enabled=byId('earlyCompactionEnabled'),threshold=byId('earlyCompactionThreshold'),save=byId('saveContextSettings'),status=byId('contextSettingsStatus');
  enabled.disabled=threshold.disabled=save.disabled=true;
  syncCompactionSummary();
  try{
    const value=await window.__cwebAppBridge.api('/api/context-settings');
    if(serial!==contextSettingsSerial)return;
    savedContextSettings={enabled:value.enabled===true,thresholdTokens:Number(value.thresholdTokens)};
    enabled.checked=savedContextSettings.enabled;
    threshold.value=String(savedContextSettings.thresholdTokens);
    status.textContent='';
    enabled.disabled=threshold.disabled=save.disabled=false;
    syncCompactionSummary();
  }
  catch(error){
    if(serial===contextSettingsSerial){
      status.textContent=error.message;
      const pill=byId('earlyCompactionSummary');
      if(pill){pill.textContent=settingsText('读取失败','Load failed');pill.className='cp-compaction-pill is-error';}
    }
  }
}
byId('contextSettingsForm').addEventListener('submit',async event=>{
  event.preventDefault();const serial=++contextSettingsSerial,save=byId('saveContextSettings'),status=byId('contextSettingsStatus');save.disabled=true;
  const payload={enabled:byId('earlyCompactionEnabled').checked,thresholdTokens:Number(byId('earlyCompactionThreshold').value)};
  try{
    const saved=await window.__cwebAppBridge.api('/api/context-settings',{method:'PUT',body:JSON.stringify(payload)});
    if(serial!==contextSettingsSerial)return;
    savedContextSettings={enabled:Boolean(saved?.enabled??payload.enabled),thresholdTokens:Number(saved?.thresholdTokens??payload.thresholdTokens)};
    byId('earlyCompactionEnabled').checked=savedContextSettings.enabled;
    byId('earlyCompactionThreshold').value=String(savedContextSettings.thresholdTokens);
    status.textContent=settingsText('已保存。运行中的任务不会被中断。','Saved. Running tasks will not be interrupted.');
    syncCompactionSummary();
  }
  catch(error){if(serial===contextSettingsSerial)status.textContent=error.message}
  finally{if(serial===contextSettingsSerial)save.disabled=false}
});
renderCompactionPlatforms();
new MutationObserver(syncDynamicSettingsI18n).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});

let activeCapabilityPlatformFilter='all';

function maskEmailShort(email){
  const v=String(email||'').trim();
  if(!v)return '';
  const at=v.indexOf('@');
  if(at<=0)return v;
  return `${v.slice(0,Math.min(2,at))}…${v.slice(at)}`;
}

function humanizeModelSlug(raw){
  const s=String(raw||'').trim();if(!s)return 'Model';
  if(/[A-Z]/.test(s)&&s.includes(' '))return s;
  return s.replace(/-maas$/i,'').replace(/[-_:]+/g,' ').replace(/\b([a-z0-9.]+)\b/gi,w=>{
    const lw=w.toLowerCase();
    if(lw==='gpt')return 'GPT';if(lw==='oss')return 'OSS';if(lw==='qwen'||lw.startsWith('qwen'))return lw.replace(/^qwen/,'Qwen ');
    if(lw==='deepseek')return 'DeepSeek';if(lw==='gemini')return 'Gemini';if(lw==='gemma')return 'Gemma';if(lw==='grok')return 'Grok';
    if(lw==='claude')return 'Claude';if(lw==='minimax')return 'MiniMax';if(lw==='it')return 'IT';if(lw==='pro')return 'Pro';
    if(lw==='max')return 'Max';if(lw==='flash')return 'Flash';if(lw==='lite')return 'Lite';if(lw==='exp')return 'Exp';
    if(/^\d+b$/i.test(lw))return lw.toUpperCase();if(/^a\d+b$/i.test(lw))return lw.toUpperCase();if(/^v\d/i.test(lw))return 'V'+lw.slice(1);
    return lw.charAt(0).toUpperCase()+lw.slice(1);
  }).replace(/\s+/g,' ').trim();
}

function modelPlatformInfo(modelValue,optionText=''){
  const val=String(modelValue||'').trim();
  const rawText=String(optionText||val).replace(/\s*\((?:未登录|Unauthenticated)\)\s*$/i,'').replace(/\s*·\s*未登录\)?$/,'').trim();
  const dotParts=rawText.includes(' · ')?rawText.split(' · '):null;
  const cleanFromDot=dotParts&&dotParts.length>=2?dotParts.slice(1).join(' · ').trim():'';
  const cleanLabel=(cleanFromDot||rawText.replace(/\((?:Antigravity|DeepSeek|DSH).*\)$/i,'').trim()||val);
  if(val.startsWith('agy/')){
    return { platformKey:'agy', badge:'AGY', platformName:'Google Antigravity', modelLabel:cleanLabel||humanizeModelSlug(val.slice(4)) };
  }
  if(val.startsWith('dsh/')){
    return { platformKey:'dsh', badge:'DSH', platformName:'DeepSeek Harness', modelLabel:cleanLabel||humanizeModelSlug(val.slice(4)) };
  }
  const companion=companions[companionKeyForModel(val)];
  if(companion){
    const {name:badge,provider}=companion;
    const platformName=`${provider} ${badge}`;
    return { platformKey:'companion', badge, platformName, modelLabel:`${badge} (${provider})` };
  }
  if(/^custom\/[^/]+\/.+/.test(val)){
    const parts=val.split('/'),provId=parts[1]||'custom',subId=parts.slice(2).join('/');
    const normProv=(raw)=>{
      const t=String(raw||'').trim();
      if((!t||/^(?:new\s*api|new[-_]?api|custom)$/i.test(t))&&(!provId||/^new[-_]?api$/i.test(provId)||/^new\s*api$/i.test(t)))return 'Harness';
      return t||provId||'Harness';
    };
    if(dotParts&&dotParts.length>=2){
      const pName=normProv(dotParts[0]);
      const mLabel=dotParts.slice(1).join(' · ').trim()||humanizeModelSlug(subId);
      return { platformKey:'custom', badge:pName, platformName:pName, modelLabel:mLabel===subId?humanizeModelSlug(subId):mLabel };
    }
    const match=rawText.match(/^(.*)\(([^()]*)\)\s*$/);
    const pName=normProv(match?.[2]);
    const rawM=(match?.[1]||subId).trim();
    return { platformKey:'custom', badge:pName, platformName:pName, modelLabel:rawM===subId?humanizeModelSlug(subId):rawM };
  }
  return { platformKey:'codex', badge:'Codex', platformName:'OpenAI Codex', modelLabel:cleanLabel };
}

function formatUnifiedOptionLabel(modelValue,displayName){
  const raw=String(displayName||'').trim();
  const unauthed=/\(未登录\)|\(unauthenticated\)/i.test(raw);
  const info=modelPlatformInfo(modelValue,raw);
  const suffix=unauthed?settingsText(' (未登录)',' (Unauthenticated)'):'';
  return {
    text:info.platformKey==='companion'?info.modelLabel:`${info.badge} · ${info.modelLabel}${suffix}`,
    cleanTitle:info.modelLabel,
    platform:info.platformKey,
    badge:info.badge,
  };
}

function syncComposerPlaceholderForModel(){
  const select=byId('modelSelect');
  const prompt=byId('prompt');
  if(!select||!prompt)return;
  const opt=select.selectedOptions?.[0];
  const info=modelPlatformInfo(select.value,opt?.textContent||select.value);
  if(opt?.dataset?.cleanTitle)info.modelLabel=opt.dataset.cleanTitle;
  select.dataset.platform=info.platformKey;
  select.dataset.companion=companionKeyForModel(select.value);
  prompt.placeholder=select.value
    ?settingsText(`给 ${info.modelLabel} 发送消息…`,`Message ${info.modelLabel}…`)
    :settingsText('发送消息…','Send a message…');
  const label=byId('selectedModelLabel'),icon=byId('selectedModelIcon');
  if(label)label.textContent=opt?.textContent||settingsText('选择模型','Choose a model');
  if(icon){
    setModelIcon(icon,info.platformKey,select.value);
    icon.hidden=!select.value;
  }
}
// Programmatic changes (thread restore, server settings, catalog and language)
// do not dispatch a native select change. Keep every projection on the same value.
window.addEventListener('cweb:models-rendered',syncComposerPlaceholderForModel);

// Real model-switching feedback: toast + timeline switch banner + composer placeholder
const modelSelectNode=byId('modelSelect');
if(modelSelectNode){
  modelSelectNode.addEventListener('change',()=>{
    if(!modelSelectNode.value)return;
    const opt=modelSelectNode.selectedOptions?.[0];
    const info=modelPlatformInfo(modelSelectNode.value,opt?.textContent||modelSelectNode.value);
    if(opt?.dataset?.cleanTitle)info.modelLabel=opt.dataset.cleanTitle;
    syncComposerPlaceholderForModel();
    const displayTarget=info.platformKey==='companion'?info.modelLabel:`${info.platformName} · ${info.modelLabel}`;
    const timeline=byId('timeline');
    if(timeline&&!timeline.classList.contains('hidden')){
      let banner=timeline.querySelector('.model-switch-banner');
      if(banner)banner.remove();
      banner=document.createElement('div');
      banner.className='model-switch-banner';
      banner.setAttribute('role','status');
      const icon=document.createElement('span');
      icon.className='model-switch-icon';
      icon.textContent='⇄';
      const copy=document.createElement('span');
      copy.className='model-switch-copy';
      const text=document.createElement('span');
      text.textContent=settingsText('已切换当前会话模型为 ','Active model switched to ');
      const strong=document.createElement('strong');
      strong.textContent=displayTarget;
      const suffix=document.createElement('span');
      suffix.textContent=settingsText(' · 下次发送时交接近期上下文',' · Recent context handed off on next send');
      copy.append(text,strong,suffix);
      banner.append(icon,copy);
      timeline.append(banner);
      timeline.scrollTop=timeline.scrollHeight;
    }else{
      const msg=settingsText(
        `已切换默认模型至 ${displayTarget}`,
        `Default model switched to ${displayTarget}`
      );
      window.__cwebAppBridge?.toast?.(msg);
    }
  });
}

function syncExternalModelsToDropdown(models){
  if(!Array.isArray(models)||!models.length)return;
  const byModelId=new Map(models.map(m=>[String(m.model||m.id||''),m]));
  const appState=window.__cwebAppBridge?.getState?.();
  if(Array.isArray(appState?.models)){
    for(const item of appState.models){
      const key=String(item?.model||item?.id||'');
      const updated=byModelId.get(key);
      if(updated){
        if(updated.displayName)item.displayName=updated.displayName;
        if(Array.isArray(updated.supportedReasoningEfforts))item.supportedReasoningEfforts=updated.supportedReasoningEfforts;
        if(updated.defaultReasoningEffort!==undefined)item.defaultReasoningEffort=updated.defaultReasoningEffort;
        if(updated.contextWindow!==undefined)item.contextWindow=updated.contextWindow;
      }
    }
  }
  const select=byId('modelSelect');
  if(select?.options){
    for(const opt of select.options){
      const updated=byModelId.get(String(opt.value||''));
      if(updated&&updated.displayName){
        const formatted=formatUnifiedOptionLabel(opt.value,updated.displayName);
        opt.textContent=formatted.text;
        opt.dataset.cleanTitle=formatted.cleanTitle;
        opt.dataset.platform=formatted.platform;
        opt.dataset.badge=formatted.badge;
      }
    }
  }
  syncComposerPlaceholderForModel();
}

function setPlatformFeedback(msg,isError=false){
  const node=byId('platformAuthFeedback');
  if(!node)return;
  node.textContent=msg||'';
  node.classList.toggle('error',Boolean(isError));
}

function renderPlatformAuth(data){
  if(!data||typeof data!=='object')return;
  latestExternalAuthData=data;
  renderCompactionPlatforms(data);
  syncExternalModelsToDropdown(data.models);
  window.dispatchEvent(new CustomEvent('cweb:external-auth-updated',{detail:data}));

  // 1. OpenAI Codex (optional peer engine)
  const codex=data.codex||{};
  const codexDisabled=codex.enabled===false;
  const codexUnavailable=!codexDisabled&&codex.available===false;
  const codexBadge=byId('codexAuthBadge');
  const codexLogin=byId('codexOAuthLoginBtn');
  const codexUrl=byId('codexOAuthUrlLink');
  const codexLogout=byId('codexOAuthLogoutBtn');
  if(codexBadge){
    if(codexDisabled){
      codexBadge.textContent=settingsText('已停用 · 可选引擎','Disabled · Optional engine');
      codexBadge.className='platform-auth-status is-disabled';
    }else if(codexUnavailable){
      codexBadge.textContent=settingsText('运行时不可用 · 可选引擎','Runtime unavailable · Optional');
      codexBadge.className='platform-auth-status is-error';
    }else if(codex.authenticated){
      const parts=[settingsText('已登录','Signed in')];
      if(codex.planType)parts.push(codex.planType);
      if(codex.email)parts.push(maskEmailShort(codex.email));
      codexBadge.textContent=parts.join(' · ');
      codexBadge.className='platform-auth-status is-authed';
    }else{
      codexBadge.textContent=settingsText('未登录','Not signed in');
      codexBadge.className='platform-auth-status';
    }
  }
  if(codexLogin)codexLogin.hidden=Boolean(codex.authenticated||codexDisabled||codexUnavailable);
  if(codexUrl&&(codexDisabled||codexUnavailable))codexUrl.hidden=true;
  if(codexLogout)codexLogout.hidden=Boolean(!codex.authenticated||codexDisabled||codexUnavailable);

  // 2. Google Antigravity
  const agy=data.agy||{};
  const agyBadge=byId('agyAuthBadge');
  const agyLogin=byId('agyOAuthLoginBtn');
  const agyLogout=byId('agyOAuthLogoutBtn');
  const agyBox=byId('agyOAuthFlowBox');
  const agyLink=byId('agyOAuthUrlLink');
  if(agyBadge){
    if(!agy.installed){
      agyBadge.textContent=settingsText('CLI 未安装','CLI not installed');
      agyBadge.className='platform-auth-status is-error';
    }else if(agy.authenticated){
      const parts=[settingsText('已登录','Signed in'),'Google OAuth'];
      if(agy.email)parts.push(maskEmailShort(agy.email));
      agyBadge.textContent=parts.join(' · ');
      agyBadge.className='platform-auth-status is-authed';
    }else if(agy.pendingLogin){
      agyBadge.textContent=settingsText('等待粘贴回调 URL / 授权码…','Waiting for callback code…');
      agyBadge.className='platform-auth-status is-pending';
    }else{
      agyBadge.textContent=settingsText('未登录','Not signed in');
      agyBadge.className='platform-auth-status';
    }
  }
  if(agyLogin)agyLogin.hidden=Boolean(agy.authenticated);
  if(agyLogout)agyLogout.hidden=!(agy.authenticated||agy.pendingLogin);
  if(agyBox){
    const showBox=Boolean(agy.pendingLogin&&agy.authUrl);
    agyBox.hidden=!showBox;
    if(showBox&&agyLink)agyLink.href=agy.authUrl;
  }
}

async function loadPlatformAuthStatus(silent=false,forceRefresh=false){
  if(!window.__cwebAppBridge?.api)return null;
  if(!silent)setPlatformFeedback('');
  try{
    const data=await window.__cwebAppBridge.api(forceRefresh?'/api/external-auth?refresh=1':'/api/external-auth');
    renderPlatformAuth(data);
    return data;
  }catch(error){
    if(!silent)setPlatformFeedback(error.message,true);
    return null;
  }
}

async function runPlatformAuthAction(payload,button){
  if(!window.__cwebAppBridge?.api)return null;
  if(button)button.disabled=true;
  setPlatformFeedback(settingsText('正在处理 OAuth 请求…','Processing OAuth request…'));
  try{
    const data=await window.__cwebAppBridge.api('/api/external-auth',{
      method:'POST',
      body:JSON.stringify(payload),
    });
    renderPlatformAuth(data);
    return data;
  }catch(error){
    setPlatformFeedback(error.message,true);
    return null;
  }finally{
    if(button)button.disabled=false;
  }
}

byId('refreshPlatformAuth')?.addEventListener('click',()=>void loadPlatformAuthStatus());

byId('codexOAuthLoginBtn')?.addEventListener('click',async event=>{
  const data=await runPlatformAuthAction({action:'codex-login'},event.currentTarget);
  if(!data)return;
  const url=data?.result?.authUrl;
  const link=byId('codexOAuthUrlLink');
  if(url){
    if(link){link.href=url;link.hidden=false;}
    try{window.open(url,'_blank','noopener,noreferrer')}catch{}
    setPlatformFeedback(settingsText('已生成 OpenAI ChatGPT OAuth 授权链接，请在浏览器完成登录。','OpenAI ChatGPT OAuth link generated. Complete sign-in in your browser.'));
  }else{
    setPlatformFeedback(data?.result?.error||settingsText('⚠️ 未能生成 OpenAI ChatGPT OAuth 授权链接，请稍后重试。','⚠️ Failed to generate OpenAI ChatGPT OAuth link. Please retry.'),true);
  }
});

byId('codexOAuthLogoutBtn')?.addEventListener('click',async event=>{
  await runPlatformAuthAction({action:'codex-logout'},event.currentTarget);
  const link=byId('codexOAuthUrlLink');
  if(link)link.hidden=true;
  setPlatformFeedback(settingsText('已退出 OpenAI Codex 账号。','Signed out of OpenAI Codex.'));
});

byId('agyOAuthLoginBtn')?.addEventListener('click',async event=>{
  const data=await runPlatformAuthAction({action:'agy-login'},event.currentTarget);
  if(!data)return;
  const url=data?.agy?.authUrl||data?.result?.authUrl;
  if(url){
    try{window.open(url,'_blank','noopener,noreferrer')}catch{}
    setPlatformFeedback(settingsText('已打开 Google Antigravity OAuth 授权页，授权后请将回调 URL 或授权码粘贴到下方输入框并点击「确认提交」。','Opened Google Antigravity OAuth page. Paste the callback URL or code below and click Submit.'));
    byId('agyOAuthCodeInput')?.focus();
  }else{
    setPlatformFeedback(data?.result?.error||settingsText('⚠️ 无法获取 Google Antigravity OAuth 授权链接，请稍后重试。','⚠️ Failed to get Google Antigravity OAuth link. Please retry.'),true);
  }
});

byId('agyOAuthSubmitBtn')?.addEventListener('click',async event=>{
  const input=byId('agyOAuthCodeInput');
  const code=String(input?.value||'').trim();
  if(!code){input?.focus();return;}
  const data=await runPlatformAuthAction({action:'agy-submit-code',code},event.currentTarget);
  if(data?.agy?.authenticated){
    if(input)input.value='';
    setPlatformFeedback(settingsText('✅ Google Antigravity OAuth 登录成功！模型下拉框已移除「未登录」标记。','✅ Google Antigravity OAuth login succeeded!'));
  }else if(data){
    setPlatformFeedback(data?.result?.error||settingsText('⚠️ 授权码验证未通过，请重新点击「OAuth 登录」获取新链接。','⚠️ Authorization code verification failed. Please start a new login.'),true);
  }
});

byId('agyOAuthLogoutBtn')?.addEventListener('click',async event=>{
  await runPlatformAuthAction({action:'agy-logout'},event.currentTarget);
  setPlatformFeedback(settingsText('已清除 Google Antigravity OAuth 登录凭证。','Cleared Google Antigravity OAuth credentials.'));
});

byId('openAppSettings')?.addEventListener('click',()=>{
  setCompactionExpanded(false);
  void loadContextSettings();
  void loadPlatformAuthStatus();
});

// ============================================================================
// Sync external platform auth/quota cache when #accountUsageModal refreshes
// (The multi-channel overview & Colab GPU panel is owned by usage-billing.js)
// ============================================================================
window.addEventListener('cweb:account-usage-rendered',event=>{
  const force=Boolean(event?.detail?.force);
  if(force||!latestExternalAuthData?.usage){
    void loadPlatformAuthStatus(true,force);
  }
});

// ============================================================================
// Platform-Distinguished Tools & Extensions Drawer (#extensionsView)
// Event-driven ('cweb:capabilities-rendered') — ZERO MutationObserver!
// ============================================================================
const CAPABILITY_PLATFORMS={
  codex:{zh:'OpenAI Codex',en:'OpenAI Codex',short:'Codex',icon:'/platform-icons/codex.svg'},
  agy:{zh:'Antigravity',en:'Antigravity',short:'Antigravity',icon:'/platform-icons/antigravity.svg'},
  dsh:{zh:'DeepSeek',en:'DeepSeek',short:'DeepSeek',icon:'/platform-icons/deepseek.svg'},
};

let capabilitySearchQuery='';
let lastCapabilitySyncAt=0;
let capabilityRefreshing=false;
let latestCwebChatgptStatus=null;
let latestCwebChatgptError='';
let cwebChatgptLoadInFlight=null;

function platformLabel(platform){
  const spec=CAPABILITY_PLATFORMS[platform];
  if(spec)return settingsText(spec.zh,spec.en);
  if(platform==='shared')return settingsText('跨平台共享','Shared');
  return settingsText('工作台','Workspace');
}

function platformShortLabel(platform){
  const spec=CAPABILITY_PLATFORMS[platform];
  if(spec)return spec.short;
  if(platform==='shared')return settingsText('共享','Shared');
  return settingsText('工作台','Workspace');
}

function createCapabilityIcon(platform,size=16){
  if(platform==='shared'||platform==='multi'){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('width',String(size));
    svg.setAttribute('height',String(size));
    svg.setAttribute('aria-hidden','true');
    svg.setAttribute('focusable','false');
    svg.classList.add('capability-svg-icon');
    svg.innerHTML='<circle cx="12" cy="12" r="2.75"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M9.8 10.3 6.7 7.5M14.2 10.3l3.1-2.8M9.8 13.7l-3.1 2.8M14.2 13.7l3.1 2.8"/>';
    return svg;
  }
  const spec=CAPABILITY_PLATFORMS[platform];
  const img=document.createElement('img');
  img.className=`capability-platform-icon is-${platform||'codex'}`;
  img.src=spec?.icon||'/platform-icons/codex.svg';
  img.alt='';
  img.width=size;
  img.height=size;
  img.setAttribute('aria-hidden','true');
  return img;
}

function createCapabilityChip(text,variant='neutral',title=''){
  const chip=document.createElement('span');
  chip.className=`capability-chip is-${variant}`;
  if(variant==='direct'||variant==='fallback'||variant==='error'||variant==='warn'){
    const dot=document.createElement('span');
    dot.className='capability-dot';
    dot.setAttribute('aria-hidden','true');
    chip.append(dot);
  }
  const span=document.createElement('span');
  span.textContent=text;
  chip.append(span);
  if(title)chip.title=title;
  return chip;
}

function createPlatformChip(platform){
  const chip=document.createElement('span');
  chip.className=`capability-chip is-platform is-${platform||'codex'}`;
  chip.append(createCapabilityIcon(platform,13));
  const label=document.createElement('span');
  label.textContent=platformShortLabel(platform);
  chip.append(label);
  return chip;
}

function createStatePill(tone,text){
  const badge=document.createElement('span');
  badge.className=`capability-state ${tone}`;
  const dot=document.createElement('span');
  dot.className='capability-state-dot';
  dot.setAttribute('aria-hidden','true');
  const label=document.createElement('span');
  label.textContent=text;
  badge.append(dot,label);
  return badge;
}

function skillScopeLabel(scope){
  if(scope==='workspace')return settingsText('工作区','Workspace');
  if(scope==='global')return settingsText('全局','Global');
  if(scope==='shared')return settingsText('跨工具','Cross-tool');
  if(scope==='native')return settingsText('原生','Native');
  return '';
}

function formatSyncTime(ts){
  if(!Number.isFinite(ts)||ts<=0)return '';
  try{
    return new Date(ts).toLocaleTimeString(document.documentElement.lang.startsWith('en')?'en-US':'zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
  }catch{return '';}
}

function collapseAllCapabilityGroups(){
  const container=byId('capabilityCards');
  if(!container)return;
  for(const group of container.querySelectorAll(':scope > details.capability-group')){
    group.open=false;
  }
  syncCapabilityExpandToggle();
}

function syncCapabilityExpandToggle(){
  const btn=byId('capabilityExpandToggle');
  const container=byId('capabilityCards');
  if(!btn||!container)return;
  const visible=[...container.querySelectorAll(':scope > details.capability-group:not([hidden])')];
  const anyClosed=visible.some(g=>!g.open);
  const allOpen=visible.length>0&&!anyClosed;
  btn.dataset.expanded=String(allOpen);
  btn.disabled=visible.length===0;
  btn.textContent=allOpen
    ?settingsText('收起全部','Collapse all')
    :settingsText('展开全部','Expand all');
}

function syncCapabilitySearchUi(){
  const input=byId('capabilitySearch');
  const clear=byId('capabilitySearchClear');
  if(input){
    input.placeholder=settingsText('搜索 MCP、工具、技能、插件或模型…','Search MCPs, tools, skills, plugins, or models…');
    input.setAttribute('aria-label',settingsText('搜索能力','Search capabilities'));
  }
  if(clear)clear.hidden=!capabilitySearchQuery;
}

async function loadCwebChatgptStatus(force=false){
  const scopeKey=String(window.__cwebAppBridge?.getScope?.()?.collection||'');
  if(latestCwebChatgptStatus?._scopeKey!==scopeKey)latestCwebChatgptStatus=null;
  if(!force&&!latestCwebChatgptError&&latestCwebChatgptStatus&&Date.now()-latestCwebChatgptStatus._readAt<30000){
    return latestCwebChatgptStatus;
  }
  if(!force&&cwebChatgptLoadInFlight?.scopeKey===scopeKey)return cwebChatgptLoadInFlight;
  const path=force?`/api/mcp/chatgpt/status?refresh=1&_ts=${Date.now()}`:'/api/mcp/chatgpt/status';
  const task=window.__cwebAppBridge.api(path).then(data=>{
    if(cwebChatgptLoadInFlight!==task||scopeKey!==String(window.__cwebAppBridge?.getScope?.()?.collection||''))return null;
    if(!Array.isArray(data?.subMcps))throw Error('Invalid MCP status');
    latestCwebChatgptStatus={...data,_scopeKey:scopeKey,_readAt:Date.now()};
    latestCwebChatgptError='';
    lastCapabilitySyncAt=Date.now();
    return latestCwebChatgptStatus;
  }).catch(err=>{
    if(cwebChatgptLoadInFlight!==task||scopeKey!==String(window.__cwebAppBridge?.getScope?.()?.collection||''))return null;
    latestCwebChatgptError=String(err?.message||'Failed to load cweb_chatgpt status');
    return latestCwebChatgptStatus;
  });
  task.scopeKey=scopeKey;
  cwebChatgptLoadInFlight=task;
  try{return await task;}finally{if(cwebChatgptLoadInFlight===task)cwebChatgptLoadInFlight=null;}
}

function classifyCwebSubMcp(sub){
  if(sub?.direct)return 'direct';
  if(sub?.server==='codex_apps')return 'fallback';
  return 'codex_mcp';
}

function summarizeCwebSubMcps(){
  const subs=Array.isArray(latestCwebChatgptStatus?.subMcps)?latestCwebChatgptStatus.subMcps:[];
  const directSubs=subs.filter(s=>classifyCwebSubMcp(s)==='direct');
  const codexMcpSubs=subs.filter(s=>classifyCwebSubMcp(s)==='codex_mcp');
  const fallbackSubs=subs.filter(s=>classifyCwebSubMcp(s)==='fallback');
  const upstreamErrors=Array.isArray(latestCwebChatgptStatus?.upstreamErrors)?latestCwebChatgptStatus.upstreamErrors:[];
  const totalTools=Number.isFinite(latestCwebChatgptStatus?.totalTools)
    ?latestCwebChatgptStatus.totalTools
    :subs.reduce((acc,s)=>acc+(Number(s?.toolCount)||0),0);
  return {subs,directSubs,codexMcpSubs,fallbackSubs,upstreamErrors,totalSubMcps:subs.length,totalTools};
}

function resolveSharedMcpPlatforms(container,capData,cwebSummary){
  const platforms=[];
  const codexActive=latestExternalAuthData?.codex?.enabled!==false&&latestExternalAuthData?.codex?.available!==false;
  const hasCodexMcp=codexActive&&Boolean(
    container?.querySelector(':scope > details.capability-group[data-capability-group="mcp"], :scope > details.capability-group[data-capability-group="apps"]')
    ||cwebSummary.subs.length>0
  );
  if(hasCodexMcp)platforms.push('codex');
  for(const p of ['agy','dsh']){
    const mcps=Array.isArray(capData?.[p]?.mcp)?capData[p].mcp:[];
    if(mcps.some(m=>m?.id==='cweb_chatgpt'||String(m?.name||'').includes('cweb_chatgpt'))){
      platforms.push(p);
    }
  }
  return platforms.length?platforms:(codexActive?['codex']:['shared']);
}

function formatCwebGatewaySummary(cwebSummary){
  const parts=[];
  if(cwebSummary.directSubs.length){
    parts.push(settingsText(`${cwebSummary.directSubs.length} 直连`,`${cwebSummary.directSubs.length} direct`));
  }
  if(cwebSummary.codexMcpSubs.length){
    parts.push(settingsText(`${cwebSummary.codexMcpSubs.length} Codex 托管`,`${cwebSummary.codexMcpSubs.length} Codex MCP`));
  }
  if(cwebSummary.fallbackSubs.length){
    parts.push(settingsText(`${cwebSummary.fallbackSubs.length} 兜底`,`${cwebSummary.fallbackSubs.length} fallback`));
  }
  if(cwebSummary.upstreamErrors.length){
    parts.push(settingsText(`${cwebSummary.upstreamErrors.length} 异常`,`${cwebSummary.upstreamErrors.length} error`));
  }
  if(cwebSummary.totalTools>0){
    parts.push(settingsText(`${cwebSummary.totalTools} 工具`,`${cwebSummary.totalTools} tools`));
  }
  return parts.join(' · ');
}

function buildCwebGatewayDescription(cwebSummary){
  const chunks=[];
  if(cwebSummary.directSubs.length){
    const names=cwebSummary.directSubs.map(s=>`${s.name}(${s.toolCount||0})`).join(settingsText('、',', '));
    chunks.push(settingsText(
      `服务器直连 ${cwebSummary.directSubs.length} 个：${names}`,
      `${cwebSummary.directSubs.length} direct server upstreams: ${names}`
    ));
  }
  if(cwebSummary.codexMcpSubs.length){
    const names=cwebSummary.codexMcpSubs.map(s=>`${s.name}(${s.toolCount||0})`).join(settingsText('、',', '));
    chunks.push(settingsText(
      `Codex 托管 MCP ${cwebSummary.codexMcpSubs.length} 个：${names}`,
      `${cwebSummary.codexMcpSubs.length} Codex managed MCP: ${names}`
    ));
  }
  if(cwebSummary.fallbackSubs.length){
    const names=cwebSummary.fallbackSubs.map(s=>`${s.name}(${s.toolCount||0})`).join(settingsText('、',', '));
    chunks.push(settingsText(
      `ChatGPT 兜底 ${cwebSummary.fallbackSubs.length} 个：${names}`,
      `${cwebSummary.fallbackSubs.length} ChatGPT fallback: ${names}`
    ));
  }
  if(!chunks.length){
    return settingsText('尚未发现可用子 MCP，点击右上角刷新同步最新配置。','No sub-MCPs discovered yet; refresh to sync live configuration.');
  }
  const suffix=settingsText(
    `共 ${cwebSummary.totalTools} 个工具`,
    `${cwebSummary.totalTools} tools total`
  );
  return `${chunks.join(settingsText('；','; '))}（${suffix}）`;
}

function buildExternalCapabilityGroups(capData,container,cwebSummary){
  const groups=[];
  const agy=capData?.agy||{};
  const dsh=capData?.dsh||{};

  if(cwebSummary.subs.length||cwebSummary.upstreamErrors.length){
    const sharedPlatforms=resolveSharedMcpPlatforms(container,capData,cwebSummary);
    groups.push({
      id:'cweb-sub-mcps',
      featured:true,
      category:'mcp',
      platform:'shared',
      sharedPlatforms,
      titleZh:'统一 MCP 网关 (cweb_chatgpt)',
      titleEn:'Unified MCP Gateway (cweb_chatgpt)',
      detailZh:formatCwebGatewaySummary(cwebSummary)||`${cwebSummary.subs.length} 个子服务`,
      detailEn:formatCwebGatewaySummary(cwebSummary)||`${cwebSummary.subs.length} sub-servers`,
      method:[
        cwebSummary.directSubs.length?'/etc/cweb-chatgpt/upstreams.json (direct)':'',
        cwebSummary.codexMcpSubs.length?'codex mcp':'',
        cwebSummary.fallbackSubs.length?'codex_apps fallback':'',
      ].filter(Boolean).join(' · ')||'/etc/cweb-chatgpt/upstreams.json',
      rows:[
        ...cwebSummary.subs.map(sub=>{
          const routeKind=classifyCwebSubMcp(sub);
          const isDirect=routeKind==='direct';
          const isCodexMcp=routeKind==='codex_mcp';
          const toolNames=Array.isArray(sub.tools)&&sub.tools.length
            ?sub.tools.map(t=>t.originalName||t.title||t.name).join(', ')
            :'';
          return {
            id:`sub:${sub.id}`,
            name:sub.name||sub.id,
            platform:'shared',
            sharedPlatforms,
            kind:'mcp-sub',
            directMode:isDirect,
            toolCount:Number(sub.toolCount)||0,
            ready:!latestCwebChatgptError,
            statusTone:latestCwebChatgptError?'warn':isDirect||isCodexMcp?'ready':'fallback',
            statusTextZh:latestCwebChatgptError?'缓存 · 状态未知':isDirect?'本机直连':(isCodexMcp?'Codex 托管':'ChatGPT 兜底'),
            statusTextEn:latestCwebChatgptError?'Cached · unknown':isDirect?'Direct':(isCodexMcp?'Codex MCP':'ChatGPT fallback'),
            description:sub.description
              ?String(sub.description).slice(0,200)
              :(isDirect
                ?settingsText('由本机服务器直接连接并缓存工具定义，不依赖 ChatGPT。','Connected directly from server upstreams without ChatGPT dependency.')
                :(isCodexMcp
                  ?settingsText('经由 Codex App Server 托管的 MCP 服务路由。','Routed via Codex App Server managed MCP server.')
                  :settingsText('经由已授权 ChatGPT 连接器兜底路由。','Routed via authorized ChatGPT account connector fallback.'))),
            technical:[
              `${isDirect?'direct':(isCodexMcp?'mcp':'codex_apps')}:${sub.server||sub.id} · ${sub.toolCount||0} tools`,
              toolNames?`tools: ${toolNames}`:'',
            ].filter(Boolean).join('\n'),
            searchExtra:Array.isArray(sub.tools)?sub.tools.map(t=>[t.name,t.originalName,t.title].filter(Boolean).join(' ')).join(' '):'',
          };
        }),
        ...cwebSummary.upstreamErrors.map(err=>({
          id:`sub-err:${err.id}`,
          name:String(err.id||'upstream'),
          platform:'shared',
          sharedPlatforms,
          kind:'mcp-error',
          directMode:true,
          isError:true,
          toolCount:0,
          ready:false,
          statusTone:'unavailable',
          statusTextZh:'直连异常',
          statusTextEn:'Upstream error',
          description:settingsText(
            `直连上游拉取失败：${String(err.error||'未知错误').slice(0,200)}`,
            `Direct upstream fetch failed: ${String(err.error||'unknown error').slice(0,200)}`
          ),
          technical:`direct-error:${err.id}`,
        })),
      ],
    });
  }

  const extMcp=[...(agy.mcp||[]),...(dsh.mcp||[])];
  if(extMcp.length){
    const techSources=[...new Set(extMcp.map(r=>r.technical).filter(Boolean))].join(' · ');
    groups.push({
      id:'ext-mcp',
      category:'mcp',
      platform:'multi',
      titleZh:'跨引擎 MCP 挂载配置',
      titleEn:'Engine MCP mounts',
      method:techSources||'engine mcp config',
      rows:extMcp.map(r=>{
        const isCweb=r.id==='cweb_chatgpt'||String(r.name||'').includes('cweb_chatgpt');
        return {
          ...r,
          kind:'mcp',
          isCwebHub:isCweb,
          toolCount:isCweb?cwebSummary.totalTools:0,
          description:isCweb&&cwebSummary.subs.length
            ?buildCwebGatewayDescription(cwebSummary)
            :(r.description||''),
        };
      }),
    });
  }

  if((agy.skills||[]).length){
    const agyHasCustom=agy.skills.some(s=>s.source&&s.source!=='builtin');
    groups.push({
      id:'agy-skills',
      category:'skills',
      platform:'agy',
      titleZh:agyHasCustom?'Antigravity 技能 (含工作区 / 跨工具)':'Antigravity 技能',
      titleEn:agyHasCustom?'Antigravity skills (workspace & shared)':'Antigravity skills',
      method:(agy.skillSources||[]).join(' · ')||'~/.gemini/antigravity-cli/builtin/skills',
      rows:agy.skills,
    });
  }
  if((agy.tools||[]).length){
    groups.push({
      id:'agy-tools',
      category:'models',
      platform:'agy',
      titleZh:'Antigravity 可用模型',
      titleEn:'Antigravity models',
      method:'agy acp --stdio',
      rows:agy.tools,
    });
  }
  if((dsh.skills||[]).length){
    groups.push({
      id:'dsh-skills',
      category:'skills',
      platform:'dsh',
      titleZh:'DeepSeek Harness 挂载技能',
      titleEn:'DeepSeek Harness skills',
      method:(dsh.skillSources||[]).join(' · ')||'~/.deepseek/skills',
      rows:dsh.skills,
    });
  }
  const dshPlugins=(dsh.tools||[]).filter(r=>r.kind==='plugin'||String(r.name||'').startsWith('Plugin:'));
  const dshModels=(dsh.tools||[]).filter(r=>!(r.kind==='plugin'||String(r.name||'').startsWith('Plugin:')));
  if(dshPlugins.length){
    groups.push({
      id:'dsh-plugins',
      category:'plugins',
      platform:'dsh',
      titleZh:'DeepSeek Harness 官方插件',
      titleEn:'DeepSeek Harness plugins',
      method:'@deepseek-ai/dsh builtin plugins',
      rows:dshPlugins.map(r=>({...r,name:String(r.name||'').replace(/^Plugin:\s*/i,''),kind:'plugin'})),
    });
  }
  if(dshModels.length){
    groups.push({
      id:'dsh-models',
      category:'models',
      platform:'dsh',
      titleZh:'DeepSeek Harness 可用模型',
      titleEn:'DeepSeek Harness models',
      method:'dsh --profile sdk',
      rows:dshModels,
    });
  }
  return groups;
}

function formatByteSizeCompact(bytes){
  const n=Number(bytes||0);
  if(!Number.isFinite(n)||n<=0)return '0 B';
  if(n>=1024*1024)return `${(n/(1024*1024)).toFixed(1)} MB`;
  if(n>=1024)return `${(n/1024).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
}

function formatIsoShortTime(iso){
  if(!iso)return '';
  try{
    const d=new Date(iso);
    if(Number.isNaN(d.getTime()))return '';
    return d.toLocaleString(document.documentElement.lang.startsWith('en')?'en-US':'zh-CN',{
      month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,
    });
  }catch{return '';}
}

function syncCwebSharedAppBadges(container,cwebSummary){
  const mountedById=new Map();
  for(const sub of cwebSummary.subs){
    if(sub?.id)mountedById.set(String(sub.id).trim(),sub);
    if(Array.isArray(sub?.matchedAppIds)){
      for(const aliasId of sub.matchedAppIds){
        const k=String(aliasId||'').trim();
        if(k&&!mountedById.has(k))mountedById.set(k,sub);
      }
    }
  }
  const appsGroup=container.querySelector(':scope > details.capability-group[data-capability-group="apps"]');
  if(!appsGroup)return cwebSummary.totalSubMcps;
  let matchedDirect=0;
  let matchedFallback=0;
  for(const row of appsGroup.querySelectorAll('.capability-row')){
    const rowName=row.querySelector('.capability-row-name');
    const rawRowId=String(row.dataset.capabilityRowId||row.querySelector('.capability-technical code')?.textContent||'');
    const id=rawRowId.split('·')[0].trim();
    const sub=id?mountedById.get(id):null;
    const isMounted=Boolean(sub&&(sub.direct||row.querySelector('.capability-state.ready')));
    for(const old of rowName?.querySelectorAll('.is-cweb-shared,.capability-chip.is-direct,.capability-chip.is-fallback')||[])old.remove();
    if(isMounted&&rowName){
      if(sub.direct)matchedDirect+=1;
      else matchedFallback+=1;
      const chip=createCapabilityChip(
        sub.direct
          ?settingsText(`直连 · ${sub.toolCount||0} 工具`,`Direct · ${sub.toolCount||0} tools`)
          :settingsText(`兜底 · ${sub.toolCount||0} 工具`,`Fallback · ${sub.toolCount||0} tools`),
        sub.direct?'direct':'fallback',
        sub.direct
          ?settingsText(`已由服务器直连（共 ${sub.toolCount||0} 个工具）`,`Direct server upstream (${sub.toolCount||0} tools)`)
          :settingsText(`经由 ChatGPT 连接器兜底（共 ${sub.toolCount||0} 个工具）`,`ChatGPT connector fallback (${sub.toolCount||0} tools)`)
      );
      rowName.append(chip);
    }
  }
  const detailNode=appsGroup.querySelector('.capability-group-detail');
  if(detailNode){
    if(!detailNode.dataset.baseDetail)detailNode.dataset.baseDetail=detailNode.textContent||'';
    const matchedTotal=matchedDirect+matchedFallback;
    if(matchedTotal>0){
      const parts=[];
      if(matchedDirect>0)parts.push(settingsText(`${matchedDirect} 直连`,`${matchedDirect} direct`));
      if(matchedFallback>0)parts.push(settingsText(`${matchedFallback} 兜底`,`${matchedFallback} fallback`));
      const extra=settingsText(`已接入网关 ${parts.join(' · ')}`,`${parts.join(' · ')} in gateway`);
      detailNode.textContent=`${detailNode.dataset.baseDetail} · ${extra}`;
    }else{
      detailNode.textContent=detailNode.dataset.baseDetail;
    }
  }
  return cwebSummary.totalSubMcps||(matchedDirect+matchedFallback);
}

function ensureCapabilityTitleSpan(node){
  if(!node||node.querySelector(':scope > .capability-title-text'))return;
  const first=node.firstChild;
  if(first&&first.nodeType===Node.TEXT_NODE){
    const span=document.createElement('span');
    span.className='capability-title-text';
    span.textContent=first.textContent;
    node.replaceChild(span,first);
  }
}

function enhanceCodexGroupAppearance(details){
  if(details.dataset.cwebStyled==='1')return;
  details.dataset.cwebStyled='1';
  details.dataset.platform='codex';
  const gid=details.dataset.capabilityGroup||'';
  details.dataset.capabilityCategory=gid==='mcp'||gid==='apps'?'mcp':(gid==='plugins'?'plugins':(gid==='skills'?'skills':'models'));
  details.open=false;

  const summary=details.querySelector(':scope > summary.capability-group-summary');
  if(summary&&!summary.querySelector(':scope > .capability-group-icon')){
    const iconWrap=document.createElement('span');
    iconWrap.className='capability-group-icon is-codex';
    iconWrap.append(createCapabilityIcon('codex',17));
    summary.prepend(iconWrap);
  }
  const labelNode=details.querySelector('.capability-group-label');
  if(labelNode)ensureCapabilityTitleSpan(labelNode);
  const stateNode=summary?.querySelector(':scope > .capability-state');
  if(stateNode&&!stateNode.querySelector('.capability-state-dot')){
    const txt=stateNode.textContent||'';
    const tone=stateNode.classList.contains('ready')?'ready':'unavailable';
    stateNode.replaceWith(createStatePill(tone,txt));
  }

  for(const row of details.querySelectorAll('.capability-row')){
    row.dataset.platform='codex';
    row.dataset.capabilityCategory=details.dataset.capabilityCategory;
    row.dataset.ready=row.querySelector(':scope > .capability-state.ready')?'1':'0';
    const rowName=row.querySelector('.capability-row-name');
    if(rowName)ensureCapabilityTitleSpan(rowName);
    const metaText=row.querySelector('.capability-row-meta')?.textContent||'';
    const toolMatch=metaText.match(/(\d+)\s*(?:工具|tools)/i);
    if(toolMatch)row.dataset.toolCount=toolMatch[1];
    const rowState=row.querySelector(':scope > .capability-state');
    if(rowState&&!rowState.querySelector('.capability-state-dot')){
      const txt=rowState.textContent||'';
      const tone=rowState.classList.contains('ready')?'ready':'unavailable';
      rowState.replaceWith(createStatePill(tone,txt));
    }
  }
}

function renderExternalGroupElement(group){
  const node=document.createElement('details');
  node.className=`capability-group${group.featured?' is-featured-gateway':''}${group.cardVariant?` ${group.cardVariant}`:''}`;
  node.dataset.cwebPlatformTagged='1';
  node.dataset.cwebExternalGroup='1';
  node.dataset.capabilityGroup=group.id;
  node.dataset.capabilityCategory=group.category||'models';
  const platformsInGroup=[...new Set(group.rows.map(r=>r.platform))];
  const groupPlat=group.platform||(platformsInGroup.length===1?platformsInGroup[0]:'multi');
  node.dataset.platform=groupPlat;
  if(Array.isArray(group.sharedPlatforms)&&group.sharedPlatforms.length){
    node.dataset.sharedPlatforms=group.sharedPlatforms.join(',');
  }
  node.open=false;

  const summary=document.createElement('summary');
  summary.className='capability-group-summary';

  const iconKind=group.iconKind||groupPlat;
  const iconWrap=document.createElement('span');
  iconWrap.className=`capability-group-icon is-${iconKind}`;
  iconWrap.append(createCapabilityIcon(iconKind,17));

  const copy=document.createElement('div');
  copy.className='capability-group-copy';
  const label=document.createElement('strong');
  label.className='capability-group-label';
  const labelText=document.createElement('span');
  labelText.className='capability-title-text';
  labelText.textContent=settingsText(group.titleZh,group.titleEn);
  label.append(labelText);
  if(group.badgeText){
    label.append(createCapabilityChip(group.badgeText,'neutral'));
  }

  const readyCount=group.rows.filter(r=>r.ready).length;
  const errCount=group.rows.filter(r=>r.isError).length;
  const unauthedCount=group.rows.filter(r=>r.statusKey==='capabilityNotLoggedIn').length;

  const detail=document.createElement('small');
  detail.className='capability-group-detail';
  if(group.detailZh||group.detailEn){
    detail.textContent=settingsText(group.detailZh||'',group.detailEn||'');
  }else{
    detail.textContent=readyCount===group.rows.length
      ?settingsText(`${group.rows.length} 项 · 全部就绪`,`${group.rows.length} items · all ready`)
      :settingsText(`${group.rows.length} 项 · ${readyCount} 项可用`,`${group.rows.length} items · ${readyCount} ready`);
  }
  copy.append(label,detail);

  let groupTone=group.stateTone||'unavailable';
  let groupStateText=group.stateTextZh||group.stateTextEn
    ?settingsText(group.stateTextZh||'',group.stateTextEn||'')
    :settingsText('暂不可用','Unavailable');
  if(!group.stateTone&&!group.stateTextZh&&!group.stateTextEn){
    if(errCount>0&&readyCount>0){
      groupTone='warn';
      groupStateText=settingsText(`${errCount} 项异常`,`${errCount} error`);
    }else if(errCount>0){
      groupTone='unavailable';
      groupStateText=settingsText('连接异常','Error');
    }else if(readyCount===group.rows.length&&readyCount>0){
      groupTone='ready';
      groupStateText=settingsText('已就绪','Ready');
    }else if(readyCount>0){
      groupTone='warn';
      groupStateText=settingsText('部分可用','Partial');
    }else if(unauthedCount>0){
      groupTone='warn';
      groupStateText=settingsText('待登录','Sign in');
    }
  }
  summary.append(iconWrap,copy,createStatePill(groupTone,groupStateText));

  const body=document.createElement('div');
  body.className='capability-group-body';
  for(const row of group.rows){
    const item=document.createElement('div');
    item.className=`capability-row${row.isError?' is-error':''}`;
    item.dataset.platform=row.platform||groupPlat;
    item.dataset.capabilityCategory=group.category||'models';
    item.dataset.ready=row.ready?'1':'0';
    if(row.isError)item.dataset.isError='1';
    if(row.toolCount)item.dataset.toolCount=String(row.toolCount);
    if(Array.isArray(row.sharedPlatforms)&&row.sharedPlatforms.length){
      item.dataset.sharedPlatforms=row.sharedPlatforms.join(',');
    }
    if(row.searchExtra)item.dataset.searchExtra=row.searchExtra;

    const rowCopy=document.createElement('div');
    rowCopy.className='capability-row-copy';
    const rowName=document.createElement('strong');
    rowName.className='capability-row-name';
    const rowTitle=document.createElement('span');
    rowTitle.className='capability-title-text';
    rowTitle.textContent=row.name;
    rowName.append(rowTitle);

    if(group.id==='cweb-sub-mcps'){
      if(!row.isError&&row.toolCount>0){
        rowName.append(createCapabilityChip(settingsText(`${row.toolCount} 工具`,`${row.toolCount} tools`),'count'));
      }
    }else if(groupPlat==='multi'){
      rowName.append(createPlatformChip(row.platform));
      if(row.isCwebHub&&row.toolCount>0){
        rowName.append(createCapabilityChip(settingsText(`${row.toolCount} 工具`,`${row.toolCount} tools`),'count'));
      }
    }else if(row.kind==='agent'){
      rowName.append(createCapabilityChip(settingsText('子代理','Sub-agent'),'neutral'));
    }else if(row.kind==='skill'&&row.source&&row.source!=='builtin'){
      const scopeTxt=skillScopeLabel(row.source);
      if(scopeTxt)rowName.append(createCapabilityChip(scopeTxt,'neutral'));
    }

    rowCopy.append(rowName);
    if(row.description){
      const meta=document.createElement('small');
      meta.className='capability-row-meta';
      meta.textContent=row.description;
      meta.title=row.description;
      rowCopy.append(meta);
    }

    const tone=row.statusTone||(row.statusKey==='capabilityNotLoggedIn'?'warn':(row.ready?'ready':'unavailable'));
    const statusText=row.statusTextZh||row.statusTextEn
      ?settingsText(row.statusTextZh||'',row.statusTextEn||'')
      :(row.statusKey==='capabilityNotLoggedIn'
        ?settingsText('未登录','Sign in')
        :row.ready?settingsText('可用','Active'):settingsText('不可用','Inactive'));
    item.append(rowCopy,createStatePill(tone,statusText));

    if(row.technical){
      const tech=document.createElement('details');
      tech.className='capability-technical';
      const techSum=document.createElement('summary');
      techSum.textContent=settingsText('技术标识','Technical details');
      const code=document.createElement('code');
      code.textContent=row.technical;
      tech.append(techSum,code);
      item.append(tech);
    }
    body.append(item);
  }
  const groupTech=document.createElement('details');
  groupTech.className='capability-group-technical';
  const groupTechSum=document.createElement('summary');
  groupTechSum.textContent=settingsText('来源与接口','Source & interface');
  const groupCode=document.createElement('code');
  groupCode.textContent=group.method;
  groupTech.append(groupTechSum,groupCode);
  body.append(groupTech);

  node.append(summary,body);
  return node;
}

function rowMatchesPlatform(row,filter){
  if(!filter||filter==='all')return true;
  const plat=row.dataset.platform||'codex';
  if(plat===filter)return true;
  if(plat==='shared'){
    const shared=String(row.dataset.sharedPlatforms||'').split(',').filter(Boolean);
    return shared.includes(filter);
  }
  return false;
}

function rowMatchesSearch(row,query){
  if(!query)return true;
  const hay=[
    row.querySelector('.capability-title-text')?.textContent||'',
    row.querySelector('.capability-row-meta')?.textContent||'',
    row.querySelector('.capability-technical code')?.textContent||'',
    row.dataset.searchExtra||'',
  ].join(' ').toLowerCase();
  return query.split(/\s+/).filter(Boolean).every(term=>hay.includes(term));
}

function renderDynamicPlatformTabs(container,capData,cwebSummary){
  const tabs=byId('capabilityPlatformTabs');
  if(!tabs)return [];
  const rows=[...container.querySelectorAll(':scope > details.capability-group .capability-row')];
  const ordered=['codex','agy','dsh'];
  const activePlatforms=[];
  for(const p of ordered){
    const count=rows.filter(r=>rowMatchesPlatform(r,p)).length;
    const cap=capData?.[p];
    const present=p==='codex'?count>0:Boolean(cap?.installed||count>0);
    if(!present)continue;
    let health='ok';
    let healthTitle='';
    if(p==='codex'&&cwebSummary.upstreamErrors.length>0){
      health='error';
      healthTitle=settingsText('部分直连上游异常','Some direct upstreams reported errors');
    }else if(cap&&cap.installed&&cap.authenticated===false){
      health='warn';
      healthTitle=settingsText('平台尚未登录','Platform sign-in required');
    }
    activePlatforms.push({id:p,count,health,healthTitle});
  }
  if(activeCapabilityPlatformFilter!=='all'&&!activePlatforms.some(p=>p.id===activeCapabilityPlatformFilter)){
    activeCapabilityPlatformFilter='all';
  }

  const allCount=rows.length;
  const frag=document.createDocumentFragment();
  const makeTab=({id,label,count,iconPlatform,health,healthTitle=''})=>{
    const btn=document.createElement('button');
    btn.type='button';
    const isActive=activeCapabilityPlatformFilter===id;
    btn.className=`capability-platform-tab${isActive?' active':''}`;
    btn.dataset.platformFilter=id;
    btn.setAttribute('role','tab');
    btn.setAttribute('aria-selected',String(isActive));
    if(iconPlatform)btn.append(createCapabilityIcon(iconPlatform,14));
    const txt=document.createElement('span');
    txt.className='capability-tab-label';
    txt.textContent=label;
    btn.append(txt);
    const num=document.createElement('span');
    num.className='capability-tab-count';
    num.textContent=String(count);
    btn.append(num);
    if(health==='warn'||health==='error'){
      const dot=document.createElement('span');
      dot.className=`capability-tab-health is-${health}`;
      dot.title=healthTitle||(health==='error'
        ?settingsText('部分直连上游异常','Some direct upstreams reported errors')
        :settingsText('平台尚未登录','Platform sign-in required'));
      btn.append(dot);
    }
    return btn;
  };
  frag.append(makeTab({
    id:'all',
    label:settingsText('全部','All'),
    count:allCount,
    iconPlatform:'',
    health:cwebSummary.upstreamErrors.length?'error':'ok',
  }));
  for(const p of activePlatforms){
    frag.append(makeTab({
      id:p.id,
      label:platformShortLabel(p.id),
      count:p.count,
      iconPlatform:p.id,
      health:p.health,
      healthTitle:p.healthTitle,
    }));
  }
  tabs.replaceChildren(frag);
  return activePlatforms;
}

function renderCapabilityAlerts(cwebSummary){
  const box=byId('capabilityAlerts');
  if(!box)return;
  const errs=cwebSummary.upstreamErrors||[];
  if(!errs.length&&!latestCwebChatgptError){
    box.hidden=true;
    box.replaceChildren();
    return;
  }
  box.hidden=false;
  const copy=document.createElement('div');
  copy.className='capability-alert-copy';
  const title=document.createElement('strong');
  const detail=document.createElement('small');
  if(errs.length){
    title.textContent=settingsText(
      `cweb_chatgpt 有 ${errs.length} 个直连上游拉取异常`,
      `${errs.length} direct upstream(s) failed to refresh`
    );
    detail.textContent=errs.map(e=>`${e.id}: ${String(e.error||'error').slice(0,110)}`).join(' · ');
  }else{
    title.textContent=settingsText('无法同步 cweb_chatgpt 网关状态','Could not sync cweb_chatgpt gateway status');
    detail.textContent=latestCwebChatgptError;
  }
  copy.append(title,detail);
  const retry=document.createElement('button');
  retry.type='button';
  retry.className='capability-alert-retry';
  retry.textContent=settingsText('重试','Retry');
  retry.addEventListener('click',()=>byId('refreshCapabilities')?.click());
  box.replaceChildren(copy,retry);
}

function renderCapabilityOverview(container,cwebSummary,activeFilter){
  const box=byId('capabilityOverview');
  if(!box)return;
  const visibleRows=[...container.querySelectorAll(':scope > details.capability-group:not([hidden]) .capability-row:not([hidden])')];
  if(!visibleRows.length&&!cwebSummary.subs.length){
    box.hidden=true;
    return;
  }
  const cwebGroupVisible=Boolean(container.querySelector(':scope > details.capability-group[data-capability-group="cweb-sub-mcps"]:not([hidden])'));
  const mcpRows=visibleRows.filter(r=>r.dataset.capabilityCategory==='mcp');
  const skillPluginRows=visibleRows.filter(r=>r.dataset.capabilityCategory==='skills'||r.dataset.capabilityCategory==='plugins');
  const modelRows=visibleRows.filter(r=>r.dataset.capabilityCategory==='models');
  const readyModels=modelRows.filter(r=>r.dataset.ready==='1').length;

  let mcpMain=String(mcpRows.length);
  let mcpSub=settingsText('当前可见项','visible');
  let toolTotal=0;
  if(cwebGroupVisible){
    mcpMain=String(cwebSummary.subs.length);
    mcpSub=settingsText(
      `${cwebSummary.directSubs.length} 直连${cwebSummary.fallbackSubs.length?` · ${cwebSummary.fallbackSubs.length} 兜底`:''}`,
      `${cwebSummary.directSubs.length} direct${cwebSummary.fallbackSubs.length?` · ${cwebSummary.fallbackSubs.length} fallback`:''}`
    );
    toolTotal=cwebSummary.totalTools;
  }else{
    for(const r of mcpRows)toolTotal+=Number(r.dataset.toolCount||0);
    mcpSub=activeFilter==='muse'
      ?settingsText('云端侧车','Cloud bridge')
      :settingsText('本机挂载','Configured');
  }

  const cards=[
    {
      label:cwebGroupVisible?settingsText('网关子 MCP','Gateway MCPs'):settingsText('MCP 服务','MCP servers'),
      value:mcpMain,
      sub:mcpSub,
      tone:cwebGroupVisible&&cwebSummary.upstreamErrors.length?'error':(cwebGroupVisible&&cwebSummary.directSubs.length?'ok':''),
    },
    {
      label:settingsText('可用工具','Tools'),
      value:String(toolTotal),
      sub:cwebGroupVisible?settingsText('统一路由暴露','Unified hub'):settingsText('当前范围','In view'),
      tone:'',
    },
    {
      label:settingsText('技能与插件','Skills & plugins'),
      value:String(skillPluginRows.length),
      sub:settingsText('磁盘实时发现','Discovered live'),
      tone:'',
    },
    {
      label:settingsText('模型与桥接','Models & bridges'),
      value:`${readyModels}/${modelRows.length}`,
      sub:readyModels===modelRows.length&&modelRows.length>0
        ?settingsText('全部就绪','All ready')
        :settingsText('含未登录项','Some need sign-in'),
      tone:modelRows.length>0&&readyModels<modelRows.length?'warn':'',
    },
  ];
  box.hidden=false;
  box.replaceChildren(...cards.map(c=>{
    const card=document.createElement('div');
    card.className=`capability-kpi${c.tone?` is-${c.tone}`:''}`;
    const k=document.createElement('span');
    k.className='capability-kpi-label';
    k.textContent=c.label;
    const v=document.createElement('strong');
    v.className='capability-kpi-value';
    v.textContent=c.value;
    const s=document.createElement('small');
    s.className='capability-kpi-sub';
    s.textContent=c.sub;
    card.append(k,v,s);
    return card;
  }));
}

function decorateAndExtendCapabilities(){
  const container=byId('capabilityCards');
  if(!container||container.querySelector(':scope > .capability-loading.is-fetching'))return;
  syncCapabilitySearchUi();

  for(const details of container.querySelectorAll(':scope > details.capability-group:not([data-cweb-external-group="1"])')){
    enhanceCodexGroupAppearance(details);
  }
  const cwebSummary=summarizeCwebSubMcps();
  syncCwebSharedAppBadges(container,cwebSummary);

  for(const oldExt of container.querySelectorAll(':scope > details.capability-group[data-cweb-external-group="1"], :scope > .capability-empty-filter')){
    oldExt.remove();
  }

  const extGroups=buildExternalCapabilityGroups(latestExternalAuthData?.capabilities,container,cwebSummary);
  if(extGroups.length){
    for(const placeholder of container.querySelectorAll(':scope > .capability-loading')){
      placeholder.remove();
    }
  }
  const gatewayGroup=extGroups.find(g=>g.id==='cweb-sub-mcps');
  const restGroups=extGroups.filter(g=>g.id!=='cweb-sub-mcps');
  if(gatewayGroup){
    container.prepend(renderExternalGroupElement(gatewayGroup));
  }
  for(const group of restGroups){
    container.append(renderExternalGroupElement(group));
  }

  const activePlatforms=renderDynamicPlatformTabs(container,latestExternalAuthData?.capabilities,cwebSummary);
  renderCapabilityAlerts(cwebSummary);
  applyCapabilityPlatformFilter(activeCapabilityPlatformFilter,{activePlatformCount:activePlatforms.length});
}

function applyCapabilityPlatformFilter(filter,{collapse=false,activePlatformCount=null}={}){
  activeCapabilityPlatformFilter=filter||'all';
  const tabs=byId('capabilityPlatformTabs');
  if(tabs){
    for(const btn of tabs.querySelectorAll('.capability-platform-tab')){
      const isMatch=btn.dataset.platformFilter===activeCapabilityPlatformFilter;
      btn.classList.toggle('active',isMatch);
      btn.setAttribute('aria-selected',String(isMatch));
    }
  }
  const container=byId('capabilityCards');
  if(!container)return;
  const query=capabilitySearchQuery.trim().toLowerCase();
  let visibleGroups=0,visibleRows=0;
  for(const group of container.querySelectorAll(':scope > details.capability-group')){
    if(collapse&&!query)group.open=false;
    let groupHasVisibleRow=false;
    let groupVisibleCount=0;
    for(const row of group.querySelectorAll('.capability-row')){
      const showRow=rowMatchesPlatform(row,activeCapabilityPlatformFilter)&&rowMatchesSearch(row,query);
      row.hidden=!showRow;
      if(showRow){
        groupHasVisibleRow=true;
        groupVisibleCount+=1;
        visibleRows+=1;
      }
    }
    group.hidden=!groupHasVisibleRow;
    if(groupHasVisibleRow){
      visibleGroups+=1;
      if(query)group.open=true;
    }
  }
  container.querySelector(':scope > .capability-empty-filter')?.remove();
  if(visibleGroups===0&&query){
    const empty=document.createElement('div');
    empty.className='capability-empty-filter';
    empty.textContent=settingsText(`没有匹配 “${capabilitySearchQuery.trim()}” 的能力项`,`No capabilities match "${capabilitySearchQuery.trim()}"`);
    container.append(empty);
  }
  const cwebSummary=summarizeCwebSubMcps();
  renderCapabilityOverview(container,cwebSummary,activeCapabilityPlatformFilter);
  syncCapabilityExpandToggle();

  const statusNode=byId('capabilityStatus');
  if(statusNode){
    const platCount=activePlatformCount!=null
      ?activePlatformCount
      :Math.max(1,(tabs?.querySelectorAll('.capability-platform-tab').length||2)-1);
    const platName=activeCapabilityPlatformFilter==='all'
      ?settingsText(`${platCount} 个平台`,`${platCount} platforms`)
      :platformLabel(activeCapabilityPlatformFilter);
    const syncStamp=formatSyncTime(lastCapabilitySyncAt);
    const stampSuffix=syncStamp?settingsText(` · 同步 ${syncStamp}`,` · synced ${syncStamp}`):'';
    statusNode.textContent=settingsText(
      `${platName} · ${visibleGroups} 组 · ${visibleRows} 项${stampSuffix}`,
      `${platName} · ${visibleGroups} groups · ${visibleRows} items${stampSuffix}`
    );
  }
}

byId('capabilityPlatformTabs')?.addEventListener('click',event=>{
  const btn=event.target.closest('.capability-platform-tab');
  if(!btn)return;
  applyCapabilityPlatformFilter(btn.dataset.platformFilter||'all',{collapse:true});
});

byId('capabilitySearch')?.addEventListener('input',event=>{
  capabilitySearchQuery=String(event.target?.value||'');
  syncCapabilitySearchUi();
  applyCapabilityPlatformFilter(activeCapabilityPlatformFilter,{collapse:!capabilitySearchQuery.trim()});
});

byId('capabilitySearchClear')?.addEventListener('click',()=>{
  capabilitySearchQuery='';
  const input=byId('capabilitySearch');
  if(input){input.value='';input.focus();}
  syncCapabilitySearchUi();
  applyCapabilityPlatformFilter(activeCapabilityPlatformFilter,{collapse:true});
});

byId('capabilityExpandToggle')?.addEventListener('click',()=>{
  const container=byId('capabilityCards');
  if(!container)return;
  const visible=[...container.querySelectorAll(':scope > details.capability-group:not([hidden])')];
  const shouldOpen=visible.some(g=>!g.open);
  for(const g of visible)g.open=shouldOpen;
  syncCapabilityExpandToggle();
});

byId('capabilityCards')?.addEventListener('toggle',()=>{
  syncCapabilityExpandToggle();
},true);

window.addEventListener('cweb:drawer-opened',()=>{
  if(!capabilitySearchQuery.trim())collapseAllCapabilityGroups();
});

window.addEventListener('cweb:capabilities-rendered',()=>{
  lastCapabilitySyncAt=Date.now();
  decorateAndExtendCapabilities();
  if(!capabilitySearchQuery.trim())collapseAllCapabilityGroups();
  const tasks=[];
  if(!capabilityRefreshing)tasks.push(loadPlatformAuthStatus(true));
  tasks.push(loadCwebChatgptStatus(false));
  void Promise.all(tasks).then(()=>{
    lastCapabilitySyncAt=Date.now();
    decorateAndExtendCapabilities();
  });
});

byId('refreshCapabilities')?.addEventListener('click',()=>{
  const btn=byId('refreshCapabilities');
  const statusNode=byId('capabilityStatus');
  if(capabilityRefreshing)return;
  capabilityRefreshing=true;
  if(btn){btn.disabled=true;btn.classList.add('is-spinning');}
  if(statusNode)statusNode.textContent=settingsText('正在同步实时能力…','Syncing live capabilities…');
  void Promise.all([
    loadPlatformAuthStatus(true,true),
    loadCwebChatgptStatus(true),
  ]).finally(()=>{
    capabilityRefreshing=false;
    lastCapabilitySyncAt=Date.now();
    if(btn){btn.disabled=false;btn.classList.remove('is-spinning');}
    decorateAndExtendCapabilities();
  });
});

window.addEventListener('cweb:app-ready',()=>{
  syncComposerPlaceholderForModel();
  initUnifiedModelPickerPopover();
  void loadPlatformAuthStatus(true);
});

let modelPickerActiveTab='';

function formatModelContextShort(tokens){
  const n=Number(tokens);
  if(!Number.isFinite(n)||n<=0)return '';
  if(n>=1_000_000)return `${Math.round(n/1_000_000*10)/10}M`;
  if(n>=1_000)return `${Math.round(n/1_024)}K`;
  return String(n);
}

function formatEffortSummaryBadge(modelObj){
  const order=['off','none','minimal','low','medium','high','xhigh','max','ultra'];
  const map={
    off:settingsText('关','Off'),
    none:settingsText('关','Off'),
    minimal:settingsText('极低','Min'),
    low:settingsText('低','Low'),
    medium:settingsText('中','Med'),
    high:settingsText('高','High'),
    xhigh:settingsText('超高','XHigh'),
    max:settingsText('最高','Max'),
    ultra:settingsText('极限','Ultra'),
  };
  const raw=Array.isArray(modelObj?.supportedReasoningEfforts)
    ?modelObj.supportedReasoningEfforts.map(x=>String(x?.reasoningEffort||x||'').trim().toLowerCase()).filter(Boolean)
    :[];
  const efforts=[...new Set(raw)].sort((a,b)=>{
    const ia=order.indexOf(a),ib=order.indexOf(b);
    return (ia<0?99:ia)-(ib<0?99:ib);
  });
  if(!efforts.length)return '';
  const first=efforts[0],last=efforts[efforts.length-1];
  if(first===last)return `${settingsText('思考','Think')}:${map[first]||first}`;
  return `${map[first]||first}-${map[last]||last}`;
}

function closeModelPickerPopover(){
  const pop=byId('modelPickerPopover');
  if(!pop||pop.hidden)return;
  pop.hidden=true;
  byId('modelSelect')?.classList.remove('is-picker-open');
}

function setModelIcon(icon,platform,modelValue){
  const companion=companions[companionKeyForModel(modelValue)];
  const file={codex:'codex.svg',agy:'antigravity.svg',custom:'deepseek.svg',dsh:'deepseek.svg'}[platform];
  icon.classList.toggle('is-companion-avatar',Boolean(companion));
  icon.src=companion?.avatar||`/platform-icons/${file||'codex.svg'}`;
}

function modelPlatformIcon(platform,modelValue){
  const icon=document.createElement('img');
  icon.className='model-platform-icon';
  icon.alt='';icon.setAttribute('aria-hidden','true');
  setModelIcon(icon,platform,modelValue);
  return icon;
}

function companionTabIcons(items){
  const stack=document.createElement('span');
  stack.className='model-companion-stack';
  const models=new Map(items.map(({value})=>[companionKeyForModel(value),value]));
  for(const key of companionOrder){
    if(models.has(key))stack.append(modelPlatformIcon('companion',models.get(key)));
  }
  return stack;
}

function renderModelPickerPopoverList(){
  const pop=byId('modelPickerPopover');
  const select=byId('modelSelect');
  if(!pop||!select)return;
  const listWrap=pop.querySelector('.model-picker-list');
  const tabsWrap=pop.querySelector('.model-picker-tabs');
  if(!listWrap||!tabsWrap)return;

  const appState=window.__cwebAppBridge?.getState?.();
  const byIdMap=new Map((appState?.models||[]).map(m=>[String(m?.model||m?.id||''),m]));
  const options=[...select.options].filter(opt=>opt.value && !opt.hidden);

  const counts={codex:0,agy:0,custom:0,companion:0};
  const items=options.map(opt=>{
    const val=String(opt.value||'');
    const info=modelPlatformInfo(val,opt.textContent||val);
    const rawPlat=opt.dataset.platform||info.platformKey||'codex';
    const plat=rawPlat==='dsh'?'custom':rawPlat;
    counts[plat]=(counts[plat]||0)+1;
    const modelObj=byIdMap.get(val);
    const cleanTitle=opt.dataset.cleanTitle||info.modelLabel||val;
    const ctxTag=formatModelContextShort(modelObj?.contextWindow);
    const effortTag=formatEffortSummaryBadge(modelObj);
    const hasImage=Array.isArray(modelObj?.inputModalities)&&modelObj.inputModalities.includes('image');
    const unauthed=/未登录|Not signed in/i.test(String(opt.textContent||modelObj?.displayName||''));
    let companionStatus=plat==='companion'?String(modelObj?.companionStatus||''):'';
    const liveDots=companionKeyForModel(val)==='dots' ? dotsSubscriptions?.bound : undefined;
    if(liveDots)companionStatus=settingsText('在线','Online');
    const companionOnline=plat==='companion'?(liveDots ?? modelObj?.companionOnline!==false):true;
    return {
      value:val,
      platform:plat,
      cleanTitle,
      ctxTag:plat==='companion'?'':ctxTag,
      effortTag,
      companionStatus,
      companionOnline,
      hasImage,
      unauthed,
      selected:val===select.value,
    };
  });

  const tabSpecs=[
    {id:'codex',label:'Codex',count:counts.codex},
    {id:'agy',label:'AGY',count:counts.agy},
    {id:'custom',label:'Harness',count:counts.custom},
    {id:'companion',label:settingsText('伴侣','Companions'),count:counts.companion},
  ].filter(t=>t.count>0);

  if(!tabSpecs.some(t=>t.id===modelPickerActiveTab)){
    modelPickerActiveTab=items.find(it=>it.selected)?.platform||tabSpecs[0]?.id||'';
  }
  pop.setAttribute('aria-label',settingsText('选择模型','Select model'));
  pop.querySelector('.model-picker-heading').textContent=settingsText('选择模型','Select model');
  pop.querySelector('.model-picker-total').textContent=settingsText(`共 ${options.length} 款`,`${options.length} models`);

  tabsWrap.replaceChildren(...tabSpecs.map(t=>{
    const btn=document.createElement('button');
    btn.type='button';
    btn.className=`model-picker-tab is-${t.id}${t.id===modelPickerActiveTab?' active':''}`;
    btn.dataset.tab=t.id;
    btn.setAttribute('aria-pressed',String(t.id===modelPickerActiveTab));
    const nameSpan=document.createElement('span');
    nameSpan.textContent=t.label;
    const cntSpan=document.createElement('small');
    cntSpan.textContent=String(t.count);
    btn.append(t.id==='companion'?companionTabIcons(items):modelPlatformIcon(t.id));
    btn.append(nameSpan,cntSpan);
    return btn;
  }));

  const filtered=items.filter(it=>it.platform===modelPickerActiveTab);
  if(modelPickerActiveTab==='companion'){
    const rank=item=>companionOrder.indexOf(companionKeyForModel(item.value));
    filtered.sort((a,b)=>rank(a)-rank(b));
  }

  if(!filtered.length){
    const empty=document.createElement('div');
    empty.className='model-picker-empty';
    empty.textContent=settingsText('暂无可用模型','No models available');
    listWrap.replaceChildren(empty);
    return;
  }

  const section=document.createElement('div');
  section.className=`model-picker-group is-${modelPickerActiveTab}`;
  for(const item of filtered){
    const row=document.createElement('button');
    row.type='button';
    row.className=`model-picker-item is-${item.platform}${item.selected?' active':''}${item.unauthed?' is-unauthed':''}`;
    row.dataset.modelValue=item.value;

    const left=document.createElement('div');
    left.className='model-picker-item-main';
    if(item.platform==='companion'){
      left.append(modelPlatformIcon(item.platform,item.value));
    }else{
      const itemDot=document.createElement('span');
      itemDot.className=`model-picker-dot is-${item.platform}`;
      left.append(itemDot);
    }
    const title=document.createElement('span');
    title.className='model-picker-item-title';
    title.textContent=item.cleanTitle;
    left.append(title);

    const right=document.createElement('div');
    right.className='model-picker-item-meta';
    if(item.hasImage){
      const imgTag=document.createElement('span');
      imgTag.className='model-picker-tag is-vision';
      imgTag.title=settingsText('支持视觉/图片输入','Supports image input');
      imgTag.textContent=settingsText('视觉','Vision');
      right.append(imgTag);
    }
    if(item.effortTag){
      const effTag=document.createElement('span');
      effTag.className='model-picker-tag is-effort';
      effTag.textContent=item.effortTag;
      right.append(effTag);
    }
    if(item.companionStatus){
      const sTag=document.createElement('span');
      sTag.className=`model-picker-tag ${item.companionOnline?'is-live-ok':'is-live-warn'}`;
      sTag.textContent=item.companionStatus;
      right.append(sTag);
    }
    if(item.ctxTag){
      const cTag=document.createElement('span');
      cTag.className='model-picker-tag is-ctx';
      cTag.textContent=item.ctxTag;
      right.append(cTag);
    }
    if(item.selected){
      const check=document.createElement('span');
      check.className='model-picker-check';
      check.textContent='✓';
      right.append(check);
    }
    row.append(left,right);
    section.append(row);
  }
  listWrap.replaceChildren(section);
}

function positionModelPickerPopover(){
  const pop=byId('modelPickerPopover');
  const select=byId('modelSelect');
  if(!pop||!select||pop.hidden)return;
  const rect=select.getBoundingClientRect();
  const anchorEl=select.closest('.composer-card')||select;
  const anchorRect=anchorEl.getBoundingClientRect();
  const vw=window.innerWidth||document.documentElement.clientWidth||375;
  const vv=window.visualViewport;
  const wide=vw<=760;
  const maxPreferred=wide?380:450;
  const headEl=pop.querySelector('.model-picker-head');
  const listEl=pop.querySelector('.model-picker-list');
  const measuredHeight=headEl&&listEl
    ?Math.ceil((headEl.offsetHeight||0)+(listEl.scrollHeight||0)+2)
    :0;
  const preferredHeight=measuredHeight>0?Math.min(measuredHeight,maxPreferred):maxPreferred;
  const layout=popoverLayout(wide?anchorRect:rect,{
    left:vv?.offsetLeft||0,top:vv?.offsetTop||0,
    width:vv?.width||vw,height:vv?.height||window.innerHeight||667,
  },{wide,preferredHeight});
  for(const [key,value]of Object.entries(layout))pop.style[key]=`${value}px`;
  pop.style.right='auto';pop.style.bottom='auto';
}

function schedulePositionModelPickerPopover(){
  const pop=byId('modelPickerPopover');
  if(!pop||pop.hidden)return;
  positionModelPickerPopover();
  requestAnimationFrame(()=>positionModelPickerPopover());
  setTimeout(()=>positionModelPickerPopover(),120);
  setTimeout(()=>positionModelPickerPopover(),280);
}

function openModelPickerPopover(){
  const select=byId('modelSelect');
  const pop=byId('modelPickerPopover');
  if(!select||!pop||select.disabled)return;
  if(document.activeElement&&document.activeElement!==document.body&&!pop.contains(document.activeElement)){
    try{document.activeElement.blur()}catch{}
  }
  // Reopening follows this conversation's selected platform, not the last browsed tab.
  modelPickerActiveTab='';
  renderModelPickerPopoverList();
  pop.hidden=false;
  select.classList.add('is-picker-open');
  schedulePositionModelPickerPopover();
  const activeItem=pop.querySelector('.model-picker-item.active');
  if(activeItem)activeItem.scrollIntoView({block:'nearest'});
}

function initUnifiedModelPickerPopover(){
  const select=byId('modelSelect');
  if(!select||byId('modelPickerPopover'))return;
  const pop=document.createElement('div');
  pop.id='modelPickerPopover';
  pop.className='model-picker-popover';
  pop.hidden=true;
  pop.setAttribute('role','dialog');
  pop.setAttribute('aria-label',settingsText('选择模型','Select Model'));

  const head=document.createElement('div');
  head.className='model-picker-head';
  const tabs=document.createElement('div');
  tabs.className='model-picker-tabs';

  const summary=document.createElement('div');
  summary.className='model-picker-summary';
  const heading=document.createElement('span');
  heading.className='model-picker-heading';
  const total=document.createElement('span');
  total.className='model-picker-total';
  summary.append(heading,total);
  head.append(summary,tabs);

  const list=document.createElement('div');
  list.className='model-picker-list';

  pop.append(head,list);
  document.body.append(pop);

  let lastPickerToggleAt=0;
  const handleSelectTrigger=event=>{
    if(select.disabled)return;
    if((event.type==='mousedown'||(event.type==='pointerdown'&&event.pointerType==='mouse'))&&event.button!==0)return;
    event.preventDefault();
    const now=Date.now();
    if(now-lastPickerToggleAt<260)return;
    lastPickerToggleAt=now;
    if(pop.hidden)openModelPickerPopover();
    else closeModelPickerPopover();
  };
  select.addEventListener('pointerdown',handleSelectTrigger);
  select.addEventListener('mousedown',handleSelectTrigger);
  select.addEventListener('click',handleSelectTrigger);
  select.addEventListener('keydown',event=>{
    if(event.key==='Enter'||event.key===' '){
      if(select.disabled)return;
      event.preventDefault();
      if(pop.hidden)openModelPickerPopover();
      else closeModelPickerPopover();
    }else if(event.key==='Escape'){
      closeModelPickerPopover();
    }
  });

  tabs.addEventListener('click',event=>{
    const btn=event.target.closest('.model-picker-tab');
    if(!btn)return;
    modelPickerActiveTab=btn.dataset.tab||'';
    renderModelPickerPopoverList();
    schedulePositionModelPickerPopover();
  });

  list.addEventListener('click',event=>{
    const item=event.target.closest('.model-picker-item');
    if(!item||!item.dataset.modelValue)return;
    const nextVal=item.dataset.modelValue;
    closeModelPickerPopover();
    if(select.value!==nextVal){
      select.value=nextVal;
      select.dispatchEvent(new Event('change',{bubbles:true}));
    }
  });

  const handleOutsidePress=event=>{
    if(pop.hidden)return;
    if(pop.contains(event.target)||select.contains(event.target))return;
    closeModelPickerPopover();
  };
  document.addEventListener('pointerdown',handleOutsidePress);
  document.addEventListener('mousedown',handleOutsidePress);
  document.addEventListener('keydown',event=>{
    if(!pop.hidden&&event.key==='Escape'){
      event.stopPropagation();
      closeModelPickerPopover();
    }
  });
  window.addEventListener('resize',()=>{
    if(!pop.hidden)schedulePositionModelPickerPopover();
  });
  window.visualViewport?.addEventListener('resize',()=>{
    if(!pop.hidden)schedulePositionModelPickerPopover();
  });
  window.visualViewport?.addEventListener('scroll',()=>{
    if(!pop.hidden)schedulePositionModelPickerPopover();
  });
  window.addEventListener('cweb:models-rendered',()=>{
    if(!pop.hidden){
      renderModelPickerPopoverList();
      schedulePositionModelPickerPopover();
    }
  });
}

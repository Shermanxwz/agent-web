import { reasoningVisible, setReasoningVisible } from './reasoning-visibility.js';
const byId=id=>document.getElementById(id);
const settingsText=(zh,en)=>document.documentElement.lang.startsWith('en')?en:zh;
const reasoningToggle=byId('showReasoning');
reasoningToggle.checked=reasoningVisible();
reasoningToggle.addEventListener('change',()=>setReasoningVisible(reasoningToggle.checked));
window.addEventListener('cweb:reasoning-visibility',()=>{reasoningToggle.checked=reasoningVisible()});
let contextSettingsSerial=0;
async function loadContextSettings(){
  const serial=++contextSettingsSerial,enabled=byId('earlyCompactionEnabled'),threshold=byId('earlyCompactionThreshold'),save=byId('saveContextSettings'),status=byId('contextSettingsStatus');
  enabled.disabled=threshold.disabled=save.disabled=true;
  try{const value=await window.__cwebAppBridge.api('/api/context-settings');if(serial!==contextSettingsSerial)return;enabled.checked=value.enabled===true;threshold.value=String(value.thresholdTokens);status.textContent='';enabled.disabled=threshold.disabled=save.disabled=false}
  catch(error){if(serial===contextSettingsSerial)status.textContent=error.message}
}
byId('contextSettingsForm').addEventListener('submit',async event=>{
  event.preventDefault();const serial=++contextSettingsSerial,save=byId('saveContextSettings'),status=byId('contextSettingsStatus');save.disabled=true;
  try{await window.__cwebAppBridge.api('/api/context-settings',{method:'PUT',body:JSON.stringify({enabled:byId('earlyCompactionEnabled').checked,thresholdTokens:Number(byId('earlyCompactionThreshold').value)})});if(serial===contextSettingsSerial)status.textContent=settingsText('已保存。运行中的任务不会被中断。','Saved. Running tasks will not be interrupted.')}
  catch(error){if(serial===contextSettingsSerial)status.textContent=error.message}
  finally{if(serial===contextSettingsSerial)save.disabled=false}
});
byId('openAppSettings').addEventListener('click',()=>void loadContextSettings());

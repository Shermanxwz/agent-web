import { createOverlayFocus } from './overlay-focus.js';
import { installViewportSizing } from './viewport.js';

installViewportSizing();

// Workspace settings and presentation; Codex operations retain their official handlers.
const byId = id => document.getElementById(id);
const settings = byId('appSettingsModal');
const themeSelect = byId('themeSelect');
function syncThemeSelection() { themeSelect.value = window.cwebTheme?.getPreference() || 'system'; }
themeSelect.addEventListener('change', () => window.cwebTheme?.setPreference(themeSelect.value));
window.addEventListener('cweb:theme-change', syncThemeSelection);
syncThemeSelection();
const settingsFocus = createOverlayFocus({
  document, panel: settings, background: [byId('app')],
  initialFocus: byId('closeAppSettings'), media: { matches: true },
});

function closeSettings() {
  conversationRootRequest+=1;
  settings.classList.add('hidden');
  settings.setAttribute('aria-hidden', 'true');
  settingsFocus.close();
}
byId('openAppSettings').addEventListener('click', () => {
  settings.classList.remove('hidden');
  settings.setAttribute('aria-hidden', 'false');
  settingsFocus.open();
  void loadConversationRoot();
});
byId('closeAppSettings').addEventListener('click', closeSettings);
settings.addEventListener('click', event => { if (event.target === settings) closeSettings(); });
settings.addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSettings(); }
});

// This preference belongs to the gateway so all browsers use the same root.
let conversationRootRequest=0;
let conversationRootBusy=false;
const rootInput=byId('conversationRootInput'),rootSave=byId('saveConversationRoot'),rootStatus=byId('conversationRootStatus'),rootRetry=byId('retryConversationRoot');
const settingsText=(zh,en)=>document.documentElement.lang.startsWith('en')?en:zh;
function rootFeedback(message,error=false){rootStatus.textContent=message;rootStatus.classList.toggle('error',error)}
async function conversationSettingsRequest(options={}){
  const api=window.__cwebAppBridge?.api;
  if(!api)throw new Error(settingsText('页面仍在连接，请稍后重试。','The page is still connecting. Please retry.'));
  return api('/api/conversation-settings',options);
}
async function loadConversationRoot(){
  const serial=++conversationRootRequest;
  conversationRootBusy=true;rootInput.disabled=true;rootSave.disabled=true;rootRetry.hidden=true;
  byId('existingDirectoryConversation').hidden=Boolean(window.__cwebAppBridge?.getScope?.()?.collection);
  rootFeedback(settingsText('正在读取…','Loading…'));
  try{
    const result=await conversationSettingsRequest();if(serial!==conversationRootRequest)return;
    rootInput.value=String(result.root||'');rootInput.disabled=false;rootSave.disabled=false;rootFeedback('');
  }catch(error){if(serial!==conversationRootRequest)return;rootFeedback(error.message,true);rootRetry.hidden=false}
  finally{if(serial===conversationRootRequest)conversationRootBusy=false}
}
async function saveConversationRoot(event){
  event.preventDefault();if(conversationRootBusy)return;
  const root=rootInput.value.trim();if(!root){rootInput.focus();return}
  const serial=++conversationRootRequest;
  conversationRootBusy=true;rootInput.disabled=true;rootSave.disabled=true;rootRetry.hidden=true;rootFeedback(settingsText('正在保存…','Saving…'));
  try{
    const result=await conversationSettingsRequest({method:'PATCH',body:JSON.stringify({root})});if(serial!==conversationRootRequest)return;
    rootInput.value=String(result.root||root);rootFeedback(settingsText('已保存，之后的新会话会使用这个根目录。','Saved. New conversations will use this root.'));
  }catch(error){if(serial===conversationRootRequest)rootFeedback(error.message,true)}
  finally{if(serial===conversationRootRequest){conversationRootBusy=false;rootInput.disabled=false;rootSave.disabled=false}}
}
byId('conversationRootForm').addEventListener('submit',saveConversationRoot);
rootRetry.addEventListener('click',()=>void loadConversationRoot());
byId('conversationRootShortcut').addEventListener('click',()=>{byId('openAppSettings').click();rootInput.scrollIntoView({block:'nearest'});});
byId('existingDirectoryConversation').addEventListener('click',()=>{closeSettings();window.__cwebAppBridge?.openExistingDirectoryConversation?.();});

const tabs = [byId('extensionsTab'), byId('developerTab')];
function selectTab(tab, focus = false) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    byId(item.getAttribute('aria-controls')).classList.toggle('hidden', !selected);
  }
  if (focus) tab.focus();
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
    selectTab(tabs[next], true);
  });
});

byId('homeCreateCollection').addEventListener('click', () => window.dispatchEvent(new CustomEvent('cweb:create-collection')));

function translatePresentation() {
  const english = document.documentElement.lang.startsWith('en');
  document.querySelectorAll('[data-ui-zh]').forEach(element => {
    element.textContent = element.getAttribute(english ? 'data-ui-en' : 'data-ui-zh');
  });
  const labels = {
    closeAppSettings: ['关闭设置', 'Close settings'], closeProtocol: ['关闭工具面板', 'Close tools'],
    collapseSidebar: ['收起侧栏', 'Collapse sidebar'], expandSidebar: ['展开侧栏', 'Expand sidebar'],
    menuToggle: ['展开侧栏', 'Open sidebar'], threadSearch: ['搜索会话', 'Search conversations'],
    methodSearch: ['搜索官方接口', 'Search official methods'], methodKind: ['接口类型', 'Method type'],
    closeNewThread: ['关闭', 'Close'],
    homeButton: ['返回首页', 'Back to home'], homeButtonTop: ['返回首页', 'Back to home'],
    openProtocolTop: ['工具与扩展', 'Tools & extensions'], refreshThreads: ['刷新会话', 'Reload conversations'],
  };
  for (const [id, label] of Object.entries(labels)) {
    const element = byId(id);
    if (element) { element.setAttribute('aria-label', label[Number(english)]); element.title = label[Number(english)]; }
  }
  byId('protocolPanel').setAttribute('aria-label', english ? 'Tools & extensions' : '工具与扩展');
  byId('threadList').setAttribute('aria-label', english ? 'Conversations' : '会话');
  byId('collectionsSection').setAttribute('aria-label', english ? 'Project collections' : '项目集合');
  byId('writeControls').setAttribute('aria-label', english ? 'Write controls' : '写入控制');
  document.querySelector('.tools-tabs').setAttribute('aria-label', english ? 'Tool views' : '工具视图');
  const shortcut = document.querySelector('#newThread kbd');
  if (shortcut) shortcut.textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
}
translatePresentation();
new MutationObserver(translatePresentation).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

const policy = byId('controlPolicyState');
function syncAccessSummary() { byId('settingsAccessSummary').textContent = policy.textContent; }
new MutationObserver(syncAccessSummary).observe(policy, { childList: true, characterData: true, subtree: true });
syncAccessSummary();
window.addEventListener('cweb:app-ready', event => {
  const meta = event.detail?.meta;
  byId('settingsRuntime').textContent = meta?.schema?.codexVersion || '—';
  byId('settingsWorkspace').textContent = meta?.project?.path || meta?.workspace || '—';
});

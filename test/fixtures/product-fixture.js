// In-memory product states for browser QA; this page never connects to a provider.
const $ = id => document.getElementById(id);
document.title = 'UI fixture · no live data';
const inventory = { root:'/fixture/projects', capabilities:{supported:true}, collections:[
  {id:'studio',name:'个人工作室',status:'active',projects:[{id:'website',name:'品牌网站',path:'/fixture/projects/studio/website'},{id:'dashboard',name:'运营看板',path:'/fixture/projects/studio/dashboard'}]},
  {id:'research',name:'资料与研究',status:'active',projects:[{id:'notes',name:'知识库',path:'/fixture/projects/research/notes'}]},
  {id:'archived',name:'上一季的探索',status:'archived',projects:[{id:'archive',name:'产品原型',path:'/fixture/projects/archived/prototype'}]},
]};
const memories = new Map();
let ordinaryConversationRoot = '/fixture/conversations';
const ordinaryConversations = [];
let ordinaryConversationSequence = 1;
const scopeParams = new URLSearchParams(window.location.search);
const requestedCollectionId = scopeParams.get('collection') || '';
const requestedProjectId = scopeParams.get('project') || '';
const activeCollection = inventory.collections.find(item => item.id === requestedCollectionId) || null;
const activeProject = activeCollection?.projects?.find(item => item.id === requestedProjectId) || activeCollection?.projects?.[0] || inventory.collections[0].projects[0];
const projectThreads = {
  website: ['让品牌网站更清晰','作品页的布局与阅读体验','设计移动端导航','完善项目说明文档'],
  dashboard: ['给运营看板增加筛选功能','整理接口和数据结构','复核看板加载状态'],
  notes: ['整理研究资料','给知识库增加标签','核对资料来源'],
  archive: ['回顾产品原型','整理上一季的决策','封存交付记录'],
};
const collectionThreads = collection => (collection?.projects || []).flatMap(project => projectThreads[project.id] || []);
const activeThreads = activeCollection ? collectionThreads(activeCollection) : (projectThreads[activeProject?.id] || projectThreads.website);
window.fetch = async (url, options = {}) => {
  const path = String(url), method = options.method || 'GET';
  let body;
  if (path === '/api/collections' && method === 'GET') body = inventory;
  else if ((path === '/api/conversation-settings' || path === '/api/conversations/settings' || path === '/api/settings/conversations') && method === 'GET') body = {root:ordinaryConversationRoot,settings:{root:ordinaryConversationRoot}};
  else if ((path === '/api/conversation-settings' || path === '/api/conversations/settings' || path === '/api/settings/conversations') && method === 'PATCH') {
    const payload=JSON.parse(options.body||'{}');
    ordinaryConversationRoot=String(payload.root||ordinaryConversationRoot);
    body={root:ordinaryConversationRoot,settings:{root:ordinaryConversationRoot}};
  }
  else if (path === '/api/conversations' && method === 'GET') body={root:ordinaryConversationRoot,conversations:ordinaryConversations};
  else if (path === '/api/conversations' && method === 'POST') {
    const payload=JSON.parse(options.body||'{}'),sequence=ordinaryConversationSequence++;
    const conversation={id:`fixture-conversation-${sequence}`,title:String(payload.title||`演示会话 ${sequence}`),cwd:String(payload.cwd||payload.path||`${ordinaryConversationRoot}/conversation-${sequence}`),status:'idle'};
    ordinaryConversations.unshift(conversation);
    body={result:{thread:conversation},conversation,thread:conversation};
  }
  else if (path.endsWith('/memory')) {
    if (method === 'PATCH') memories.set(path, {...JSON.parse(options.body),revision:'fixture-2',maxChars:8000});
    body = memories.get(path) || {instructions:'项目背景：为个人工作室设计清晰、安静的网站。\n\n开发约定：优先使用已有组件，保持页面轻量。\n\n沟通偏好：使用中文，说明修改的原因与验证结果。',revision:'fixture-1',maxChars:8000,...(!path.includes('/projects/')?{legacyMemories:[{id:'legacy-1',name:'旧项目资料',instructions:'旧版本资料示例：仅用于核对，不会自动注入当前会话。',revision:'legacy-1',updatedAt:'2026-09-20'}]}:{})};
  } else if (path.endsWith('/usage')) body = {bytes:126484480,files:1842};
  else return {ok:false,status:409,json:async()=>({message:'仅用于界面验收，未连接真实数据。'})};
  return {ok:true,status:200,json:async()=>body};
};
function fixtureToast(message,kind='') {
  const region=$('toastRegion');
  if(!region)return;
  const node=document.createElement('div');
  node.className=`toast ${kind}`;
  node.textContent=message;
  region.append(node);
  window.setTimeout(()=>node.remove(),2600);
}
function closeFixtureMenus() {
  document.querySelectorAll('.thread-menu').forEach(menu=>menu.classList.add('hidden'));
  document.querySelectorAll('.thread-menu-button').forEach(button=>button.setAttribute('aria-expanded','false'));
}
function selectFixtureThread(row,title) {
  closeFixtureMenus();
  document.querySelectorAll('#threadList .thread').forEach(item=>item.classList.remove('active'));
  row?.classList.add('active');
  $('threadTitle').textContent=title;
  $('workspaceHeader').textContent=activeCollection?.name||'普通工作区';
  $('emptyState').classList.add('hidden');
  $('timeline').classList.remove('hidden');
}
function fixtureThreadRow(title,index=0) {
  const row=document.createElement('div');
  row.className=`thread${index===0?' active':''}`;
  row.setAttribute('role','listitem');
  const button=document.createElement('button');
  button.className='thread-row-copy';
  button.type='button';
  const name=document.createElement('div');
  name.className='thread-title';
  name.textContent=title;
  const date=document.createElement('div');
  date.className='thread-meta';
  date.textContent=index>2?'昨天':'今天';
  button.append(name,date);
  button.addEventListener('click',()=>selectFixtureThread(row,title));
  row.append(button);

  const menuWrap=document.createElement('div');
  menuWrap.className='thread-menu-wrap';
  const menuButton=document.createElement('button');
  menuButton.type='button';
  menuButton.className='thread-menu-button';
  menuButton.textContent='···';
  menuButton.title='会话操作';
  menuButton.setAttribute('aria-label','会话操作');
  menuButton.setAttribute('aria-expanded','false');
  const menu=document.createElement('div');
  menu.className='thread-menu hidden';
  menu.setAttribute('role','menu');
  menu.addEventListener('click',event=>event.stopPropagation());
  for(const label of ['重命名（演示）','归档（演示）','删除（演示）']) {
    const action=document.createElement('button');
    action.type='button';
    action.className=`thread-menu-action${label.startsWith('删除')?' danger':''}`;
    action.textContent=label;
    action.setAttribute('role','menuitem');
    action.addEventListener('click',()=>{closeFixtureMenus();fixtureToast('仅用于界面验收，不会修改真实会话。','warning')});
    menu.append(action);
  }
  menuButton.addEventListener('click',event=>{
    event.preventDefault();
    event.stopPropagation();
    const open=menu.classList.contains('hidden');
    closeFixtureMenus();
    menu.classList.toggle('hidden',!open);
    menuButton.setAttribute('aria-expanded',String(open));
  });
  menuWrap.append(menuButton,menu);
  row.append(menuWrap);
  return row;
}
function renderFixtureThreads(titles) {
  const list=$('threadList');
  list.replaceChildren(...titles.map((title,index)=>fixtureThreadRow(title,index)));
  closeFixtureMenus();
}
function addFixtureThread() {
  const list=$('threadList');
  const title=`${activeCollection?.name||'集合'} · 新会话`;
  const row=fixtureThreadRow(title,0);
  list.querySelectorAll('.thread').forEach(item=>item.classList.remove('active'));
  list.prepend(row);
  selectFixtureThread(row,title);
  fixtureToast('已创建演示会话；fixture 不会连接真实服务。','success');
}
function setFixtureCollectionContext(context) {
  $('threadSectionLabel').textContent=context?.collectionId?'会话':'最近';
  const next=context&&typeof context==='object'?{...context}:null;
  window.__cwebCollectionContext=next;
  const collection=String(next?.collectionName||'').trim();
  const label=collection;
  const badge=$('collectionContextBadge');
  if(badge){badge.textContent=label;badge.title=label;badge.classList.toggle('hidden',!label);badge.setAttribute('aria-hidden',String(!label));}
  const help=$('newThreadHelp');
  if(help&&collection)help.textContent=`在「${collection}」中新建会话，文件保存在当前集合内。`;
  const rootShortcut=$('conversationRootShortcut');
  if(rootShortcut)rootShortcut.hidden=Boolean(next?.collectionId);
  if(collection)$('workspaceHeader').textContent=collection;
}
window.__cwebAppBridge = {
  async api(path,options={}) {
    const response=await window.fetch(path,options),body=await response.json().catch(()=>({}));
    if(!response.ok)throw Object.assign(new Error(body.message||body.error||`HTTP ${response.status}`),{status:response.status,body});
    return body;
  },
  getScope() {
    const params=new URLSearchParams(window.location.search),collection=params.get('collection')||'';
    return collection?{collection}:{};
  },
  openExistingDirectoryConversation(){fixtureToast('fixture 仅展示入口，不会连接真实服务。','warning')},
  setCollectionContext: setFixtureCollectionContext,
  getState(){return {collectionStopped:false}},
  mountThreadSection(host,{hidden=false}={}) {
    const section=$('threadSection'),home=$('threadSectionHome');
    if(!section||!home)return;
    const target=host||home;
    if(section.parentNode!==target)target.append(section);
    section.hidden=Boolean(hidden);
    section.setAttribute('aria-hidden',String(Boolean(hidden)));
  },
  newThread: addFixtureThread,
  toast: fixtureToast,
};
await import('/collections.js');

$('threadTitle').textContent=activeThreads[0]||'让品牌网站更清晰';
$('statusLine').textContent='已连接'; $('connectionDot').classList.add('ready');
$('workspaceHeader').textContent=activeCollection?.name||'品牌网站';
$('emptyState').classList.add('hidden'); $('timeline').classList.remove('hidden');
$('timeline').innerHTML=`<div class="turn-block">
  <div class="message user"><div class="message-bubble">帮我整理首页的内容层次。希望它简洁、有辨识度，也方便在手机上阅读。</div></div>
  <div class="message agent"><div class="message-body rich-text"><p>我把首页整理成了三个清晰的部分，让访客可以顺着内容找到需要的信息。</p><h3>这次调整</h3><ul><li><strong>首屏：</strong>用一句话说明工作室能提供什么。</li><li><strong>精选作品：</strong>为案例留出空间，统一图片比例。</li><li><strong>联系方式：</strong>收拢到页面底部，保留明确的入口。</li></ul></div></div>
  <details class="activity-card"><summary class="activity-head"><span class="activity-title">查看修改 · 3 个文件</span><span class="status-badge completed">已完成</span></summary><div class="activity-body"><pre>src/pages/home.tsx\nsrc/styles/layout.css\nsrc/components/project-card.tsx</pre></div></details>
  <div class="message agent"><div class="message-body rich-text"><p>内容区使用同一套宽度和间距，窄屏下自然变为单列。</p><div class="code-block"><pre><code>.content {\n  width: min(100% - 48px, 1120px);\n  margin-inline: auto;\n}</code></pre></div><p>已检查桌面与手机布局，可以继续调整作品内容。</p></div></div>
</div>`;
$('threadList').replaceChildren();
renderFixtureThreads(activeThreads);
for (const [id,values] of [['modelSelect',['6 Astra','6 Sol','6 Luna']],['effortSelect',['高','中','低']]]) values.forEach(value=>$(id).append(new Option(value,value)));
const syncFixtureModelLabel=()=>{const label=$('selectedModelLabel');if(label)label.textContent=$('modelSelect').selectedOptions[0]?.textContent||''};
$('modelSelect').addEventListener('change',syncFixtureModelLabel);syncFixtureModelLabel();
$('configSyncStatus').dataset.state='configSynced';$('configSyncStatus').title='已与 Codex 同步';
if(new URLSearchParams(location.search).get('sync')==='error'){
  $('configSyncStatus').dataset.state='configSyncFailed';
  $('configSyncStatus').textContent='配置同步失败';
  $('configSyncStatus').title='配置同步失败';
  $('configSyncStatus').setAttribute('role','status');
}
$('controlPolicyState').textContent='按需确认';$('autonomousState').textContent='按需确认';
$('fullHistoryButton').classList.remove('hidden');
$('prompt').setAttribute('aria-label','消息');
$('prompt').oninput=()=>{$('prompt').style.height='auto';$('prompt').style.height=Math.min($('prompt').scrollHeight,190)+'px'};
const home=()=>{$('timeline').classList.add('hidden');$('emptyState').classList.remove('hidden');$('threadTitle').textContent='开发工作台'};
$('homeButton').onclick=home;
const closeSidebar=()=>{$('sidebar').classList.remove('open');$('sidebarScrim').classList.add('hidden')};
$('menuToggle').onclick=()=>{$('sidebar').classList.add('open');$('sidebarScrim').classList.remove('hidden')};
$('sidebarScrim').onclick=closeSidebar;
$('collapseSidebar').onclick=()=>$('app').classList.add('sidebar-collapsed');
$('expandSidebar').onclick=()=>$('app').classList.remove('sidebar-collapsed');
for(const id of ['openProtocol','openProtocolTop'])$(id).onclick=()=>{$('protocolPanel').classList.remove('hidden');closeSidebar()};
$('closeProtocol').onclick=()=>$('protocolPanel').classList.add('hidden');
$('langToggle').onclick=()=>{document.documentElement.lang=document.documentElement.lang==='en'?'zh-CN':'en'};
for(const id of ['newThread','emptyNewThread']){const n=$(id);if(n)n.onclick=()=>window.__cwebAppBridge.newThread();}
$('homeCreateCollection').onclick=()=>window.dispatchEvent(new CustomEvent('cweb:create-collection'));
$('send').onclick=()=>{$('prompt').placeholder='仅用于界面验收，不会发送消息'};
window.dispatchEvent(new CustomEvent('cweb:app-ready',{detail:{meta:{schema:{codexVersion:'Fixture · no runtime'},workspace:'/fixture/projects'}}}));

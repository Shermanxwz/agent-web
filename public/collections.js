import { createOverlayFocus } from './overlay-focus.js';

/* The project collection surface is intentionally independent from app.js.
 * It owns only collection management requests and delegates the live official
 * runtime to the small bridge exposed by app.js. */

export function readCollectionScope(input='') {
  const search=typeof input==='string'?input:(input?.search||'');
  const params=new URLSearchParams(String(search||''));
  const collection=String(params.get('collection')||'').trim();
  const project=String(params.get('project')||'').trim();
  return collection?{collection,project}:{};
}

export function buildCollectionScopeUrl(locationLike,collection='',project='') {
  const url=new URL(locationLike?.href||String(locationLike||''),typeof window!=='undefined'?window.location.href:'http://localhost/');
  if(collection)url.searchParams.set('collection',String(collection));else url.searchParams.delete('collection');
  if(project)url.searchParams.set('project',String(project));else url.searchParams.delete('project');
  return url.toString();
}

export function collectionStoragePrefix(id) {
  return `cweb:managed:${String(id||'')}:`;
}

export function formatCollectionBytes(value) {
  const bytes=Number(value);
  if(!Number.isFinite(bytes)||bytes<0)return '—';
  if(bytes<1024)return `${Math.round(bytes)} B`;
  const units=['KB','MB','GB','TB'];let n=bytes/1024,index=0;
  while(n>=1024&&index<units.length-1){n/=1024;index+=1}
  return `${n>=100?Math.round(n):n>=10?n.toFixed(1):n.toFixed(2)} ${units[index]}`;
}

export function normalizeCollectionName(value) {
  return String(value??'').trim().replace(/\s+/g,' ').slice(0,160);
}

export class CollectionApiError extends Error {
  constructor(message,status=0,body={}) { super(message); this.name='CollectionApiError'; this.status=status; this.body=body; }
}

function text(value) { return String(value??''); }
function make(tag,className='',label) { const node=document.createElement(tag); if(className)node.className=className; if(label!==undefined)node.textContent=label; return node; }
function managedCollectionKey(id) { return collectionStoragePrefix(id); }

export class CollectionsController {
  constructor({root=document.getElementById('collectionsSection'),fetchImpl=globalThis.fetch?.bind(globalThis),bridge=globalThis.__cwebAppBridge}={}) {
    this.root=root;
    this.fetchImpl=fetchImpl;
    this.bridge=bridge;
    this.data={root:'',collections:[],capabilities:{supported:true}};
    this.loading=false;
    this.error=null;
    this.expanded=new Set();
    this.usageCache=new Map();
    this.busy=new Set();
    this.actionErrors=new Map();
    this.retryActions=new Map();
    this.dialog=null;
    this.dialogSequence=0;
    this.actionSequence=0;
    this.threadHost=null;
    this.initialScopeExpanded=false;
    this.reloadPending=false;
    this.loadInFlight=null;
    this.bound=false;
    this.refreshTimer=null;
    this.refreshFailures=0;
  }

  get language() { return document.documentElement.lang?.startsWith('en')?'en':'zh'; }
  bridgeApi() {
    const live=globalThis.__cwebAppBridge;
    return live&&live!==this.bridge&&typeof live.mountThreadSection==='function'?live:(this.bridge||live);
  }
  t(zh,en) { return this.language==='en'?en:zh; }
  scope() { return readCollectionScope(window.location); }
  currentCollection() { const id=this.scope().collection; return this.data.collections.find(item=>String(item?.id||'')===id)||null; }
  normalizeLegacyProjectScope() {
    const scope=this.scope();
    if(!scope.collection||!scope.project)return false;
    const target=buildCollectionScopeUrl(window.location,scope.collection,'');
    try {
      const url=new URL(target,window.location.href);
      if(window.history?.replaceState){
        window.history.replaceState(window.history.state||null,'',`${url.pathname}${url.search}${url.hash}`);
      } else if(window.location){
        window.location.search=url.search;
      }
    } catch { /* keep the current URL if a host does not expose history */ }
    return true;
  }
  reloadScopedRuntime() { if(this.reloadPending)return; this.reloadPending=true; if(window.location?.reload)window.location.reload(); }

  async request(path,options={}) {
    if(typeof this.fetchImpl!=='function')throw new CollectionApiError(this.t('浏览器请求不可用','Browser requests are unavailable'));
    const fetchOptions={credentials:'same-origin',...options,headers:{...(options.body?{'Content-Type':'application/json'}:{}),...(options.headers||{})}};
    let response,body={};
    try { response=await this.fetchImpl(path,fetchOptions); body=await response.json().catch(()=>({})); }
    catch(error) { throw new CollectionApiError(error?.message||this.t('项目集合请求失败','Collection request failed'),0,{}); }
    if(!response.ok)throw new CollectionApiError(body?.message||body?.error||`HTTP ${response.status}`,response.status,body);
    return body;
  }

  async load(options={}) {
    if(this.loadInFlight)return this.loadInFlight;
    const task=this._load(options);this.loadInFlight=task;
    try{return await task}finally{if(this.loadInFlight===task)this.loadInFlight=null}
  }

  async _load({silent=false}={}) {
    this.loading=true; if(!silent)this.error=null; this.render();
    try {
      const scope=this.scope(),previousCollection=String(scope.collection||''),next=await this.request('/api/collections');
      this.data=next; this.error=null;
      const stillExists=!previousCollection||Array.isArray(next.collections)&&next.collections.some(item=>String(item?.id||'')===previousCollection);
      if(!this.initialScopeExpanded){if(previousCollection&&stillExists)this.expanded.add(previousCollection);this.initialScopeExpanded=true;}
      if(previousCollection&&!stillExists&&!next.partial){
        this.clearBrowserKeys(previousCollection);
        this.syncRuntimeContext();
        if(window.location?.assign)window.location.assign(buildCollectionScopeUrl(window.location,'',''));
      } else {
        this.syncRuntimeContext();
        if(previousCollection&&this.currentCollection()?.status==='active'&&!this.currentCollection()?.busy&&this.bridgeApi()?.getState?.()?.collectionStopped)this.reloadScopedRuntime();
      }
      return this.data;
    }
    catch(error) { this.error=error; this.actionErrors.set('load',error); return null; }
    finally { this.loading=false; this.render(); this.scheduleRefresh(); }
  }

  scheduleRefresh() {
    if(this.refreshTimer)clearTimeout(this.refreshTimer);
    const failed=Boolean(this.error||this.data.partial);
    this.refreshFailures=failed?Math.min(this.refreshFailures+1,4):0;
    const delay=failed?Math.min(30_000,3000*2**(this.refreshFailures-1)):60_000;
    this.refreshTimer=setTimeout(()=>{
      this.refreshTimer=null;
      if(typeof document==='undefined'||typeof window==='undefined')return;
      if(document.visibilityState==='hidden'){this.scheduleRefresh();return}
      void this.load({silent:true});
    },delay);
    this.refreshTimer?.unref?.();
  }

  async perform(key,action,{reload=true}={}) {
    this.busy.add(key); this.actionErrors.delete(key); this.retryActions.delete(key); this.render();
    try { const result=await action(); if(reload)await this.load({silent:true}); return result; }
    catch(error) { this.actionErrors.set(key,error); this.retryActions.set(key,action); return null; }
    finally { this.busy.delete(key); this.render(); }
  }

  async create(name,location=this.data.location,mcpServers=[]) {
    const value=normalizeCollectionName(name); if(!value)return null;
    return this.perform('create',()=>this.request('/api/collections',{method:'POST',body:JSON.stringify({name:value,...(location?{location}:{}),mcpServers})}));
  }
  async rename(collection,name) {
    const value=normalizeCollectionName(name),id=encodeURIComponent(String(collection?.id||'')); if(!value||!id)return null;
    return this.perform(`rename:${id}`,()=>this.request(`/api/collections/${id}`,{method:'PATCH',body:JSON.stringify({name:value})}));
  }
  async setArchived(collection,archived) {
    const rawId=String(collection?.id||''),id=encodeURIComponent(rawId); if(!id)return null;
    const action=archived?'archive':'unarchive';
    const result=await this.perform(`${action}:${id}`,()=>this.request(`/api/collections/${id}/${action}`,{method:'POST',body:'{}'}));
    if(result?.collection?.status==='active'&&!archived&&this.scope().collection===rawId)this.reloadScopedRuntime();
    return result;
  }
  async saveRoot(root,location=this.data.location) {
    const value=String(root??'').trim(); if(!value)return null;
    return this.perform('settings',()=>this.request('/api/collections/settings',{method:'PATCH',body:JSON.stringify({root:value,...(location?{location}:{})})}));
  }
  async usage(collection) {
    const id=encodeURIComponent(String(collection?.id||'')); if(!id)return null;
    const key=String(collection.id);
    this.busy.add(`usage:${key}`);this.actionErrors.delete(`usage:${key}`);this.render();
    try { const result=await this.request(`/api/collections/${id}/usage`); this.usageCache.set(key,result); return result; }
    catch(error) { this.actionErrors.set(`usage:${key}`,error);this.retryActions.set(`usage:${key}`,()=>this.usage(collection));return null; }
    finally { this.busy.delete(`usage:${key}`);this.render(); }
  }
  async delete(collection,confirmName) {
    const rawId=String(collection?.id||''),id=encodeURIComponent(rawId); if(!id)return null;
    const current=this.scope().collection===rawId,result=await this.perform(`delete:${id}`,()=>this.request(`/api/collections/${id}`,{method:'DELETE',body:JSON.stringify({confirmName:String(confirmName||'')})}),{reload:!current});
    if(!result&&current)await this.load({silent:true});
    if(result?.deleted){this.clearBrowserKeys(collection.id);const scope=this.scope();if(scope.collection===String(collection.id)){window.location.assign(buildCollectionScopeUrl(window.location,'',''));return result;}}
    return result;
  }

  clearBrowserKeys(id) {
    try {
      const prefix=managedCollectionKey(id),legacy=`cweb:managed:${String(id)}:`;
      for(let index=localStorage.length-1;index>=0;index-=1){const key=localStorage.key(index);if(key&&(key.startsWith(prefix)||key.startsWith(legacy)))localStorage.removeItem(key);}
    } catch { /* browser storage is optional */ }
  }

  memoryEndpoint(collection) {
    const collectionId=encodeURIComponent(String(collection?.id||''));
    return collectionId?`/api/collections/${collectionId}/memory`:'';
  }

  openMemoryDialog({collection}) {
    const endpoint=this.memoryEndpoint(collection);if(!endpoint)return;
    const archived=String(collection?.status||'active')!=='active',collectionName=text(collection?.name||collection?.id||''),scopeLabel=this.t(`集合「${collectionName}」通用，会话可用。`,`Collection “${collectionName}”; available to its conversations.`),title=this.t('自定义指令与记忆','Custom instructions & memory');
    const form=this.dialogShell(title,scopeLabel),facts=make('p','collection-memory-facts',this.t('可填写背景、开发约定、凭据和资料；内容会随提问发给模型，不写入项目源码。旧会话可能保留已使用的历史内容。','You can add background, development conventions, credentials, and reference material. This content is sent with prompts, not written to project source. Older threads may retain history that already used it.'));
    form.append(facts);
    const status=make('p','collection-memory-status',this.t('正在加载…','Loading…')),reopen=this.button(this.t('重试','Retry'),'collections-retry',()=>{if(conflict){this.closeDialog();this.openMemoryDialog({collection})}else void loadMemory()});reopen.hidden=true;
    const statusRow=make('div','collection-memory-status-row');statusRow.append(status,reopen);form.append(statusRow);
    const label=make('label','collection-memory-label',this.t('内容','Instructions and memory'));label.setAttribute('for','collectionMemoryTextarea');form.append(label);
    const textarea=document.createElement('textarea');textarea.id='collectionMemoryTextarea';textarea.setAttribute('aria-label',this.t('自定义指令与记忆','Custom instructions and memory'));textarea.className='collection-memory-textarea';textarea.rows=12;textarea.maxLength=8000;textarea.autocomplete='off';textarea.spellcheck=false;textarea.placeholder=this.t('填写会随下一次提问生效的背景和约定…','Add background and conventions used with the next prompt…');textarea.disabled=true;form.append(textarea);
    const counter=make('small','collection-memory-counter','0 / 8000');form.append(counter);
    const legacyMount=make('div','collection-legacy-memory-mount');form.append(legacyMount);
    const actions=make('div','modal-actions'),cancel=this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),clear=this.button(this.t('清空草稿','Clear draft'),'secondary-button',()=>{textarea.value='';updateCounter();setStatus(this.t('草稿已清空，保存后生效。','Draft cleared; save to apply it.'),'success')}),save=this.button(this.t('保存','Save'),'primary-button',()=>void saveMemory());clear.disabled=true;save.disabled=true;actions.append(cancel,clear,save);form.append(actions);
    let revision=null,maxChars=8000,loaded=false,saving=false,conflict=false;
    const updateCounter=()=>{counter.textContent=`${textarea.value.length} / ${maxChars}`};
    const setStatus=(message,kind='')=>{status.textContent=String(message||'');status.className=`collection-memory-status${kind?` ${kind}`:''}`};
    const renderLegacyMemories=(items)=>{
      legacyMount.replaceChildren();
      const memories=(Array.isArray(items)?items:[]).map(item=>({name:text(item?.name||item?.id||this.t('历史资料','Legacy material')),content:String(item?.instructions??item?.content??'').trim()})).filter(item=>item.content);
      if(!memories.length)return;
      const details=make('details','collection-legacy-memories'),summary=make('summary','collection-legacy-summary',this.t('历史资料（未应用）','Historical material (not applied)'));
      details.append(summary,make('p','collection-legacy-note',this.t('旧版本保存的资料不会自动用于会话。需要时复制到上方，整理后保存。','Material saved by an older version is not used automatically. Copy what you need above, organize it, and save.')));
      const list=make('div','collection-legacy-list');
      for(const memory of memories){const item=make('article','collection-legacy-item');item.append(make('h4','collection-legacy-name',memory.name),make('pre','collection-legacy-content',memory.content));list.append(item)}
      details.append(list);legacyMount.append(details);
    };
    const setEditable=()=>{textarea.disabled=!loaded;textarea.readOnly=archived||saving||conflict;cancel.disabled=saving;clear.disabled=!loaded||archived||saving||conflict;save.disabled=!loaded||archived||saving||conflict};
    const loadMemory=async()=>{loaded=false;conflict=false;reopen.textContent=this.t('重试','Retry');reopen.hidden=true;textarea.disabled=true;clear.disabled=true;save.disabled=true;legacyMount.replaceChildren();setStatus(this.t('正在加载…','Loading…'));try{const result=await this.request(endpoint);maxChars=Math.min(8000,Math.max(1,Number(result?.maxChars)||8000));textarea.maxLength=maxChars;textarea.value=String(result?.instructions??'').slice(0,maxChars);revision=result?.revision??null;renderLegacyMemories(result?.legacyMemories);loaded=true;updateCounter();setStatus(archived?this.t('已封存，只能查看。','Archived; view only.'):this.t('保存后下一次提问生效。','Changes apply to the next prompt.'),'success');setEditable()}catch(error){textarea.value='';updateCounter();setStatus(error.message||this.t('加载失败，请重试。','Could not load; retry.'),'error');reopen.hidden=false}};
    const saveMemory=async()=>{if(!loaded||archived||saving||conflict)return;saving=true;setEditable();setStatus(this.t('正在保存…','Saving…'));try{const draft=String(textarea.value||'').slice(0,maxChars),result=await this.request(endpoint,{method:'PATCH',body:JSON.stringify({instructions:draft,revision})});revision=result?.revision??revision;textarea.value=String(result?.instructions??draft).slice(0,maxChars);updateCounter();setStatus(this.t('已保存，下一次提问生效。','Saved; changes apply to the next prompt.'),'success')}catch(error){const code=String(error?.body?.error?.code||error?.body?.error||error?.body?.code||'');if(error?.status===409&&code==='MEMORY_REVISION_CONFLICT'){conflict=true;reopen.textContent=this.t('重新打开加载','Reopen and load');setStatus(this.t('内容已被更新；请关闭后重新打开加载最新内容。当前编辑内容已保留。','The content changed elsewhere. Close and reopen to load the latest version. Your edits are preserved.'),'error');reopen.hidden=false}else setStatus(error.message||this.t('保存失败，请重试。','Could not save; retry.'),'error')}finally{saving=false;setEditable()}};
    form.addEventListener('submit',event=>{event.preventDefault();void saveMemory()});textarea.addEventListener('input',updateCounter);requestAnimationFrame(()=>textarea.focus());void loadMemory();
  }

  syncRuntimeContext() {
    const scope=this.scope(),collection=this.currentCollection(),project=collection?.projects?.[0]||null;
    const bridge=this.bridgeApi();
    if(bridge?.setCollectionContext)bridge.setCollectionContext(scope.collection?{collectionId:scope.collection,projectId:'',projectPath:project?.path||'',collectionName:collection?.name||'',projectName:'',status:collection?.status||'unknown',archived:collection?.status==='archived'}:null);
    document.body.dataset.collection=scope.collection||'';document.body.dataset.project=scope.project||'';document.body.dataset.collectionStatus=collection?.status||'normal';
  }

  async ensureDefaultProject(collection) {
    if(!collection?.id||Array.isArray(collection.projects)&&collection.projects.length)return true;
    const rawId=String(collection.id),id=encodeURIComponent(rawId);
    if(this.busy.has(`default:${rawId}`))return false;
    const result=await this.perform(`default:${rawId}`,()=>this.request(`/api/collections/${id}/projects`,{method:'POST',body:JSON.stringify({name:normalizeCollectionName(collection.name)||rawId,ifEmpty:true})}));
    return Boolean(result?.project||result?.collection||result?.id);
  }
  async selectCollection(collection) {
    if(!collection?.id)return;
    const collectionId=String(collection.id);
    if(collection.status==='active'&&(!Array.isArray(collection.projects)||!collection.projects.length)){
      if(!await this.ensureDefaultProject(collection))return;
      collection=this.data.collections.find(item=>String(item?.id||'')===collectionId)||collection;
    }
    const scope=this.scope();
    if(scope.collection===collectionId&&!scope.project){this.expanded.add(collectionId);this.render();this.syncRuntimeContext();return;}
    const target=buildCollectionScopeUrl(window.location,collectionId,'');
    window.location.assign(target);
  }
  leaveCollections() { window.location.assign(buildCollectionScopeUrl(window.location,'','')); }

  toggle(id) { const key=String(id); if(this.expanded.has(key))this.expanded.delete(key);else this.expanded.add(key);this.render(); }
  enterCollection(collection) {
    if(!collection?.id)return;
    void this.selectCollection(collection);
  }
  async openNewThread(collection) {
    if(!collection?.id)return;
    if(this.scope().collection!==String(collection.id)||this.scope().project){void this.selectCollection(collection);return;}
    if(collection.status==='active'&&(!Array.isArray(collection.projects)||!collection.projects.length)){
      if(!await this.ensureDefaultProject(collection))return;
      await this.load({silent:true});
    }
    this.bridgeApi()?.newThread?.();
  }
  button(label,className,handler,{disabled=false,title=''}={}) {
    const node=make('button',className,label);node.type='button';node.disabled=disabled;node.title=title||label;node.addEventListener('click',event=>{event.stopPropagation();handler(event)});return node;
  }
  statusLabel(status) { return ({active:this.t('活动','Active'),archived:this.t('已封存','Archived'),deleting:this.t('删除中','Deleting'),delete_failed:this.t('删除失败','Delete failed')})[status]||status||this.t('未知','Unknown'); }
  ensureHiddenThreadHost(section) {
    if(!this.scope().collection||this.threadHost)return;
    this.threadHost=make('div','collection-thread-host');
    this.threadHost.hidden=true;this.threadHost.setAttribute('aria-hidden','true');
    section.append(this.threadHost);
    this.bridgeApi()?.mountThreadSection?.(this.threadHost,{hidden:true});
  }

  render() {
    if(!this.root)return;
    this.normalizeLegacyProjectScope();
    const section=this.root;
    this.threadHost=null;
    this.bridgeApi()?.mountThreadSection?.(null);
    section.replaceChildren();
    const header=make('div','collections-heading'),title=make('div','collections-heading-copy');title.append(make('strong','collections-title',this.t('项目集合','Project collections')));
    const locationPending=this.loading||(!this.data.root&&!this.data.locations?.length);
    const actions=make('div','collections-heading-actions'),createCollection=this.button('+', 'collections-icon-button',()=>this.openNameDialog({mode:'create'}),{disabled:locationPending,title:this.t('新建集合','New collection')}),rootSettings=this.button('⚙','collections-icon-button',()=>this.openRootDialog(),{disabled:locationPending,title:this.t('设置集合根目录','Collection root settings')});createCollection.setAttribute('aria-label',this.t('新建集合','New collection'));rootSettings.setAttribute('aria-label',this.t('设置集合根目录','Collection root settings'));actions.append(createCollection,rootSettings);header.append(title,actions);
    if(this.scope().collection){const normal=this.button(this.t('普通会话','Regular conversations'),'collections-normal-workspace',()=>this.leaveCollections());section.append(normal);}
    section.append(header);
    if(this.data.partial){const note=make('div','collections-state warning',this.t('远程集合列表暂未同步，正在自动重试；已连接的会话可能仍正常运行。','Remote collection list is not synced yet. Retrying automatically; connected conversations may still be running.'));note.setAttribute('role','status');const error=this.data.locations?.find(item=>item.id==='remote')?.error;if(error?.message)note.title=error.message;note.append(this.button(this.t('重试同步','Retry sync'),'collections-retry',()=>void this.load()));section.append(note)}
    if(this.data.capabilities?.supported===false){section.append(make('div','collections-note',this.data.capabilities.message||this.t('当前后端未启用项目集合。','Collections are unavailable on this server.')));this.ensureHiddenThreadHost(section);return;}
    if(this.loading&&!this.data.collections.length){section.append(make('div','collections-state',this.t('正在读取集合…','Loading collections…')));this.ensureHiddenThreadHost(section);return;}
    if(!this.data.collections.length){
      if(this.error)section.append(this.renderLoadError());
      else section.append(make('div','collections-state',this.t('还没有项目集合','No project collections yet')));
      this.ensureHiddenThreadHost(section);return;
    }
    if(this.error)section.append(this.renderLoadError());
    const list=make('div','collections-list');for(const collection of this.data.collections)list.append(this.renderCollection(collection));section.append(list);
    if(this.threadHost&&!this.threadHost.parentNode)section.append(this.threadHost);
    if(this.threadHost)this.bridgeApi()?.mountThreadSection?.(this.threadHost,{hidden:Boolean(this.threadHost.hidden)});
  }

  renderLoadError() {
    const box=make('div','collections-state error');
    box.setAttribute('role','alert');
    box.append(make('div','',this.error?.message||this.t('集合列表刷新失败。','Could not refresh collections.')));
    box.append(this.button(this.t('重试','Retry'),'collections-retry',()=>void this.load()));
    return box;
  }

  renderCollection(collection) {
    const id=String(collection?.id||''),status=String(collection?.status||'active'),scope=this.scope(),runtimeStopped=Boolean(scope.collection===id&&this.bridgeApi()?.getState?.()?.collectionStopped),card=make('article',`collection-card collection-status-${status}`);card.dataset.collectionId=id;card.dataset.current=String(scope.collection===id);
    const head=make('div','collection-card-head'),toggle=this.button('', 'collection-toggle',()=>this.toggle(id),{title:this.expanded.has(id)?this.t('收起集合','Collapse collection'):this.t('展开集合','Expand collection')});toggle.setAttribute('aria-expanded',String(this.expanded.has(id)));toggle.setAttribute('aria-label',`${toggle.title}：${text(collection.name||id)}`);toggle.append(make('span','collection-chevron',this.expanded.has(id)?'⌄':'›'));
    const copy=this.button('', 'collection-card-copy',()=>this.selectCollection(collection)),name=make('strong','collection-name',text(collection.name||id)),meta=make('small','collection-meta',this.statusLabel(status));
    copy.setAttribute('aria-label',this.t(`进入集合：${text(collection.name||id)}`,`Open collection: ${text(collection.name||id)}`));
    if(scope.collection===id&&!scope.project)copy.setAttribute('aria-current','page');
    copy.append(name);if(collection.location){meta.textContent=`${this.locationLabel(collection.location)}${status!=='active'?` · ${this.statusLabel(status)}`:''}${collection.available===false?` · ${this.t('未同步','Not synced')}`:''}`;copy.append(meta)}else if(status!=='active')copy.append(meta);
    head.append(toggle,copy);card.append(head);

    const currentCollection=scope.collection===id&&!scope.project,primary=make('div','collection-card-primary-actions'),newThread=this.button(this.t('新建会话','New conversation'),'collection-new-thread',()=>this.openNewThread(collection),{disabled:status!=='active'||runtimeStopped||collection.available===false,title:this.t('在此集合中新建会话','Start a conversation in this collection')});
    newThread.setAttribute('aria-label',this.t(`在「${text(collection.name||id)}」中新建会话`,`New conversation in “${text(collection.name||id)}”`));primary.append(newThread);card.append(primary);
    primary.hidden=!currentCollection||!this.expanded.has(id);

    const actions=make('details','collection-card-actions'),summary=make('summary','collection-actions-summary',this.t('操作','Actions')),actionId=`collection-actions-${++this.actionSequence}`;
    summary.setAttribute('aria-label',this.t('集合操作','Collection actions'));summary.setAttribute('aria-controls',actionId);summary.setAttribute('aria-expanded','false');
    const actionMenu=make('div','collection-action-menu');actionMenu.setAttribute('id',actionId);actionMenu.setAttribute('role','group');
    const closeActions=()=>{actions.open=false;summary.setAttribute('aria-expanded','false')};
    const addAction=(node)=>{node.addEventListener('click',closeActions);actionMenu.append(node)};
    actions.addEventListener('toggle',()=>{const open=Boolean(actions.open);summary.setAttribute('aria-expanded',String(open));card.className=`collection-card collection-status-${status}${open?' collection-card-open':''}`;});
    actions.append(summary,actionMenu);
    addAction(this.button(this.t('用量','Usage'),'collection-action',()=>void this.usage(collection),{disabled:this.busy.has(`usage:${id}`)}));
    const memorySettings=this.button(this.t('指令与记忆','Instructions & memory'),'collection-action primary collection-memory-settings',()=>this.openMemoryDialog({collection}),{disabled:['deleting','delete_failed'].includes(status),title:this.t('集合指令与记忆','Collection instructions and memory')});memorySettings.setAttribute('aria-label',this.t('集合指令与记忆','Collection instructions and memory'));addAction(memorySettings);addAction(this.button(this.t('MCP 服务器…','MCP servers…'),'collection-action',()=>this.openMcpDialog({collection}),{disabled:['deleting','delete_failed'].includes(status),title:this.t('集合可使用的 MCP 服务器','MCP servers this collection can use')}));
    if(status==='archived')addAction(this.button(this.t('恢复','Restore'),'collection-action',()=>void this.setArchived(collection,false),{disabled:this.busy.has(`unarchive:${id}`)}));
    else if(status==='active')addAction(this.button(this.t('封存','Archive'),'collection-action',()=>void this.setArchived(collection,true),{disabled:this.busy.has(`archive:${id}`)}));
    addAction(this.button(this.t('重命名','Rename'),'collection-action',()=>this.openNameDialog({mode:'rename',collection}),{disabled:['deleting','delete_failed'].includes(status)}));
    const deleteBusy=Boolean(collection?.busy)||this.busy.has(`delete:${id}`),deleteLabel=['deleting','delete_failed'].includes(status)?this.t('继续删除','Retry delete'):this.t('删除','Delete');addAction(this.button(deleteLabel,'collection-action danger',()=>this.openDeleteDialog(collection),{disabled:deleteBusy,title:deleteLabel}));
    card.append(actions);
    const actionKeys=[`delete:${id}`,`archive:${id}`,`unarchive:${id}`,`rename:${id}`,`usage:${id}`],errorKey=actionKeys.find(key=>this.actionErrors.has(key)),storedError=collection?.error?.message||collection?.error||'',error=errorKey?this.actionErrors.get(errorKey):storedError?{message:String(storedError)}:null;
    if(error){const row=make('div','collection-inline-error',error.message),retry=errorKey?this.retryActions.get(errorKey):null;if(errorKey?.startsWith('delete:'))row.append(this.button(this.t('重试删除','Retry delete'),'collections-retry',()=>this.openDeleteDialog(collection)));else if(retry)row.append(this.button(this.t('重试','Retry'),'collections-retry',()=>void retry()));else if(storedError)row.append(this.button(this.t('重试删除','Retry delete'),'collections-retry',()=>this.openDeleteDialog(collection)));card.append(row)}
    const usage=this.usageCache.get(id);if(usage)card.append(make('div','collection-usage',`${this.t('文件占用','File usage')} ${formatCollectionBytes(usage.bytes)} · ${Number(usage.files||0).toLocaleString()} ${this.t('个文件','files')}`));else if(this.busy.has(`usage:${id}`))card.append(make('div','collection-usage muted',this.t('正在读取用量…','Reading usage…')));
    if(this.expanded.has(id)){
      const body=make('div','collection-card-body');
      if(status==='archived')body.append(make('div','collection-note',this.t('已封存集合不能启动官方运行时；恢复后可继续开发。','Archived collections cannot start the official runtime; restore it before development.')));
      else if(runtimeStopped&&scope.collection===id)body.append(make('div','collection-note',this.t('当前运行时已停止；恢复或刷新后继续开发。','The current runtime has stopped; restore or refresh before continuing.')));
      if(scope.collection===id){
        this.threadHost=make('div','collection-thread-host');
        body.append(this.threadHost);
      } else body.append(make('div','collection-note',this.t('点击集合名称进入并开始会话。','Open the collection to start a conversation.')));
      card.append(body);
    } else if(scope.collection===id){
      this.threadHost=make('div','collection-thread-host');
      this.threadHost.hidden=true;this.threadHost.setAttribute('aria-hidden','true');
    }
    return card;
  }

  mcpKindLabel(kind) { return kind==='config'?this.t('配置','Config'):String(kind||''); }
  // Shared by the create and edit dialogs. A stored name that this host no
  // longer lists stays visible and checked, so it can be unchecked.
  mcpChoiceField({location='local',stored=null}={}) {
    const field=make('fieldset','collection-mcp-field'),legend=make('legend','collection-mcp-legend',this.t('MCP 服务器','MCP servers'));
    const legacy=make('p','collection-location-note',this.t('此集合创建于可选 MCP 之前，当前可使用全部 MCP 服务器；保存后仅使用勾选项。','This collection predates the choice and can use all MCP servers; after saving, only the checked servers are used.'));
    legacy.hidden=Array.isArray(stored);
    const list=make('div','collection-mcp-list'),error=make('p','collection-mcp-status');error.setAttribute('role','alert');
    field.append(legend,make('p','collection-location-note',this.t('集合只能使用勾选的 MCP 服务器。','The collection can use only the checked MCP servers.')),legacy,list,error);
    const inputs=[];
    const addRow=(name,{checked,kind='',transport='',unavailable=false})=>{
      const label=make('label','collection-mcp-option'),input=document.createElement('input'),copy=make('span','collection-mcp-copy'),badges=make('span','collection-mcp-badges');
      input.type='checkbox';input.value=name;input.checked=checked;
      copy.append(make('span','collection-mcp-name',name),badges);
      if(kind)badges.append(make('span','collection-mcp-badge',this.mcpKindLabel(kind)));
      if(transport)badges.append(make('span','collection-mcp-badge',transport));
      if(unavailable)badges.append(make('span','collection-mcp-badge unavailable',this.t('不可用','Unavailable')));
      label.append(input,copy);list.append(label);inputs.push(input);
    };
    const load=async()=>{
      try {
        const result=await this.request(`/api/collections/mcp-servers?location=${encodeURIComponent(location)}`);
        const servers=(Array.isArray(result?.servers)?result.servers:[]).map(server=>({name:text(server?.name),kind:text(server?.kind),transport:text(server?.transport?.type)})).filter(server=>server.name);
        const chosen=Array.isArray(stored)?stored:null,bound=new Set(servers.map(server=>server.name));
        for(const server of servers)addRow(server.name,{checked:!chosen||chosen.includes(server.name),kind:server.kind,transport:server.transport});
        for(const name of chosen||[])if(!bound.has(name))addRow(name,{checked:true,unavailable:true});
        if(!inputs.length)list.append(make('p','collection-location-note',this.t('这台主机没有绑定 MCP 服务器。','No MCP servers are bound on this host.')));
      } catch(e) {
        error.textContent=e.message||this.t('无法读取 MCP 服务器列表。','Could not read the MCP server list.');
      }
    };
    return {node:field,ready:load(),value:()=>inputs.filter(input=>input.checked).map(input=>input.value)};
  }
  openMcpDialog({collection}) {
    const rawId=String(collection?.id||''),id=encodeURIComponent(rawId);if(!id)return;
    const collectionName=text(collection?.name||rawId);
    const form=this.dialogShell(this.t('MCP 服务器','MCP servers'),this.t(`「${collectionName}」可使用的 MCP 服务器。`,`MCP servers available to “${collectionName}”.`));
    const dialog=this.dialog,active=()=>this.dialog===dialog;
    const field=this.mcpChoiceField({location:collection?.location||'local',stored:Array.isArray(collection?.mcpServers)?collection.mcpServers:null});
    form.append(field.node);
    const note=make('p','collection-location-note');note.setAttribute('role','status');form.append(note);
    const error=make('p','error');error.setAttribute('role','alert');form.append(error);
    const actions=make('div','modal-actions'),cancel=this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog());
    let saving=false;
    const save=this.button(this.t('保存','Save'),'primary-button',async()=>{
      if(saving)return;
      await field.ready;
      if(!active())return;
      saving=true;save.disabled=true;cancel.disabled=true;error.textContent='';note.textContent='';
      const key=`mcp:${id}`;
      const result=await this.perform(key,()=>this.request(`/api/collections/${id}/mcp-servers`,{method:'PATCH',body:JSON.stringify({mcpServers:field.value()})}));
      saving=false;save.disabled=false;cancel.disabled=false;
      if(!active())return;
      if(!result){error.textContent=this.actionErrors.get(key)?.message||this.t('保存失败，请重试。','Could not save; retry.');return;}
      if(result.runtime==='pending'){note.textContent=this.t('已保存。正在进行的对话结束后生效。','Saved. Takes effect after the running conversations finish.');return;}
      this.closeDialog();
    });
    actions.append(cancel,save);form.append(actions);
    form.addEventListener('submit',event=>{event.preventDefault();save.click()});
  }

  closeDialog() {
    if(!this.dialog)return;
    const dialog=this.dialog;
    this.dialog=null;
    dialog.focus?.close();
    dialog.overlay?.remove();
  }
  dialogShell(title,description) {
    this.closeDialog();
    const overlay=make('div','modal collection-modal');
    overlay.setAttribute('role','dialog');
    overlay.setAttribute('aria-modal','true');
    const sequence=++this.dialogSequence,titleId=`collection-dialog-title-${sequence}`,descriptionId=`collection-dialog-description-${sequence}`;
    overlay.setAttribute('aria-labelledby',titleId);
    if(description)overlay.setAttribute('aria-describedby',descriptionId);
    const form=make('form','modal-card collection-modal-card');
    const head=make('div','modal-head'),copy=make('div',''),heading=make('h2','',title);
    heading.setAttribute('id',titleId);
    copy.append(heading);
    if(description){const detail=make('p','muted',description);detail.setAttribute('id',descriptionId);copy.append(detail)}
    const close=this.button('×','icon-button',()=>this.closeDialog(),{title:this.t('关闭','Close')});
    head.append(copy,close);form.append(head);overlay.append(form);
    const focus=createOverlayFocus({document,panel:overlay,background:[document.getElementById?.('app')].filter(Boolean),initialFocus:close,media:{matches:true}});
    overlay.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();this.closeDialog()}});
    overlay.addEventListener('click',event=>{if(event.target===overlay)this.closeDialog()});
    const trigger=document.activeElement?.closest?.('.collection-card-actions')?.querySelector?.('summary')||document.activeElement;document.body.append(overlay);this.dialog={overlay,form,focus};focus.open(trigger);return form;
  }
  openNameDialog({mode,collection=null}) {
    const isCreate=mode==='create',title=isCreate?this.t('新建项目集合','New project collection'):this.t('重命名项目集合','Rename project collection');
    const description=isCreate?this.t('创建后即可开始会话，文件和记忆保存在集合内。','Start a session after creation; files and memory stay in the collection.'):this.t('名称会显示在项目侧栏中。','This name appears in the project sidebar.');
    const form=this.dialogShell(title,description),creationLocation=this.data.location;
    if(isCreate&&creationLocation)form.append(make('p','collection-location-note',`${this.locationLabel(creationLocation)} · ${text(this.data.root)}`));
    const label=make('label','collection-form-label',this.t('名称','Name')),input=document.createElement('input');input.required=true;input.maxLength=160;input.autocomplete='off';input.value=isCreate?'':text(collection?.name||'');label.append(input);form.append(label);
    const mcp=isCreate?this.mcpChoiceField({location:creationLocation||'local',stored:[]}):null;if(mcp)form.append(mcp.node);
    const error=make('p','error');form.append(error);const actions=make('div','modal-actions');actions.append(this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),this.button(isCreate?this.t('创建','Create'):this.t('保存','Save'),'primary-button',async()=>{const value=normalizeCollectionName(input.value);if(!value){error.textContent=this.t('请输入名称。','Enter a name.');input.focus();return}const submit=actions.lastElementChild;submit.disabled=true;error.textContent='';let result;try{result=isCreate?await this.create(value,creationLocation,mcp?(await mcp.ready,mcp.value()):[]):await this.rename(collection,value);if(result){const resultCollection=result?.collection||result;this.closeDialog();if(isCreate&&resultCollection?.id)this.selectCollection(resultCollection);}else{const id=encodeURIComponent(String(collection?.id||'')),key=isCreate?'create':`rename:${id}`;error.textContent=this.actionErrors.get(key)?.message||this.t('操作失败，请重试。','The operation failed. Try again.');submit.disabled=false;}}catch(e){error.textContent=e.message;submit.disabled=false;}}));form.append(actions);form.addEventListener('submit',event=>{event.preventDefault();actions.lastElementChild.click()});requestAnimationFrame(()=>input.focus());
  }
  locationLabel(location) { return location==='remote'?this.t('远程开发机','Remote development host'):this.t('本机服务器','Local Web server'); }
  openRootDialog() {
    const form=this.dialogShell(this.t('集合根目录','Collection root'),this.t('先选择机器，再选择该机器上的目录。仅影响新集合，不会搬迁已有集合。','Choose a host and a directory on that host. Existing collections are not moved.'));
    form.className+=' collection-root-dialog';
    const dialog=this.dialog;dialog.overlay.className+=' collection-root-modal';
    const locations=Array.isArray(this.data.locations)?this.data.locations:[{id:'local',root:this.data.root}],drafts=new Map(locations.map(item=>[item.id,item.root||'']));
    const hostLabel=make('label','collection-form-label',this.t('存储与运行位置','Storage & execution host')),host=document.createElement('select');host.setAttribute('aria-label',this.t('存储与运行位置','Storage & execution host'));
    for(const id of ['local','remote']){const option=make('option','',this.locationLabel(id));option.value=id;option.disabled=!locations.some(item=>item.id===id);if(option.disabled)option.textContent+=this.t('（未配置）',' (not configured)');host.append(option)}
    host.value=this.data.location||'local';hostLabel.append(host);form.append(hostLabel,make('p','collection-location-note',this.t('本机指运行 Web 的服务器，不是当前手机或电脑。','Local means the server running this Web app, not your phone or browser computer.')));
    const label=make('label','collection-form-label',this.t('根目录','Root directory')),input=document.createElement('input');input.required=true;input.type='text';input.autocomplete='off';input.value=text(drafts.get(host.value)||this.data.root||'');input.setAttribute('aria-label',this.t('根目录','Root directory'));label.append(input);form.append(label);
    const toolbar=make('div','collection-directory-toolbar'),browse=this.button(this.t('浏览路径','Browse path'),'secondary-button',()=>void navigate(input.value.trim())),up=this.button(this.t('上一级','Parent directory'),'secondary-button',()=>{if(current?.parent)void navigate(current.parent)});up.disabled=true;toolbar.append(browse,up);form.append(toolbar);
    const status=make('p','collection-directory-status');status.setAttribute('aria-live','polite');form.append(status);
    const list=make('div','collection-directory-list');list.setAttribute('role','group');list.setAttribute('aria-label',this.t('子文件夹','Subfolders'));form.append(list);
    const folderLabel=make('label','collection-form-label',this.t('新建文件夹','New folder')),folderRow=make('div','collection-directory-new'),folder=document.createElement('input');folder.type='text';folder.autocomplete='off';folder.maxLength=255;folder.placeholder=this.t('文件夹名称','Folder name');folder.setAttribute('aria-label',this.t('文件夹名称','Folder name'));
    const mkdir=this.button(this.t('新建并进入','Create & open'),'secondary-button',()=>void createFolder());folderRow.append(folder,mkdir);folderLabel.append(folderRow);form.append(folderLabel);
    const error=make('p','error');error.setAttribute('role','alert');form.append(error);
    let current=null,sequence=0,loading=false,saving=false;
    const active=()=>this.dialog===dialog;
    const controls=()=>{host.disabled=saving;input.disabled=saving;browse.disabled=loading||saving;up.disabled=loading||saving||!current?.parent;mkdir.disabled=loading||saving||!current?.writable;folder.disabled=loading||saving;save.disabled=loading||saving;cancel.disabled=saving};
    const navigate=async value=>{
      const ticket=++sequence,location=host.value;current=null;loading=true;list.replaceChildren();error.textContent='';status.textContent=this.t('正在读取目录…','Loading directories…');controls();
      try {
        const result=await this.request(`/api/collections/directories?location=${encodeURIComponent(location)}&path=${encodeURIComponent(value||'/')}`);
        if(!active()||ticket!==sequence)return;
        current=result;input.value=result.path;drafts.set(location,result.path);status.textContent=`${this.locationLabel(location)} · ${result.path}${result.truncated?this.t('（目录较多，列表已截断）',' (list truncated)'):''}`;
        for(const item of result.directories||[])list.append(this.button(`📁 ${item.name}`,'collection-directory-item',()=>void navigate(item.path)));
        if(!result.directories?.length)list.append(make('p','collection-location-note',this.t('此目录没有子文件夹。','No subfolders in this directory.')));
        if(!result.selectable)status.textContent+=this.t(' · 请进入或新建子文件夹后选择。',' · Choose or create a subfolder.');
      } catch(e){if(active()&&ticket===sequence){status.textContent='';error.textContent=e.message}}
      finally{if(active()&&ticket===sequence){loading=false;controls()}}
    };
    const createFolder=async()=>{
      if(!current||loading||saving)return;
      const parent=current.path,name=folder.value.trim(),location=host.value;if(!name){error.textContent=this.t('请输入文件夹名称。','Enter a folder name.');return}
      saving=true;controls();error.textContent='';
      try{const result=await this.request(`/api/collections/directories?location=${encodeURIComponent(location)}`,{method:'POST',body:JSON.stringify({parent,name})});if(!active())return;folder.value='';saving=false;await navigate(result.path)}
      catch(e){if(active())error.textContent=e.message}
      finally{if(active()){saving=false;controls()}}
    };
    const actions=make('div','modal-actions'),cancel=this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),save=this.button(this.t('保存','Save'),'primary-button',async()=>{
      const value=input.value.trim();if(loading||saving)return;if(!value){error.textContent=this.t('请输入路径。','Enter a path.');return}
      saving=true;controls();error.textContent='';
      try{if(await this.saveRoot(value,host.value)){if(active())this.closeDialog()}else if(active())error.textContent=this.actionErrors.get('settings')?.message||this.t('保存失败，请重试。','Could not save the root directory.')}
      catch(e){if(active())error.textContent=e.message}
      finally{if(active()){saving=false;controls()}}
    });actions.append(cancel,save);form.append(actions);
    let previousHost=host.value;
    host.addEventListener('change',()=>{drafts.set(previousHost,input.value);previousHost=host.value;input.value=text(drafts.get(host.value)||'/');void navigate(input.value)});
    input.addEventListener('input',()=>{drafts.set(host.value,input.value)});
    folder.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();void createFolder()}});
    form.addEventListener('submit',event=>{event.preventDefault();save.click()});
    controls();void navigate(input.value);requestAnimationFrame(()=>host.focus());
  }
  openDeleteDialog(collection) {
    const expected=text(collection?.name||''),id=String(collection?.id||''),form=this.dialogShell(this.t('彻底删除项目集合','Permanently delete project collection'),this.t('这会停止并删除集合管理的本地环境、项目数据、会话和缓存，不会删除 GitHub、部署或云端资源。此操作不可恢复。','This stops and removes the collection-managed local environment, project data, threads, and caches. GitHub, deployments, and cloud resources are not deleted. This cannot be undone.'));form.append(make('p','collection-delete-warning',this.t(`请输入集合名称「${expected}」确认删除。`,`Type the collection name “${expected}” to confirm deletion.`)));const label=make('label','collection-form-label',this.t('确认名称','Confirmation name')),input=document.createElement('input');input.required=true;input.autocomplete='off';input.setAttribute('aria-describedby','collection-delete-confirmation');label.append(input);form.append(label);const error=make('p','error');error.id='collection-delete-confirmation';form.append(error);const actions=make('div','modal-actions'),cancel=this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),submit=this.button(this.t('删除集合','Delete collection'),'danger-button',async()=>{submit.disabled=true;try{const result=await this.delete(collection,input.value);if(result)this.closeDialog();else{error.textContent=this.actionErrors.get(`delete:${encodeURIComponent(id)}`)?.message||this.t('删除失败，可重试。','Deletion failed; you can retry.');submit.disabled=false;}}catch(e){error.textContent=e.message;submit.disabled=false;}});submit.disabled=true;actions.append(cancel,submit);form.append(actions);input.addEventListener('input',()=>{const matches=input.value===expected;submit.disabled=!matches;error.textContent=matches?'':this.t('名称必须完全一致。','The name must match exactly.')});form.addEventListener('submit',event=>{event.preventDefault();if(!submit.disabled)submit.click()});requestAnimationFrame(()=>input.focus());
    /* A failed DELETE stays visible as delete_failed and can be retried from
       the same dialog, so a transient process/filesystem error never gets
       mistaken for a completed cleanup. */
    void id;
  }
}

export function clearCollectionBrowserKeys(storage,id) {
  if(!storage)return 0;const prefixes=[collectionStoragePrefix(id),`cweb:managed:${String(id)}:`];let count=0;
  for(let index=storage.length-1;index>=0;index-=1){const key=storage.key(index);if(key&&prefixes.some(prefix=>key.startsWith(prefix))){storage.removeItem(key);count+=1;}}
  return count;
}

export function initCollectionsUI(options={}) {
  if(typeof window==='undefined'||typeof document==='undefined')return null;
  const controller=new CollectionsController(options);controller.render();void controller.load();window.addEventListener('cweb:app-ready',()=>{controller.syncRuntimeContext();void controller.load({silent:true})});window.addEventListener('cweb:collection-stopped',event=>{const id=String(event.detail?.id||event.detail?.collectionId||'');if(!id||id===String(controller.scope().collection||'')){controller.syncRuntimeContext();void controller.load({silent:true})}});window.addEventListener('cweb:create-collection',()=>controller.openNameDialog({mode:'create'}));window.addEventListener('focus',()=>{if(controller.data.partial||controller.error||controller.scope().collection&&controller.bridge?.getState?.()?.collectionStopped)void controller.load({silent:true})});document.addEventListener?.('visibilitychange',()=>{if(document.visibilityState==='visible'&&(controller.data.partial||controller.error))void controller.load({silent:true})});window.addEventListener('storage',event=>{if(event.key==='cweb_lang')controller.render()});if(typeof MutationObserver==='function')new MutationObserver(()=>controller.render()).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});return controller;
}

if(typeof window!=='undefined'&&typeof document!=='undefined') {
  window.cwebCollections={readCollectionScope,buildCollectionScopeUrl,formatCollectionBytes,normalizeCollectionName,collectionStoragePrefix,clearCollectionBrowserKeys,CollectionsController};
  initCollectionsUI();
}

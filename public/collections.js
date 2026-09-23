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
  }

  get language() { return document.documentElement.lang?.startsWith('en')?'en':'zh'; }
  bridgeApi() {
    const live=globalThis.__cwebAppBridge;
    return live&&live!==this.bridge&&typeof live.mountThreadSection==='function'?live:(this.bridge||live);
  }
  t(zh,en) { return this.language==='en'?en:zh; }
  scope() { return readCollectionScope(window.location); }
  currentCollection() { const id=this.scope().collection; return this.data.collections.find(item=>String(item?.id||'')===id)||null; }
  currentProject() { const scope=this.scope(),collection=this.currentCollection(); return collection?.projects?.find(item=>String(item?.id||'')===scope.project)||null; }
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
      if(previousCollection&&!stillExists){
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
    finally { this.loading=false; this.render(); }
  }

  async perform(key,action,{reload=true}={}) {
    this.busy.add(key); this.actionErrors.delete(key); this.retryActions.delete(key); this.render();
    try { const result=await action(); if(reload)await this.load({silent:true}); return result; }
    catch(error) { this.actionErrors.set(key,error); this.retryActions.set(key,action); return null; }
    finally { this.busy.delete(key); this.render(); }
  }

  async create(name) {
    const value=normalizeCollectionName(name); if(!value)return null;
    return this.perform('create',()=>this.request('/api/collections',{method:'POST',body:JSON.stringify({name:value})}));
  }
  async rename(collection,name) {
    const value=normalizeCollectionName(name),id=encodeURIComponent(String(collection?.id||'')); if(!value||!id)return null;
    return this.perform(`rename:${id}`,()=>this.request(`/api/collections/${id}`,{method:'PATCH',body:JSON.stringify({name:value})}));
  }
  async addProject(collection,name,{ifEmpty=false}={}) {
    const value=normalizeCollectionName(name),id=encodeURIComponent(String(collection?.id||'')); if(!value||!id)return null;
    return this.perform(`project:${id}`,()=>this.request(`/api/collections/${id}/projects`,{method:'POST',body:JSON.stringify({name:value,...(ifEmpty?{ifEmpty:true}:{})})}));
  }
  async setArchived(collection,archived) {
    const rawId=String(collection?.id||''),id=encodeURIComponent(rawId); if(!id)return null;
    const action=archived?'archive':'unarchive';
    const result=await this.perform(`${action}:${id}`,()=>this.request(`/api/collections/${id}/${action}`,{method:'POST',body:'{}'}));
    if(result?.collection?.status==='active'&&!archived&&this.scope().collection===rawId)this.reloadScopedRuntime();
    return result;
  }
  async saveRoot(root) {
    const value=String(root??'').trim(); if(!value)return null;
    return this.perform('settings',()=>this.request('/api/collections/settings',{method:'PATCH',body:JSON.stringify({root:value})}));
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

  memoryEndpoint(collection,project=null) {
    const collectionId=encodeURIComponent(String(collection?.id||'')),projectId=encodeURIComponent(String(project?.id||''));
    if(!collectionId)return '';
    return projectId?`/api/collections/${collectionId}/projects/${projectId}/memory`:`/api/collections/${collectionId}/memory`;
  }

  openMemoryDialog({collection,project=null}) {
    const endpoint=this.memoryEndpoint(collection,project);if(!endpoint)return;
    const archived=String(collection?.status||'active')!=='active',collectionName=text(collection?.name||collection?.id||''),projectName=text(project?.name||project?.id||''),scopeLabel=project?this.t(`项目「${projectName}」专属，仅该项目可用。`,`Project “${projectName}” only; available only to this project.`):this.t(`集合「${collectionName}」通用，各项目可用。`,`Collection “${collectionName}”; available to all projects.`),title=this.t('自定义指令与记忆','Custom instructions & memory');
    const form=this.dialogShell(title,scopeLabel),facts=make('p','collection-memory-facts',this.t('可填写背景、开发约定、凭据和资料；内容会随提问发给模型，不写入项目源码。旧会话可能保留已使用的历史内容。','You can add background, development conventions, credentials, and reference material. This content is sent with prompts, not written to project source. Older threads may retain history that already used it.'));
    form.append(facts);
    const status=make('p','collection-memory-status',this.t('正在加载…','Loading…')),reopen=this.button(this.t('重试','Retry'),'collections-retry',()=>{if(conflict){this.closeDialog();this.openMemoryDialog({collection,project})}else void loadMemory()});reopen.hidden=true;
    const statusRow=make('div','collection-memory-status-row');statusRow.append(status,reopen);form.append(statusRow);
    const label=make('label','collection-memory-label',this.t('内容','Instructions and memory'));label.setAttribute('for','collectionMemoryTextarea');form.append(label);
    const textarea=document.createElement('textarea');textarea.id='collectionMemoryTextarea';textarea.setAttribute('aria-label',this.t('自定义指令与记忆','Custom instructions and memory'));textarea.className='collection-memory-textarea';textarea.rows=12;textarea.maxLength=8000;textarea.autocomplete='off';textarea.spellcheck=false;textarea.placeholder=this.t('填写会随下一次提问生效的背景和约定…','Add background and conventions used with the next prompt…');textarea.disabled=true;form.append(textarea);
    const counter=make('small','collection-memory-counter','0 / 8000');form.append(counter);
    const actions=make('div','modal-actions'),cancel=this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),clear=this.button(this.t('清空草稿','Clear draft'),'secondary-button',()=>{textarea.value='';updateCounter();setStatus(this.t('草稿已清空，保存后生效。','Draft cleared; save to apply it.'),'success')}),save=this.button(this.t('保存','Save'),'primary-button',()=>void saveMemory());clear.disabled=true;save.disabled=true;actions.append(cancel,clear,save);form.append(actions);
    let revision=null,maxChars=8000,loaded=false,saving=false,conflict=false;
    const updateCounter=()=>{counter.textContent=`${textarea.value.length} / ${maxChars}`};
    const setStatus=(message,kind='')=>{status.textContent=String(message||'');status.className=`collection-memory-status${kind?` ${kind}`:''}`};
    const setEditable=()=>{textarea.disabled=!loaded;textarea.readOnly=archived||saving||conflict;cancel.disabled=saving;clear.disabled=!loaded||archived||saving||conflict;save.disabled=!loaded||archived||saving||conflict};
    const loadMemory=async()=>{loaded=false;conflict=false;reopen.textContent=this.t('重试','Retry');reopen.hidden=true;textarea.disabled=true;clear.disabled=true;save.disabled=true;setStatus(this.t('正在加载…','Loading…'));try{const result=await this.request(endpoint);maxChars=Math.min(8000,Math.max(1,Number(result?.maxChars)||8000));textarea.maxLength=maxChars;textarea.value=String(result?.instructions??'').slice(0,maxChars);revision=result?.revision??null;loaded=true;updateCounter();setStatus(archived?this.t('已封存，只能查看。','Archived; view only.'):this.t('保存后下一次提问生效。','Changes apply to the next prompt.'),'success');setEditable()}catch(error){textarea.value='';updateCounter();setStatus(error.message||this.t('加载失败，请重试。','Could not load; retry.'),'error');reopen.hidden=false}};
    const saveMemory=async()=>{if(!loaded||archived||saving||conflict)return;saving=true;setEditable();setStatus(this.t('正在保存…','Saving…'));try{const draft=String(textarea.value||'').slice(0,maxChars),result=await this.request(endpoint,{method:'PATCH',body:JSON.stringify({instructions:draft,revision})});revision=result?.revision??revision;textarea.value=String(result?.instructions??draft).slice(0,maxChars);updateCounter();setStatus(this.t('已保存，下一次提问生效。','Saved; changes apply to the next prompt.'),'success')}catch(error){const code=String(error?.body?.error?.code||error?.body?.error||error?.body?.code||'');if(error?.status===409&&code==='MEMORY_REVISION_CONFLICT'){conflict=true;reopen.textContent=this.t('重新打开加载','Reopen and load');setStatus(this.t('内容已被更新；请关闭后重新打开加载最新内容。当前编辑内容已保留。','The content changed elsewhere. Close and reopen to load the latest version. Your edits are preserved.'),'error');reopen.hidden=false}else setStatus(error.message||this.t('保存失败，请重试。','Could not save; retry.'),'error')}finally{saving=false;setEditable()}};
    form.addEventListener('submit',event=>{event.preventDefault();void saveMemory()});textarea.addEventListener('input',updateCounter);requestAnimationFrame(()=>textarea.focus());void loadMemory();
  }

  syncRuntimeContext() {
    const scope=this.scope(),collection=this.currentCollection(),project=this.currentProject();
    const bridge=this.bridgeApi();
    if(bridge?.setCollectionContext)bridge.setCollectionContext(scope.collection?{collectionId:scope.collection,projectId:scope.project||'',projectPath:project?.path||'',collectionName:collection?.name||'',projectName:project?.name||'',projectCount:this.projectCount(collection),status:collection?.status||'unknown',archived:collection?.status==='archived'}:null);
    document.body.dataset.collection=scope.collection||'';document.body.dataset.project=scope.project||'';document.body.dataset.collectionStatus=collection?.status||'normal';
  }

  selectProject(collection,project) {
    if(collection?.status!=='active'||!project?.id)return;
    const collectionId=String(collection.id),projectId=String(project.id),scope=this.scope();
    if(scope.collection===collectionId&&scope.project===projectId){this.expanded.add(collectionId);this.render();this.syncRuntimeContext();return;}
    const target=buildCollectionScopeUrl(window.location,collectionId,projectId);
    window.location.assign(target);
  }
  leaveCollections() { window.location.assign(buildCollectionScopeUrl(window.location,'','')); }

  toggle(id) { const key=String(id); if(this.expanded.has(key))this.expanded.delete(key);else this.expanded.add(key);this.render(); }
  async enterCollection(collection) {
    const id=String(collection?.id||''),projects=Array.isArray(collection?.projects)?collection.projects:[],scope=this.scope(),runtimeStopped=Boolean(scope.collection===id&&this.bridgeApi()?.getState?.()?.collectionStopped);
    if(collection?.status!=='active'||runtimeStopped){this.toggle(id);return;}
    if(projects.length===1){this.selectProject(collection,projects[0]);return;}
    if(projects.length===0){
      if(this.busy.has(`project:${id}`))return;
      this.expanded.add(id);this.render();
      const result=await this.addProject(collection,collection.name,{ifEmpty:true});
      if(result?.project?.id)this.selectProject(collection,result.project);
      return;
    }
    this.toggle(id);
  }
  projectCount(collection) { return Array.isArray(collection?.projects)?collection.projects.length:0; }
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
    const section=this.root;
    this.threadHost=null;
    this.bridgeApi()?.mountThreadSection?.(null);
    section.replaceChildren();
    const header=make('div','collections-heading'),title=make('div','collections-heading-copy');title.append(make('strong','collections-title',this.t('项目集合','Project collections')));
    const actions=make('div','collections-heading-actions'),createCollection=this.button('+', 'collections-icon-button',()=>this.openNameDialog({mode:'create'}),{title:this.t('新建集合','New collection')}),rootSettings=this.button('⚙','collections-icon-button',()=>this.openRootDialog(),{title:this.t('设置集合根目录','Collection root settings')});createCollection.setAttribute('aria-label',this.t('新建集合','New collection'));rootSettings.setAttribute('aria-label',this.t('设置集合根目录','Collection root settings'));actions.append(createCollection,rootSettings);header.append(title,actions);section.append(header);
    const normal=this.button(this.t('普通工作区','Regular workspace'),'collections-normal-workspace',()=>this.leaveCollections(),{disabled:!this.scope().collection});normal.setAttribute('aria-current',String(!this.scope().collection));section.append(normal);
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
    const id=String(collection?.id||''),status=String(collection?.status||'active'),scope=this.scope(),count=this.projectCount(collection),runtimeStopped=Boolean(scope.collection===id&&this.bridgeApi()?.getState?.()?.collectionStopped),card=make('article',`collection-card collection-status-${status}`);card.dataset.collectionId=id;
    const head=make('div','collection-card-head'),toggle=this.button('', 'collection-toggle',()=>this.toggle(id),{title:this.expanded.has(id)?this.t('收起集合','Collapse collection'):this.t('展开集合','Expand collection')});toggle.append(make('span','collection-chevron',this.expanded.has(id)?'⌄':'›'));
    const directEntry=count===1&&status==='active'&&!runtimeStopped,copy=this.button('', 'collection-card-copy',()=>{if(directEntry)this.selectProject(collection,collection.projects[0]);else void this.enterCollection(collection)}),name=make('strong','collection-name',text(collection.name||id)),metaParts=[this.statusLabel(status)];if(count>1)metaParts.push(`${count} ${this.t('个工作目录','workspaces')}`);else if(count===0)metaParts.push(this.t('需要工作目录','Workspace needed'));const meta=make('small','collection-meta',metaParts.join(' · '));copy.setAttribute('aria-label',this.t(`进入集合：${text(collection.name||id)}`,`Open collection: ${text(collection.name||id)}`));if(scope.collection===id)copy.setAttribute('aria-current','page');if(!directEntry)copy.setAttribute('aria-expanded',String(this.expanded.has(id)));copy.append(name,meta);const badge=make('span',`collection-status-badge ${status}`,this.statusLabel(status));head.append(toggle,copy,badge);card.append(head);

    /* Keep the tree calm by putting infrequent collection actions behind one
       native disclosure. The summary remains keyboard accessible, while
       every existing action keeps its original handler and busy state. */
    const actions=make('details','collection-card-actions'),summary=make('summary','collection-actions-summary',this.t('操作','Actions')),actionId=`collection-actions-${++this.actionSequence}`;
    summary.setAttribute('aria-label',this.t('集合操作','Collection actions'));summary.setAttribute('aria-controls',actionId);summary.setAttribute('aria-expanded','false');
    const actionMenu=make('div','collection-action-menu');actionMenu.setAttribute('id',actionId);actionMenu.setAttribute('role','group');
    const closeActions=()=>{actions.open=false;summary.setAttribute('aria-expanded','false')};
    const addAction=(node)=>{node.addEventListener('click',closeActions);actionMenu.append(node)};
    actions.addEventListener('toggle',()=>{const open=Boolean(actions.open);summary.setAttribute('aria-expanded',String(open));card.className=`collection-card collection-status-${status}${open?' collection-card-open':''}`;});
    actions.append(summary,actionMenu);
    addAction(this.button(this.t('用量','Usage'),'collection-action',()=>void this.usage(collection),{disabled:this.busy.has(`usage:${id}`)}));
    const memorySettings=this.button(this.t('集合记忆','Collection memory'),'collection-action collection-memory-settings',()=>this.openMemoryDialog({collection}),{disabled:['deleting','delete_failed'].includes(status),title:this.t('集合自定义指令与记忆','Collection custom instructions and memory')});memorySettings.setAttribute('aria-label',this.t('集合自定义指令与记忆','Collection custom instructions and memory'));addAction(memorySettings);
    if(count===1){const projectMemory=this.button(this.t('工作目录记忆','Workspace memory'),'collection-action collection-project-memory-settings',()=>this.openMemoryDialog({collection,project:collection.projects[0]}),{disabled:['deleting','delete_failed'].includes(status),title:this.t('工作目录自定义指令与记忆','Workspace custom instructions and memory')});projectMemory.setAttribute('aria-label',this.t('工作目录自定义指令与记忆','Workspace custom instructions and memory'));addAction(projectMemory)}
    if(status==='active')addAction(this.button(this.t('添加工作目录','Add workspace'),'collection-action',()=>this.openNameDialog({mode:'project',collection}),{disabled:runtimeStopped||this.busy.has(`project:${id}`),title:this.t('添加工作目录','Add workspace')}));
    if(status==='archived')addAction(this.button(this.t('恢复','Restore'),'collection-action',()=>void this.setArchived(collection,false),{disabled:this.busy.has(`unarchive:${id}`)}));
    else if(status==='active')addAction(this.button(this.t('封存','Archive'),'collection-action',()=>void this.setArchived(collection,true),{disabled:this.busy.has(`archive:${id}`)}));
    addAction(this.button(this.t('重命名','Rename'),'collection-action',()=>this.openNameDialog({mode:'rename',collection}),{disabled:['deleting','delete_failed'].includes(status)}));
    const deleteBusy=Boolean(collection?.busy)||this.busy.has(`delete:${id}`),deleteLabel=['deleting','delete_failed'].includes(status)?this.t('继续删除','Retry delete'):this.t('删除','Delete');addAction(this.button(deleteLabel,'collection-action danger',()=>this.openDeleteDialog(collection),{disabled:deleteBusy,title:deleteLabel}));
    card.append(actions);
    const actionKeys=[`delete:${id}`,`archive:${id}`,`unarchive:${id}`,`rename:${id}`,`usage:${id}`,`project:${id}`],errorKey=actionKeys.find(key=>this.actionErrors.has(key)),storedError=collection?.error?.message||collection?.error||'',error=errorKey?this.actionErrors.get(errorKey):storedError?{message:String(storedError)}:null;if(error){const row=make('div','collection-inline-error',error.message),retry=errorKey?this.retryActions.get(errorKey):null;if(errorKey?.startsWith('delete:'))row.append(this.button(this.t('重试删除','Retry delete'),'collections-retry',()=>this.openDeleteDialog(collection)));else if(errorKey?.startsWith('project:'))row.append(this.button(this.t('重试进入','Retry entry'),'collections-retry',()=>void this.enterCollection(collection)));else if(retry)row.append(this.button(this.t('重试','Retry'),'collections-retry',()=>void retry()));else if(storedError)row.append(this.button(this.t('重试删除','Retry delete'),'collections-retry',()=>this.openDeleteDialog(collection)));card.append(row)}
    const usage=this.usageCache.get(id);if(usage)card.append(make('div','collection-usage',`${this.t('文件占用','File usage')} ${formatCollectionBytes(usage.bytes)} · ${Number(usage.files||0).toLocaleString()} ${this.t('个文件','files')}`));else if(this.busy.has(`usage:${id}`))card.append(make('div','collection-usage muted',this.t('正在读取用量…','Reading usage…')));
    if(this.expanded.has(id)){
      const body=make('div','collection-card-body');
      if(status==='archived')body.append(make('div','collection-note',this.t('已封存集合不能启动官方运行时；恢复后可继续开发。','Archived collections cannot start the official runtime; restore it before development.')));
      else if(runtimeStopped&&this.scope().collection===id)body.append(make('div','collection-note',this.t('当前运行时已停止；恢复或刷新后继续开发。','The current runtime has stopped; restore or refresh before continuing.')));
      if(count===0)body.append(make('div','collection-note',this.t('集合内还没有工作目录，请在“操作”中添加。','This collection has no workspace yet. Add one from “Actions”.')));
      if(count>1){
        const projects=make('div','collection-projects');
        for(const project of collection.projects||[]){
          const selected=this.scope().collection===id&&this.scope().project===String(project?.id||''),row=make('div',`collection-project-row ${selected?'selected':''}`),pbutton=this.button(text(project?.name||project?.id||''),`collection-project ${selected?'selected':''}`,()=>this.selectProject(collection,project),{disabled:status!=='active'||runtimeStopped,title:status==='active'&&!runtimeStopped?this.t('进入工作目录','Open workspace'):this.t('请先恢复集合或刷新','Restore the collection or refresh first')});
          pbutton.append(make('small','collection-project-path',text(project?.path||'')));
          const settings=this.button('⚙','collection-project-settings',()=>this.openMemoryDialog({collection,project}),{disabled:['deleting','delete_failed'].includes(status),title:this.t('项目自定义指令与记忆','Project custom instructions & memory')});
          settings.setAttribute('aria-label',this.t('项目自定义指令与记忆','Project custom instructions & memory'));
          row.append(pbutton,settings);projects.append(row);
        }
        body.append(projects);
      }
      const isCurrent=scope.collection===id;
      if(isCurrent){
        this.threadHost=make('div','collection-thread-host');
        if(!this.currentProject()){this.threadHost.hidden=true;this.threadHost.setAttribute('aria-hidden','true')}
        body.append(this.threadHost);
      }
      card.append(body);
    } else if(scope.collection===id){
      this.threadHost=make('div','collection-thread-host');
      this.threadHost.hidden=true;this.threadHost.setAttribute('aria-hidden','true');
    }
    return card;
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
    const isCreate=mode==='create',isProject=mode==='project',title=isCreate?this.t('新建项目集合','New project collection'):isProject?this.t('添加工作目录','Add workspace'):this.t('重命名项目集合','Rename project collection');
    const description=isCreate?this.t('创建后即可开始会话，文件和记忆保存在集合内。','Start a session after creation; files and memory stay in the collection.'):isProject?this.t('工作目录会归属于当前集合。','The workspace will belong to this collection.'):this.t('名称会显示在项目侧栏中。','This name appears in the project sidebar.');
    const form=this.dialogShell(title,description);
    const label=make('label','collection-form-label',this.t('名称','Name')),input=document.createElement('input');input.required=true;input.maxLength=160;input.autocomplete='off';input.value=isCreate||isProject?'':text(collection?.name||'');label.append(input);form.append(label);const error=make('p','error');form.append(error);const actions=make('div','modal-actions');actions.append(this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),this.button(isCreate?this.t('创建','Create'):this.t('保存','Save'),'primary-button',async()=>{const value=normalizeCollectionName(input.value);if(!value){error.textContent=this.t('请输入名称。','Enter a name.');input.focus();return}const submit=actions.lastElementChild;submit.disabled=true;error.textContent='';let result;try{result=isCreate?await this.create(value):isProject?await this.addProject(collection,value):await this.rename(collection,value);if(result){const resultCollection=result?.collection||result,targetCollection=resultCollection?.id?resultCollection:collection,createdProject=result?.project||resultCollection?.projects?.[0];this.closeDialog();if(isCreate&&createdProject?.id)this.selectProject(targetCollection,createdProject);}else{const id=encodeURIComponent(String(collection?.id||'')),key=isCreate?'create':isProject?`project:${id}`:`rename:${id}`;error.textContent=this.actionErrors.get(key)?.message||this.t('操作失败，请重试。','The operation failed. Try again.');submit.disabled=false;}}catch(e){error.textContent=e.message;submit.disabled=false;}}));form.append(actions);form.addEventListener('submit',event=>{event.preventDefault();actions.lastElementChild.click()});requestAnimationFrame(()=>input.focus());
  }
  openRootDialog() {
    const form=this.dialogShell(this.t('集合根目录','Collection root'),this.t('新集合会创建在这个绝对路径下。','New collections are created under this absolute path.'));const label=make('label','collection-form-label',this.t('根目录','Root directory')),input=document.createElement('input');input.required=true;input.type='text';input.value=text(this.data.root||'');label.append(input);form.append(label);const error=make('p','error');form.append(error);const actions=make('div','modal-actions');actions.append(this.button(this.t('取消','Cancel'),'secondary-button',()=>this.closeDialog()),this.button(this.t('保存','Save'),'primary-button',async()=>{const value=input.value.trim();if(!value){error.textContent=this.t('请输入路径。','Enter a path.');return}const submit=actions.lastElementChild;submit.disabled=true;try{if(await this.saveRoot(value))this.closeDialog();else{error.textContent=this.actionErrors.get('settings')?.message||this.t('保存失败，请重试。','Could not save the root directory.');submit.disabled=false;}}catch(e){error.textContent=e.message;submit.disabled=false;}}));form.append(actions);form.addEventListener('submit',event=>{event.preventDefault();actions.lastElementChild.click()});requestAnimationFrame(()=>input.focus());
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
  const controller=new CollectionsController(options);controller.render();void controller.load();window.addEventListener('cweb:app-ready',()=>{controller.syncRuntimeContext();void controller.load({silent:true})});window.addEventListener('cweb:collection-stopped',event=>{const id=String(event.detail?.id||event.detail?.collectionId||'');if(!id||id===String(controller.scope().collection||'')){controller.syncRuntimeContext();void controller.load({silent:true})}});window.addEventListener('cweb:create-collection',()=>controller.openNameDialog({mode:'create'}));window.addEventListener('focus',()=>{if(controller.scope().collection&&controller.bridge?.getState?.()?.collectionStopped)void controller.load({silent:true})});window.addEventListener('storage',event=>{if(event.key==='cweb_lang')controller.render()});if(typeof MutationObserver==='function')new MutationObserver(()=>controller.render()).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});return controller;
}

if(typeof window!=='undefined'&&typeof document!=='undefined') {
  window.cwebCollections={readCollectionScope,buildCollectionScopeUrl,formatCollectionBytes,normalizeCollectionName,collectionStoragePrefix,clearCollectionBrowserKeys,CollectionsController};
  initCollectionsUI();
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCollectionScopeUrl,
  clearCollectionBrowserKeys,
  collectionStoragePrefix,
  formatCollectionBytes,
  normalizeCollectionName,
  readCollectionScope,
  CollectionsController,
  initCollectionsUI,
} from '../public/collections.js';

class FakeElement {
  constructor(tagName) {
    this.tagName=String(tagName||'div').toUpperCase();
    this.children=[];
    this.parentNode=null;
    this.className='';
    this.textContent='';
    this.dataset={};
    this.attributes={};
    this.listeners=new Map();
    this.disabled=false;
    this.hidden=false;
    this.open=this.tagName==='DETAILS'?false:undefined;
    this.tabIndex=0;
    this.style={};
  }
  append(...nodes) { for(const node of nodes.filter(Boolean)){ if(node.parentNode)node.parentNode.removeChild(node); node.parentNode=this; this.children.push(node); } }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { for(const child of this.children)child.parentNode=null; this.children=[]; this.append(...nodes); }
  removeChild(node) { const index=this.children.indexOf(node); if(index>=0){this.children.splice(index,1);node.parentNode=null;} return node; }
  remove() { this.parentNode?.removeChild(this); }
  setAttribute(name,value) { this.attributes[name]=String(value); if(name==='id')this.id=String(value); }
  getAttribute(name) { return this.attributes[name]??null; }
  addEventListener(type,handler) {
    const previous=this.listeners.get(type);
    this.listeners.set(type,previous?event=>{previous(event);handler(event)}:handler);
  }
  click() {
    if(this.disabled)return;
    this.listeners.get('click')?.({stopPropagation(){}});
    if(this.tagName==='SUMMARY'&&this.parentNode?.tagName==='DETAILS'){
      this.parentNode.open=!this.parentNode.open;
      this.parentNode.listeners.get('toggle')?.({target:this.parentNode});
    }
  }
  querySelectorAll(selector) {
    const selectors=String(selector||'').split(',').map(value=>value.trim()).filter(Boolean);
    return allNodes(this).slice(1).filter(node=>selectors.some(value=>{
      if(value==='button'||value==='input'||value==='select'||value==='textarea'||value==='summary')return node.tagName===value.toUpperCase();
      if(value==='a[href]')return node.tagName==='A'&&node.attributes.href!==undefined;
      if(value==='[tabindex]')return node.attributes.tabindex!==undefined;
      return false;
    }));
  }
  getClientRects() { return this.parentNode?[{}]:[]; }
  focus() { this.focused=true; if(globalThis.document)globalThis.document.activeElement=this; }
  get isConnected() { return Boolean(this.parentNode); }
  get lastElementChild() { return this.children.at(-1)||null; }
}

function installBrowser(search='') {
  const previous={window:globalThis.window,document:globalThis.document,requestAnimationFrame:globalThis.requestAnimationFrame,bridge:globalThis.__cwebAppBridge};
  const listeners=new Map(),root=new FakeElement('section'),body=new FakeElement('body');
  const location={href:`https://example.test/${search}`,search,assign(value){this.assigned=String(value)},reload(){this.reloaded=true}};
  const history={state:null,replaceState(state,_title,value){this.state=state;const next=new URL(String(value),location.href);location.href=next.href;location.search=next.search;}};
  const window={location,history,addEventListener(type,handler){listeners.set(type,handler)},listeners};
  const document={documentElement:{lang:'zh-CN'},body,activeElement:null,createElement(tag){return new FakeElement(tag)},getElementById(){return null}};
  globalThis.window=window;globalThis.document=document;globalThis.requestAnimationFrame=callback=>callback();
  return {root,body,window,restore(){if(previous.window===undefined)delete globalThis.window;else globalThis.window=previous.window;if(previous.document===undefined)delete globalThis.document;else globalThis.document=previous.document;if(previous.requestAnimationFrame===undefined)delete globalThis.requestAnimationFrame;else globalThis.requestAnimationFrame=previous.requestAnimationFrame;if(previous.bridge===undefined)delete globalThis.__cwebAppBridge;else globalThis.__cwebAppBridge=previous.bridge;}};
}

function response(body,ok=true,status=ok?200:401) { return {ok,status,json:async()=>body}; }
function settle() { return new Promise(resolve=>setImmediate(resolve)); }
function allNodes(node) { return [node,...node.children.flatMap(allNodes)]; }

test('root picker switches hosts, browses and creates on the selected host, then saves its explicit location', async () => {
  const browser=installBrowser(),calls=[];
  const fetchImpl=async(route,options={})=>{calls.push({route,options});if(route==='/api/collections')return response({root:'/local',location:'local',collections:[],locations:[{id:'local',root:'/local'},{id:'remote',root:'/srv/development'}]});if(options.method==='PATCH')return response({root:'/local/new',location:'local',collections:[]});if(options.method==='POST')return response({path:'/local/new',created:true});const url=new URL(route,'https://example.test');return response({path:url.searchParams.get('path'),parent:'/',writable:true,selectable:true,directories:[{name:'child',path:url.searchParams.get('path')+'/child'}]})};
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});controller.data={root:'/srv/development',location:'remote',collections:[],locations:[{id:'local',root:'/local'},{id:'remote',root:'/srv/development'}]};controller.openRootDialog();await settle();
    const nodes=()=>allNodes(controller.dialog.form),host=nodes().find(node=>node.tagName==='SELECT');assert.equal(host.value,'remote');assert.equal(host.children.length,2);
    host.value='local';host.listeners.get('change')();await settle();assert(calls.at(-1).route.includes('location=local&path=%2Flocal'));
    const folder=nodes().find(node=>node.getAttribute('aria-label')==='文件夹名称');folder.value='new';nodes().find(node=>node.textContent==='新建并进入').click();await settle();await settle();
    const created=calls.find(item=>item.options.method==='POST');assert.equal(created.route,'/api/collections/directories?location=local');assert.deepEqual(JSON.parse(created.options.body),{parent:'/local',name:'new'});
    const input=nodes().find(node=>node.getAttribute('aria-label')==='根目录');assert.equal(input.value,'/local/new');
    nodes().find(node=>node.textContent==='保存').click();await settle();await settle();
    assert.deepEqual(JSON.parse(calls.find(item=>item.options.method==='PATCH').options.body),{root:'/local/new',location:'local'});assert.equal(controller.dialog,null);
  } finally { browser.restore(); }
});

test('late directory responses from a previous host do not overwrite the selected host', async () => {
  const browser=installBrowser();let resolveRemote;
  const fetchImpl=async route=>route.includes('location=remote')?new Promise(resolve=>{resolveRemote=resolve}):response({path:'/local',parent:'/',writable:true,selectable:true,directories:[]});
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});controller.data={root:'/remote',location:'remote',collections:[],locations:[{id:'local',root:'/local'},{id:'remote',root:'/remote'}]};controller.openRootDialog();
    const host=allNodes(controller.dialog.form).find(node=>node.tagName==='SELECT');host.value='local';host.listeners.get('change')();await settle();
    resolveRemote(response({path:'/wrong-remote',parent:'/',writable:true,directories:[]}));await settle();
    assert.equal(allNodes(controller.dialog.form).find(node=>node.getAttribute('aria-label')==='根目录').value,'/local');
    controller.closeDialog();
  } finally { browser.restore(); }
});

test('partial offline inventory never clears or redirects an unknown current remote collection', async () => {
  const browser=installBrowser('?collection=remote-current');
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({root:'/local',collections:[],partial:true,capabilities:{supported:true}})});await controller.load();
    assert.equal(browser.window.location.assigned,undefined);assert.equal(controller.data.partial,true);
  } finally { browser.restore(); }
});

test('collection URL scope preserves unrelated query state', () => {
  const value=buildCollectionScopeUrl('https://example.test/?lang=zh#workspace','col-1','proj-2');
  assert.equal(value,'https://example.test/?lang=zh&collection=col-1&project=proj-2#workspace');
  assert.deepEqual(readCollectionScope('?lang=zh&collection=col-1&project=proj-2'),{collection:'col-1',project:'proj-2'});
});

test('clearing collection scope removes only managed query keys', () => {
  assert.equal(buildCollectionScopeUrl('https://example.test/?collection=old&project=p&x=1','', ''),'https://example.test/?x=1');
});

test('collection names and usage display are bounded and human readable', () => {
  assert.equal(normalizeCollectionName('  a   project  '),'a project');
  assert.equal(formatCollectionBytes(0),'0 B');
  assert.equal(formatCollectionBytes(1024*1024),'1.00 MB');
  assert.equal(formatCollectionBytes(-1),'—');
});

test('collection browser cleanup is scoped to the deleted collection', () => {
  const values=new Map([
    [`${collectionStoragePrefix('one')}cweb_last_thread`,'x'],
    [`${collectionStoragePrefix('two')}cweb_last_thread`,'y'],
    ['cweb_lang','zh'],
  ]);
  const storage={get length(){return values.size;},key(index){return [...values.keys()][index]??null;},removeItem(key){values.delete(key);}};
  assert.equal(clearCollectionBrowserKeys(storage,'one'),1);
  assert.deepEqual([...values.keys()],[`${collectionStoragePrefix('two')}cweb_last_thread`,'cweb_lang']);
});

test('collection inventory retries after auth and reloads on app-ready', async () => {
  const browser=installBrowser('?collection=col-1&project=proj-1');
  let calls=0;
  const fetchImpl=async()=>{calls+=1;return calls===1?response({error:'AUTH_REQUIRED'},false,401):response({root:'/srv/collections',collections:[{id:'col-1',name:'Demo',status:'active',projects:[]}],capabilities:{supported:true}})};
  try {
    const controller=initCollectionsUI({root:browser.root,fetchImpl,bridge:{setCollectionContext(){}}});
    await settle();
    assert.equal(calls,1);
    assert.equal(controller.error.status,401);
    browser.window.listeners.get('cweb:app-ready')();
    await settle();
    assert.equal(calls,2);
    assert.equal(controller.data.collections[0].id,'col-1');
    assert.equal(controller.error,null);
  } finally { browser.restore(); }
});

test('collection inventory keeps existing data visible and surfaces refresh errors', async () => {
  const browser=installBrowser();
  let calls=0;
  const fetchImpl=async()=>{
    calls+=1;
    return calls===1
      ? response({root:'/srv/collections',collections:[{id:'col-1',name:'Demo',status:'active',projects:[]}],capabilities:{supported:true}})
      : response({error:'STATE_UNAVAILABLE',message:'集合状态暂时不可用'},false,503);
  };
  try {
    const controller=initCollectionsUI({root:browser.root,fetchImpl,bridge:{setCollectionContext(){}}});
    await settle();
    assert.equal(controller.data.collections[0].id,'col-1');
    await controller.load({silent:true});
    assert.equal(controller.error.status,503);
    assert.ok(allNodes(browser.root).some(node=>node.textContent==='集合状态暂时不可用'));
    assert.ok(allNodes(browser.root).some(node=>node.tagName==='BUTTON'&&node.textContent==='重试'));
    assert.ok(allNodes(browser.root).some(node=>node.dataset.collectionId==='col-1'));
  } finally { browser.restore(); }
});

test('usage always measures again instead of returning a stale cache entry', async () => {
  const browser=installBrowser();
  let calls=0;
  const fetchImpl=async()=>{calls+=1;return response({bytes:calls*10,files:calls})};
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});
    controller.render=()=>{};
    const collection={id:'col-1',name:'Demo'};
    assert.deepEqual(await controller.usage(collection),{bytes:10,files:1});
    assert.deepEqual(await controller.usage(collection),{bytes:20,files:2});
    assert.equal(calls,2);
    assert.deepEqual(controller.usageCache.get('col-1'),{bytes:20,files:2});
  } finally { browser.restore(); }
});

test('deleting collections remain retryable when the backend is no longer busy', () => {
  const browser=installBrowser();
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'deleting',busy:false,projects:[]}]};
    controller.render();
    let deleteButton=allNodes(browser.root).find(node=>node.tagName==='BUTTON'&&node.textContent==='继续删除');
    assert.ok(deleteButton);
    assert.equal(deleteButton.disabled,false);
    controller.data.collections[0].busy=true;
    controller.render();
    deleteButton=allNodes(browser.root).find(node=>node.tagName==='BUTTON'&&node.textContent==='继续删除');
    assert.equal(deleteButton.disabled,true);
  } finally { browser.restore(); }
});

test('collection actions use an accessible disclosure and close after an action', () => {
  const browser=installBrowser();
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    controller.openMemoryDialog=()=>{};
    controller.data={root:'/srv/collections',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[]}]};
    controller.render();
    const card=allNodes(browser.root).find(node=>node.dataset.collectionId==='col-1'),disclosure=allNodes(card).find(node=>node.tagName==='DETAILS'&&node.className==='collection-card-actions'),summary=disclosure?.children[0],menu=disclosure?.children[1];
    assert.ok(disclosure&&summary&&menu);
    assert.equal(summary.tagName,'SUMMARY');
    assert.equal(summary.getAttribute('aria-label'),'集合操作');
    assert.equal(summary.getAttribute('aria-controls'),menu.getAttribute('id'));
    assert.equal(summary.getAttribute('aria-expanded'),'false');
    assert.equal(disclosure.open,false);
    assert.ok(menu.children.some(node=>node.textContent==='用量'));
    assert.ok(menu.children.some(node=>node.textContent==='删除'));
    summary.click();
    assert.equal(disclosure.open,true);
    assert.equal(summary.getAttribute('aria-expanded'),'true');
    const memory=menu.children.find(node=>node.className.includes('collection-memory-settings'));
    assert.ok(memory);
    memory.click();
    assert.equal(disclosure.open,false);
    assert.equal(summary.getAttribute('aria-expanded'),'false');
  } finally { browser.restore(); }
});

test('collection dialogs include actions and close by removing their overlay', () => {
  const browser=installBrowser();
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    controller.openNameDialog({mode:'create'});
    const nameOverlay=controller.dialog.overlay,nameForm=controller.dialog.form,nameActions=nameForm.children.find(node=>node.className==='modal-actions');
    assert.ok(nameActions);
    assert.deepEqual(nameActions.children.map(node=>node.textContent),['取消','创建']);
    assert.doesNotThrow(()=>controller.closeDialog());
    assert.equal(nameOverlay.parentNode,null);
    controller.openRootDialog();
    const rootActions=controller.dialog.form.children.find(node=>node.className==='modal-actions');
    assert.ok(rootActions);
    assert.deepEqual(rootActions.children.map(node=>node.textContent),['取消','保存']);
    assert.doesNotThrow(()=>controller.closeDialog());
  } finally { browser.restore(); }
});

test('collection dialogs expose labels, trap Tab, and restore focus on Escape', () => {
  const browser=installBrowser();
  try {
    const opener=new FakeElement('button');browser.body.append(opener);opener.focus();
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    controller.openNameDialog({mode:'create'});
    const overlay=controller.dialog.overlay,controls=overlay.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]');
    assert.equal(overlay.getAttribute('role'),'dialog');
    const titleId=overlay.getAttribute('aria-labelledby'),descriptionId=overlay.getAttribute('aria-describedby');
    assert.ok(titleId&&descriptionId);
    assert.equal(allNodes(overlay).find(node=>node.id===titleId)?.tagName,'H2');
    assert.equal(allNodes(overlay).find(node=>node.id===descriptionId)?.tagName,'P');
    const first=controls[0],last=controls.at(-1);assert.ok(first&&last);
    last.focus();let prevented=false;
    overlay.listeners.get('keydown')({key:'Tab',shiftKey:false,preventDefault(){prevented=true},stopPropagation(){}});
    assert.equal(prevented,true);assert.equal(globalThis.document.activeElement,first);
    overlay.listeners.get('keydown')({key:'Escape',preventDefault(){},stopPropagation(){}});
    assert.equal(controller.dialog,null);assert.equal(globalThis.document.activeElement,opener);
  } finally { browser.restore(); }
});

test('collection memory editor loads on demand, clears only the draft, and saves its revision', async () => {
  const browser=installBrowser('?collection=col-1'),calls=[];
  let resolvePatch;
  const fetchImpl=async(path,options={})=>{
    calls.push({path,options});
    if(options.method==='PATCH')return new Promise(resolve=>{resolvePatch=()=>resolve(response({instructions:JSON.parse(options.body).instructions,revision:8,maxChars:8000}))});
    return response({instructions:'Project background',revision:7,updatedAt:'now',maxChars:8000});
  };
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl}),collection={id:'col-1',name:'Demo',status:'active'};
    controller.openMemoryDialog({collection});
    assert.equal(calls.length,1);
    assert.equal(calls[0].path,'/api/collections/col-1/memory');
    await settle();
    const textarea=allNodes(browser.window.document?.body||globalThis.document.body).find(node=>node.tagName==='TEXTAREA');
    assert.equal(textarea.value,'Project background');
    assert.equal(textarea.maxLength,8000);
    assert.match(allNodes(globalThis.document.body).find(node=>node.className==='collection-memory-counter').textContent,/18 \/ 8000/);
    const clear=allNodes(globalThis.document.body).find(node=>node.tagName==='BUTTON'&&node.textContent==='清空草稿');
    clear.click();
    assert.equal(textarea.value,'');
    assert.equal(calls.length,1);
    textarea.value='new collection rules';
    textarea.listeners.get('input')?.();
    const save=allNodes(globalThis.document.body).find(node=>node.tagName==='BUTTON'&&node.textContent==='保存');
    save.click();
    await settle();
    assert.equal(textarea.readOnly,true);
    resolvePatch();
    await settle();
    assert.equal(calls.length,2);
    assert.deepEqual(JSON.parse(calls[1].options.body),{instructions:'new collection rules',revision:7});
    assert.match(allNodes(globalThis.document.body).find(node=>node.tagName==='P'&&node.className.startsWith('collection-memory-status')).textContent,/已保存/);
  } finally { browser.restore(); }
});

test('memory revision conflict preserves the draft and only the documented conflict code disables save', async () => {
  const browser=installBrowser('?collection=col-1');
  let patchCount=0;
  const fetchImpl=async(path,options={})=>{
    if(options.method==='PATCH'){
      patchCount+=1;
      return response(patchCount===1?{error:'MEMORY_REVISION_CONFLICT',message:'Memory changed'}:{error:'MEMORY_BUSY',message:'Memory is busy'},false,409);
    }
    return response({instructions:'Collection background',revision:3,maxChars:8000});
  };
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl}),collection={id:'col-1',name:'Demo',status:'active'};
    controller.openMemoryDialog({collection});
    await settle();
    const textarea=allNodes(globalThis.document.body).find(node=>node.tagName==='TEXTAREA');textarea.value='keep this draft';
    const save=allNodes(globalThis.document.body).find(node=>node.tagName==='BUTTON'&&node.textContent==='保存');
    save.click();
    await settle();
    assert.equal(textarea.value,'keep this draft');
    assert.equal(save.disabled,true);
    assert.match(allNodes(globalThis.document.body).find(node=>node.tagName==='P'&&node.className.startsWith('collection-memory-status')).textContent,/当前编辑内容已保留/);
    controller.closeDialog();
    controller.openMemoryDialog({collection});
    await settle();
    const secondTextarea=allNodes(globalThis.document.body).find(node=>node.tagName==='TEXTAREA');secondTextarea.value='retry draft';
    const secondSave=allNodes(globalThis.document.body).find(node=>node.tagName==='BUTTON'&&node.textContent==='保存');
    secondSave.click();
    await settle();
    assert.equal(secondTextarea.value,'retry draft');
    assert.match(allNodes(globalThis.document.body).find(node=>node.tagName==='P'&&node.className.startsWith('collection-memory-status')).textContent,/Memory is busy/);
    assert.equal(secondSave.disabled,false);
  } finally { browser.restore(); }
});

test('legacy collection memory is visible only as read-only reference material', async () => {
  const browser=installBrowser('?collection=col-1');
  const fetchImpl=async()=>response({instructions:'Current collection rules',revision:3,maxChars:8000,legacyMemories:[{id:'old-1',name:'旧项目资料',instructions:'Old project only'}]});
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl}),collection={id:'col-1',name:'Demo',status:'active'};
    controller.openMemoryDialog({collection});
    await settle();
    const textarea=allNodes(globalThis.document.body).find(node=>node.tagName==='TEXTAREA');
    assert.equal(textarea.value,'Current collection rules');
    const details=allNodes(globalThis.document.body).find(node=>node.className==='collection-legacy-memories');
    assert.ok(details);
    assert.equal(details.open,false);
    assert.ok(allNodes(details).some(node=>node.textContent==='Old project only'));
  } finally { browser.restore(); }
});

test('collections without legacy memory do not render a historical material block', async () => {
  const browser=installBrowser('?collection=col-1');
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({instructions:'Current',revision:1,maxChars:8000})});
    controller.openMemoryDialog({collection:{id:'col-1',name:'Demo',status:'active'}});
    await settle();
    assert.equal(allNodes(globalThis.document.body).some(node=>node.className==='collection-legacy-memories'),false);
  } finally { browser.restore(); }
});

test('archived memory can be viewed but cannot be edited or saved', async () => {
  const browser=installBrowser('?collection=col-1');
  const fetchImpl=async()=>response({instructions:'Archive notes',revision:1,maxChars:8000});
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});
    controller.openMemoryDialog({collection:{id:'col-1',name:'Demo',status:'archived'}});
    await settle();
    const textarea=allNodes(globalThis.document.body).find(node=>node.tagName==='TEXTAREA'),save=allNodes(globalThis.document.body).find(node=>node.tagName==='BUTTON'&&node.textContent==='保存');
    assert.equal(textarea.readOnly,true);
    assert.equal(save.disabled,true);
    assert.equal(textarea.value,'Archive notes');
  } finally { browser.restore(); }
});

test('every collection opens at collection-only scope and hides workspace branches', () => {
  const browser=installBrowser();
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    const project={id:'proj-1',name:'Web',path:'/srv/demo/web'};
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[project]}]};
    controller.render();
    const card=allNodes(browser.root).find(node=>node.dataset.collectionId==='col-1'),copy=allNodes(card).find(node=>node.className==='collection-card-copy');
    assert.ok(copy);
    copy.click();
    assert.equal(browser.window.location.assigned,'https://example.test/?collection=col-1');
    assert.equal(allNodes(card).some(node=>String(node.className).includes('collection-project')),false);
    const summary=allNodes(card).find(node=>node.tagName==='SUMMARY');summary.click();
    const menu=allNodes(card).find(node=>node.className==='collection-action-menu'),primary=menu.children.find(node=>String(node.className).includes('collection-memory-settings'));
    assert.equal(primary.textContent,'指令与记忆');
    assert.equal(allNodes(card).some(node=>String(node.className).includes('collection-actions-advanced')),false);
    assert.equal(allNodes(card).some(node=>/工作目录|workspace/i.test(node.textContent)),false);
  } finally { browser.restore(); }
});

test('legacy project query is normalized without reloading or exposing project selection', () => {
  const browser=installBrowser('?collection=col-1&project=proj-2');
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    controller.expanded.add('col-1');
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Legacy',status:'active',projects:[{id:'proj-1',name:'One',path:'/srv/one'},{id:'proj-2',name:'Two',path:'/srv/two'}]}]};
    controller.render();
    assert.equal(browser.window.location.search,'?collection=col-1');
    assert.equal(browser.window.location.assigned,undefined);
    const card=allNodes(browser.root).find(node=>node.dataset.collectionId==='col-1');
    assert.equal(allNodes(card).some(node=>String(node.className).includes('collection-project')),false);
    assert.equal(allNodes(card).find(node=>node.className==='collection-card-copy').getAttribute('aria-current'),'page');
  } finally { browser.restore(); }
});

test('old empty collection creates its internal default workspace once without exposing a project scope', async () => {
  const browser=installBrowser('?collection=col-1'),calls=[];
  const project={id:'proj-1',name:'Web',path:'/srv/demo/web'};
  const fetchImpl=async(path,options={})=>{
    calls.push({path,options});
    if(options.method==='POST')return response({project},true,201);
    return response({root:'/srv',collections:[{id:'col-1',name:'Demo',status:'active',projects:[project]}],capabilities:{supported:true}});
  };
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[]}]};
    controller.render();
    const copy=allNodes(browser.root).find(node=>node.className==='collection-card-copy');copy.click();copy.click();
    await settle();
    assert.equal(calls[0].path,'/api/collections/col-1/projects');
    assert.equal(calls.filter(call=>call.options.method==='POST').length,1);
    assert.deepEqual(JSON.parse(calls[0].options.body),{name:'Demo',ifEmpty:true});
    assert.equal(browser.window.location.assigned,undefined);
    assert.equal(browser.window.location.search,'?collection=col-1');
  } finally { browser.restore(); }
});

test('collection UI adopts a bridge that becomes available after initial construction', () => {
  const browser=installBrowser('?collection=col-1&project=proj-1'),mounts=[];
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:async()=>response({})});
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[{id:'proj-1',name:'Web',path:'/srv/demo/web'}]}]};
    controller.expanded.add('col-1');controller.render();
    assert.equal(mounts.length,0);
    globalThis.__cwebAppBridge={mountThreadSection(host,options){mounts.push({host,hidden:options?.hidden===true})}};
    controller.render();
    assert.equal(mounts.at(-2).host,null);
    assert.equal(mounts.at(-1).hidden,false);
  } finally { browser.restore(); }
});

test('current collection mounts its official thread section only when expanded', () => {
  const browser=installBrowser('?collection=col-1&project=proj-1'),mounts=[];
  try {
    const bridge={mountThreadSection(host,options){mounts.push({host,hidden:options?.hidden===true})}};
    const controller=new CollectionsController({root:browser.root,bridge,fetchImpl:async()=>response({})});
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[{id:'proj-1',name:'Web',path:'/srv/demo/web'}]}]};
    controller.expanded.add('col-1');controller.render();
    assert.equal(mounts.at(-2).host,null);
    assert.equal(mounts.at(-1).hidden,false);
    assert.equal(allNodes(browser.root).find(node=>node.className==='collection-card-primary-actions').hidden,false);
    controller.expanded.delete('col-1');controller.render();
    assert.equal(mounts.at(-2).host,null);
    assert.equal(mounts.at(-1).hidden,true);
    assert.equal(allNodes(browser.root).find(node=>node.className==='collection-card-primary-actions').hidden,true);
  } finally { browser.restore(); }
});

test('the selected collection exposes a real new conversation entry', () => {
  const browser=installBrowser('?collection=col-1');
  let starts=0;
  try {
    const bridge={mountThreadSection(){},newThread(){starts+=1;}};
    const controller=new CollectionsController({root:browser.root,bridge,fetchImpl:async()=>response({})});
    controller.expanded.add('col-1');
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[{id:'proj-1',name:'Web',path:'/srv/demo/web'}]}]};
    controller.render();
    const button=allNodes(browser.root).find(node=>node.className==='collection-new-thread');
    assert.ok(button);
    assert.equal(button.hidden,false);
    button.click();
    assert.equal(starts,1);
    assert.equal(browser.window.location.assigned,undefined);
  } finally { browser.restore(); }
});

test('collection memory settings is the only memory action and does not select a project', async () => {
  const browser=installBrowser('?collection=col-1');
  const fetchImpl=async()=>response({instructions:'',revision:1,maxChars:8000});
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});
    controller.expanded.add('col-1');
    controller.data={root:'',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[{id:'proj-1',name:'Web',path:'/srv/demo/web'}]}]};
    controller.render();
    const summary=allNodes(browser.root).find(node=>node.tagName==='SUMMARY');summary.click();
    const settings=allNodes(browser.root).find(node=>String(node.className).includes('collection-memory-settings'));
    assert.ok(settings);
    settings.click();
    assert.equal(browser.window.location.assigned,undefined);
    await settle();
    assert.equal(allNodes(globalThis.document.body).find(node=>node.tagName==='TEXTAREA').value,'');
    assert.equal(allNodes(browser.root).some(node=>String(node.className).includes('collection-project-memory-settings')),false);
  } finally { browser.restore(); }
});

function flush() { return (async()=>{for(let index=0;index<8;index+=1)await settle()})(); }
function mcpRoutes(calls,{mcpServers=[{name:'alpha',kind:'config',transport:{type:'stdio'}},{name:'beta',kind:'config',transport:{type:'streamable_http'}}],patchRuntime='pending'}={}) {
  return async(route,options={})=>{
    calls.push({route,options});
    if(route.startsWith('/api/collections/mcp-servers'))return response({servers:mcpServers});
    if(options.method==='PATCH'&&route.endsWith('/mcp-servers'))return response({collection:{id:'col-1'},runtime:patchRuntime});
    if(options.method==='POST'&&route==='/api/collections')return response({collection:{id:'col-2',name:'新集合',status:'active',projects:[{id:'p-1',name:'新集合',path:'/srv/x/p-1'}]}},true,201);
    if(route==='/api/collections')return response({root:'/srv',location:'local',collections:[],locations:[{id:'local',root:'/srv'}],capabilities:{supported:true}});
    return response({});
  };
}
function modalAction(form,index=-1) { return allNodes(form).find(node=>node.className==='modal-actions').children.at(index); }

test('create dialog offers an unchecked MCP checklist and submits only the checked servers', async () => {
  const browser=installBrowser(),calls=[];
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:mcpRoutes(calls)});
    controller.data={root:'/srv',location:'local',collections:[],locations:[{id:'local',root:'/srv'}],capabilities:{supported:true}};
    controller.openNameDialog({mode:'create'});
    await flush();
    const form=controller.dialog.form,boxes=allNodes(form).filter(node=>node.tagName==='INPUT'&&node.type==='checkbox');
    assert.deepEqual(boxes.map(node=>[node.value,node.checked]),[['alpha',false],['beta',false]]);
    assert.ok(allNodes(form).some(node=>node.textContent==='集合只能使用勾选的 MCP 服务器。'));
    boxes[1].checked=true;
    allNodes(form).find(node=>node.tagName==='INPUT'&&node.type!=='checkbox').value='新集合';
    modalAction(form).click();
    await flush();
    const created=calls.find(call=>call.options.method==='POST'&&call.route==='/api/collections');
    assert.deepEqual(JSON.parse(created.options.body),{name:'新集合',location:'local',mcpServers:['beta']});
  } finally { browser.restore(); }
});

test('create dialog shows a muted line when this host has no MCP servers and still creates with an empty choice', async () => {
  const browser=installBrowser(),calls=[];
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:mcpRoutes(calls,{mcpServers:[]})});
    controller.data={root:'/srv',location:'local',collections:[],locations:[{id:'local',root:'/srv'}],capabilities:{supported:true}};
    controller.openNameDialog({mode:'create'});
    await flush();
    assert.ok(allNodes(controller.dialog.form).some(node=>node.textContent==='这台主机没有绑定 MCP 服务器。'));
    allNodes(controller.dialog.form).find(node=>node.tagName==='INPUT'&&node.type!=='checkbox').value='空集合';
    modalAction(controller.dialog.form).click();
    await flush();
    assert.deepEqual(JSON.parse(calls.find(call=>call.options.method==='POST'&&call.route==='/api/collections').options.body).mcpServers,[]);
  } finally { browser.restore(); }
});

test('MCP listing failure is an inline error and the create dialog still submits an empty choice', async () => {
  const browser=installBrowser(),calls=[];
  const fetchImpl=async(route,options={})=>{calls.push({route,options});if(route.startsWith('/api/collections/mcp-servers'))return response({error:'MCP_SERVERS_UNAVAILABLE',message:'无法读取这台主机的 MCP 服务器列表。'},false,503);return mcpRoutes([])(route,options)};
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl});
    controller.data={root:'/srv',location:'local',collections:[],locations:[{id:'local',root:'/srv'}],capabilities:{supported:true}};
    controller.openNameDialog({mode:'create'});
    await flush();
    assert.ok(allNodes(controller.dialog.form).some(node=>node.className==='collection-mcp-status'&&node.textContent==='无法读取这台主机的 MCP 服务器列表。'));
    allNodes(controller.dialog.form).find(node=>node.tagName==='INPUT'&&node.type!=='checkbox').value='无列表';
    modalAction(controller.dialog.form).click();
    await flush();
    assert.deepEqual(JSON.parse(calls.find(call=>call.options.method==='POST'&&call.route==='/api/collections').options.body).mcpServers,[]);
  } finally { browser.restore(); }
});

test('edit dialog keeps unavailable stored servers visible and checked, then reports a pending change', async () => {
  const browser=installBrowser(),calls=[];
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:mcpRoutes(calls)});
    controller.data={root:'/srv',location:'local',collections:[],capabilities:{supported:true}};
    controller.openMcpDialog({collection:{id:'col-1',name:'Demo',location:'local',status:'active',mcpServers:['alpha','gone']}});
    await flush();
    const form=controller.dialog.form,boxes=allNodes(form).filter(node=>node.tagName==='INPUT'&&node.type==='checkbox');
    assert.deepEqual(boxes.map(node=>[node.value,node.checked]),[['alpha',true],['beta',false],['gone',true]]);
    assert.ok(allNodes(form).some(node=>node.className==='collection-mcp-badge unavailable'&&node.textContent==='不可用'));
    assert.equal(allNodes(form).find(node=>node.textContent.startsWith('此集合创建于')).hidden,true);
    boxes[0].checked=false;
    modalAction(form).click();
    await flush();
    const patch=calls.find(call=>call.options.method==='PATCH');
    assert.equal(patch.route,'/api/collections/col-1/mcp-servers');
    assert.deepEqual(JSON.parse(patch.options.body),{mcpServers:['gone']});
    assert.equal(controller.dialog?.form,form);
    assert.ok(allNodes(form).some(node=>node.textContent==='已保存。正在进行的对话结束后生效。'));
  } finally { browser.restore(); }
});

test('legacy collections open with every available server checked and say so', async () => {
  const browser=installBrowser(),calls=[];
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:mcpRoutes(calls)});
    controller.data={root:'/srv',location:'local',collections:[],capabilities:{supported:true}};
    controller.openMcpDialog({collection:{id:'col-1',name:'Demo',location:'local',status:'active'}});
    await flush();
    const form=controller.dialog.form,boxes=allNodes(form).filter(node=>node.tagName==='INPUT'&&node.type==='checkbox');
    assert.deepEqual(boxes.map(node=>node.checked),[true,true]);
    assert.ok(allNodes(form).some(node=>node.className==='collection-location-note'&&!node.hidden&&node.textContent.includes('全部 MCP 服务器')));
  } finally { browser.restore(); }
});

test('collection actions expose MCP servers and the checklist keeps 44px touch targets in CSS', async () => {
  const browser=installBrowser('?collection=col-1');
  try {
    const controller=new CollectionsController({root:browser.root,fetchImpl:mcpRoutes([])});
    controller.expanded.add('col-1');
    controller.data={root:'/srv',capabilities:{supported:true},collections:[{id:'col-1',name:'Demo',status:'active',projects:[{id:'proj-1',name:'Web',path:'/srv/demo/web'}]}]};
    controller.render();
    allNodes(browser.root).find(node=>node.tagName==='SUMMARY').click();
    const item=allNodes(browser.root).find(node=>node.textContent==='MCP 服务器…');
    assert.ok(item);
    assert.equal(item.disabled,false);
  } finally { browser.restore(); }
  const css=readFileSync(new URL('../public/collections.css',import.meta.url),'utf8');
  assert.match(css,/\.collection-mcp-option\{[^}]*min-height:44px/);
  assert.match(css,/\.collection-mcp-option input\{[^}]*width:22px/);
});

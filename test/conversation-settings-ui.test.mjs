import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../public/product.js',import.meta.url),'utf8');
function harness(api){
  const nodes=new Map();
  const byId=id=>{if(!nodes.has(id))nodes.set(id,{value:'',textContent:'',disabled:false,hidden:false,classList:{toggle(){}},focus(){}});return nodes.get(id)};
  const c=vm.createContext({byId,window:{__cwebAppBridge:{api,getScope:()=>({})}},document:{documentElement:{lang:'zh-CN'}}});
  vm.runInContext(source.slice(source.indexOf('let conversationRootRequest='),source.indexOf("byId('conversationRootForm').addEventListener")),c);
  return{c,byId};
}
test('root editor reads server settings and saves normalized paths without browser storage',async()=>{
  const calls=[],h=harness(async(route,options)=>{calls.push({route,options});return{root:options.method?'/new-root':'/existing-root'}});
  await h.c.loadConversationRoot();assert.equal(h.byId('conversationRootInput').value,'/existing-root');
  h.byId('conversationRootInput').value=' /new-root ';await h.c.saveConversationRoot({preventDefault(){}});
  assert.equal(calls[1].route,'/api/conversation-settings');assert.deepEqual(JSON.parse(calls[1].options.body),{root:'/new-root'});
  assert.equal(h.byId('conversationRootInput').value,'/new-root');assert.match(h.byId('conversationRootStatus').textContent,/已保存/);
});
test('failed settings save preserves the draft and allows retry; failed load cannot save',async()=>{
  let fail=false;const h=harness(async()=>{if(fail)throw new Error('disk unavailable');return{root:'/valid'}});
  await h.c.loadConversationRoot();h.byId('conversationRootInput').value='/draft';fail=true;
  await h.c.saveConversationRoot({preventDefault(){}});assert.equal(h.byId('conversationRootInput').value,'/draft');assert.equal(h.byId('saveConversationRoot').disabled,false);
  assert.match(h.byId('conversationRootStatus').textContent,/disk unavailable/);
  await h.c.loadConversationRoot();assert.equal(h.byId('saveConversationRoot').disabled,true);assert.equal(h.byId('retryConversationRoot').hidden,false);
});
test('a late settings response cannot overwrite a newly opened editor',async()=>{
  let finish;let call=0;const h=harness(()=>++call===1?new Promise(r=>{finish=r}):Promise.resolve({root:'/latest'}));
  const old=h.c.loadConversationRoot();await h.c.loadConversationRoot();finish({root:'/stale'});await old;
  assert.equal(h.byId('conversationRootInput').value,'/latest');assert.equal(h.byId('saveConversationRoot').disabled,false);
});

import assert from 'node:assert/strict';
import path from 'node:path';

export async function auditMobileLayout({ newContext, threads, thread, base, emit, out, setPage }) {
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  for(const viewport of [{width:320,height:568},{width:360,height:800},{width:390,height:844},{width:430,height:932},{width:760,height:1024},{width:844,height:390}]) {
    const model='custom/colab/colab-flash';
    const t=thread('mobile-'+viewport.width,'很长的项目集合会话名称 · Mobile layout verification');t.model=model;t.fixturePaged=true;
    t.turns=[{id:'mobile-turn',status:'inProgress',items:[{id:'mobile-answer',type:'agentMessage',text:'Test conversation with a long link https://example.test/'+('path/'.repeat(50))}]}];t.status={type:'active'};threads.set(t.id,t);
    const fixture=await newContext(viewport,{lastThread:t.id,mobileEmulation:true,extraModels:[{id:model,model,displayName:'Harness · Qwen3 4B Flash · Example runtime · 完整模型名称',supportedReasoningEfforts:['low','medium','high','xhigh','max','ultra'].map(reasoningEffort=>({reasoningEffort})),defaultReasoningEffort:'ultra'},...['agy/layout-test'].map(id=>({id,model:id,displayName:id,supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}))]});
    const page=fixture.page;setPage(page);
    await page.route('**/api/colab-usage',r=>r.fulfill({contentType:'application/json',body:JSON.stringify({state:'running',mode:'flash',gpuName:'G4',ready:true,ctxSize:262144,remaining:850,total:1000})}));
    await page.goto(base,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(id=>window.__cwebAppBridge?.getState().currentThread?.id===id&&!window.__cwebAppBridge.getState().runtimeSettingsLoading,t.id);
    await emit('turn/started',{threadId:t.id,turn:{id:'mobile-turn',model,status:'inProgress',items:[]}});
    await emit('thread/tokenUsage/updated',{threadId:t.id,turnId:'mobile-turn',tokenUsage:{model,engine:'custom',modelContextWindow:262144,last:{inputTokens:100000,cachedInputTokens:80000,outputTokens:20},total:{totalTokens:100020}}});
    if(viewport.width===360)await page.locator('#langToggle').evaluate(n=>n.click());
    async function bounded(selector){
      const value=await page.locator(selector).evaluate(node=>{
        const r=node.getBoundingClientRect();let clipped=false;
        for(let p=node.parentElement;p;p=p.parentElement){const s=getComputedStyle(p),b=p.getBoundingClientRect();if(/hidden|clip|auto|scroll/.test(s.overflowX)&& (r.left<b.left-1||r.right>b.right+1))clipped=true;}
        const v=visualViewport;
        return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom,clipped,vx:v?.offsetLeft||0,vy:v?.offsetTop||0,vw:v?.width||innerWidth,vh:v?.height||innerHeight};
      });
      assert.ok(value.w>0&&value.h>0&&value.x>=value.vx-1&&value.y>=value.vy-1&&value.right<=value.vx+value.vw+1&&value.bottom<=value.vy+value.vh+1&&!value.clipped,`${selector} ${JSON.stringify(value)}`);
      return value;
    }
    async function controls(){
      assert.equal(await page.locator('#requestMetrics,#cacheHitMetric,#outputSpeedMetric').count(),0);
      for(const selector of ['#openProtocolTop','#fullHistoryButton','#interrupt','#attachButton','#modelSelect','#effortSelect','#send'])await bounded(selector);
      const icon=await bounded('#openProtocolTop svg');assert.ok(icon.w>=18);
      assert.equal(await page.locator('#openProtocolTop circle').count(),3);
      const effort=await page.locator('#effortSelect').evaluate(n=>{const s=getComputedStyle(n),c=document.createElement('canvas').getContext('2d');c.font=`${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;return {text:n.selectedOptions[0]?.textContent,width:n.clientWidth,needed:c.measureText(n.selectedOptions[0]?.textContent||'').width+parseFloat(s.paddingLeft)+parseFloat(s.paddingRight)+(s.appearance==='none'?0:18)}});
      assert.ok(effort.width>=effort.needed-1,`reasoning label is not clipped: ${JSON.stringify(effort)}`);
    }
    await controls();
    const selected=page.locator('#selectedModelLabel');
    await bounded('#selectedModelLabel');
    assert.equal(await selected.textContent(),await page.locator('#modelSelect').evaluate(n=>n.selectedOptions[0].textContent));
    assert.equal(await selected.evaluate(n=>n.scrollWidth<=n.clientWidth+1&&n.scrollHeight<=n.clientHeight+1),true,'full selected model is visible without ellipsis or clipping');
    assert.match(await page.locator('#prompt').getAttribute('placeholder'),/Qwen3 4B Flash · Example runtime · 完整模型名称/);
    await page.locator('#selectedModelIcon').evaluate(n=>n.decode());
    assert.match(await page.locator('#selectedModelIcon').getAttribute('src'),/deepseek\.svg/);
    if(viewport.width<=760){
      await bounded('#contextUsage');
      await page.locator('#contextUsage > summary').click();await wait(120);await bounded('#contextUsage .context-usage-panel');await page.locator('#contextUsage > summary').click();
    }
    await page.locator('#openProtocolTop').click();await bounded('#protocolPanel');await bounded('#closeProtocol');await page.locator('#closeProtocol').click();
    for(const effort of ['ultra','xhigh','max','medium']){await page.locator('#effortSelect').selectOption(effort);await controls();}
    await page.locator('#modelSelect').press('Enter');await page.locator('#modelPickerPopover').waitFor({state:'visible'});await wait(350);await bounded('#modelPickerPopover');
    assert.equal(await page.locator('.model-picker-search,[data-tab="all"]').count(),0);
    assert.equal(await page.locator('.model-picker-tab.active').getAttribute('data-tab'),'custom');
    const total=await page.locator('#modelSelect').evaluate(n=>[...n.options].filter(o=>o.value).length);
    assert.match(await page.locator('.model-picker-total').textContent(),new RegExp(`\\b${total}\\b`));
    await bounded('.model-picker-total');
    const title=page.locator('.model-picker-item-title').filter({hasText:'完整模型名称'});
    assert.equal(await title.evaluate(n=>n.scrollWidth<=n.clientWidth+1),true);
    for(const [platform,file]of Object.entries({codex:'codex.svg',agy:'antigravity.svg',custom:'deepseek.svg'})){
      const icon=page.locator(`.model-picker-tab[data-tab="${platform}"] .model-platform-icon`);
      await bounded(`.model-picker-tab[data-tab="${platform}"]`);
      assert.ok((await icon.getAttribute('src')).endsWith(file));
      await icon.evaluate(n=>n.decode());assert.ok(await icon.evaluate(n=>n.naturalWidth>0));
    }
    for(const platform of ['codex','agy','custom']){
      await page.locator(`.model-picker-tab[data-tab="${platform}"]`).click();
      assert.equal(await page.locator('.model-picker-tab[aria-pressed="true"]').getAttribute('data-tab'),platform);
      const advertised=Number(await page.locator(`.model-picker-tab[data-tab="${platform}"] small`).textContent());
      assert.equal(await page.locator('.model-picker-item').count(),advertised);
      assert.equal(await page.locator(`.model-picker-item:not(.is-${platform})`).count(),0);
      assert.equal(await page.locator('#modelSelect').inputValue(),model,'browsing a platform does not select a model');
      await bounded('.model-picker-total');
    }
    // An abandoned platform browse must not hide the current model on reopening.
    await page.locator('.model-picker-tab[data-tab="codex"]').click();
    await page.keyboard.press('Escape');await page.locator('#modelSelect').press('Enter');
    assert.equal(await page.locator('.model-picker-tab.active').getAttribute('data-tab'),'custom');
    const selectedIcon=page.locator('#selectedModelIcon');
    assert.equal(await selectedIcon.isVisible(),true);
    assert.equal(await selectedIcon.getAttribute('src'),await page.locator('.model-picker-tab.active .model-platform-icon').getAttribute('src'));
    assert.equal(await page.locator('#modelSelect').evaluate(n=>getComputedStyle(n).backgroundImage),'none','no duplicate icon underneath the selected portrait');
    await page.screenshot({path:path.join(out,`mobile-platform-menu-${viewport.width}.png`)});
    await page.keyboard.press('Escape');
    // Larger system text must not clip controls; native selectors use content width.
    if(viewport.width<=430){
      const style=await page.addStyleTag({content:'#effortSelect,#attachButton,#modelSelect,.model-select-display{font-size:16px!important}'});await controls();await style.evaluate(n=>n.remove());
      await page.locator('#planModeToggle').evaluate(n=>n.classList.remove('hidden'));
      await page.locator('#prompt').fill('一段较长的手机输入\n'.repeat(8));
      await page.setViewportSize({width:viewport.width,height:320});await wait(200);await controls();
      await page.locator('#modelSelect').press('Enter');await wait(350);await bounded('#modelPickerPopover');await page.keyboard.press('Escape');
      await page.locator('#openAppSettings').evaluate(n=>n.click());await bounded('#appSettingsModal .modal-card');
      assert.equal(await page.locator('#appSettingsModal .modal-card').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true);
      await page.locator('#closeAppSettings').click();
      await page.locator('#contextUsage > summary').click();await wait(100);await bounded('#contextUsage .context-usage-panel');await page.locator('#contextUsage > summary').click();
      await page.screenshot({path:path.join(out,`mobile-keyboard-${viewport.width}.png`)});
      await page.locator('#planModeToggle').evaluate(n=>n.classList.add('hidden'));await page.locator('#prompt').fill('');
      await page.setViewportSize(viewport);await wait(150);
    }
    if(viewport.width===390){
      // Android keyboards can shrink only visualViewport, leaving layout height unchanged.
      await page.locator('#planModeToggle').evaluate(n=>n.classList.remove('hidden'));
      await page.locator('#prompt').fill('长输入\n'.repeat(8));
      await page.evaluate(()=>{
        Object.defineProperty(visualViewport,'height',{configurable:true,value:320});
        Object.defineProperty(visualViewport,'offsetTop',{configurable:true,value:80});
        visualViewport.dispatchEvent(new Event('resize'));
      });
      await wait(200);await controls();
      await page.locator('#modelSelect').press('Enter');await wait(300);await bounded('#modelPickerPopover');await page.keyboard.press('Escape');
      await page.locator('#contextUsage > summary').click();await wait(100);await bounded('#contextUsage .context-usage-panel');await page.locator('#contextUsage > summary').click();
      await page.evaluate(()=>{delete visualViewport.height;delete visualViewport.offsetTop;visualViewport.dispatchEvent(new Event('resize'))});
      await page.locator('#planModeToggle').evaluate(n=>n.classList.add('hidden'));await page.locator('#prompt').fill('');await wait(150);
    }
    if(viewport.width===430){await page.locator('#openAppSettings').evaluate(n=>n.click());await page.locator('#themeSelect').selectOption('light');await page.locator('#closeAppSettings').click();}
    await page.locator('#effortSelect').selectOption('ultra');
    await page.screenshot({path:path.join(out,`mobile-polish-${viewport.width}.png`)});
    await fixture.context.close();threads.delete(t.id);
  }
  console.log('PASS mobile: 320–844px, short landscape, keyboard height, larger text, full menu icon and reasoning labels');
}

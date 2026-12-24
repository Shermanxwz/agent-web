import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright-core';
let child,browser,origin;
const output=await fs.mkdtemp(path.join(os.tmpdir(),'cweb-notifications-ui-'));
before(async()=>{
 child=spawn(process.execPath,['scripts/ui-fixture.mjs'],{cwd:new URL('../../',import.meta.url),env:{...process.env,CWEB_UI_FIXTURE:'1'},stdio:['ignore','pipe','pipe']});
 const [line]=await once(child.stdout,'data');origin=String(line).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
 browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH,args:['--no-sandbox']});
});
after(async()=>{await browser?.close();if(child?.exitCode===null){child.kill();await once(child,'exit')}console.log('Notification UI artifacts:',output)});

test('notification opt-in, foreground ACK and responsive layouts', {timeout:120000}, async()=>{
 for(const width of [320,390,600,1440])for(const theme of ['dark','light']){
  const context=await browser.newContext({viewport:{width,height:1000},colorScheme:theme});
  const page=await context.newPage(),calls=[],errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(theme=>{
   localStorage.setItem('cweb_theme',theme);window.__nativeFetch=window.fetch.bind(window);
   window.__notificationPermissionCalls=0;window.__subscription=null;
   class Notice {static permission='default';static async requestPermission(){window.__notificationPermissionCalls++;this.permission='granted';return 'granted'}}
   Object.defineProperty(window,'Notification',{value:Notice,configurable:true});
   Object.defineProperty(window,'PushManager',{value:class {},configurable:true});
   window.__localNotices=[];
   const registration={showNotification:async(...args)=>window.__localNotices.push(args),pushManager:{getSubscription:async()=>window.__subscription,subscribe:async()=>window.__subscription={toJSON:()=>({endpoint:'fixture',keys:{}}),unsubscribe:async()=>{window.__subscription=null;return true}}}};
   Object.defineProperty(navigator,'serviceWorker',{value:{getRegistration:async()=>registration,register:async()=>registration,ready:Promise.resolve(registration)},configurable:true});
   window.__pushEvents=[];
   window.EventSource=class {constructor(url){this.url=url;window.__pushEvents.push(this)}close(){this.closed=true}};
  },theme);
  let enabled=false,lastTest=null;
  await page.route('**/api/push/**',async route=>{
   const request=route.request(),url=new URL(request.url());calls.push({path:url.pathname,body:request.postDataJSON()});
   let body={ok:true};
   if(url.pathname.endsWith('/config'))body={publicKey:'AA',enabled,lastTest};
   if(url.pathname.endsWith('/subscription')){enabled=request.method()==='POST';body={id:'fixture-device'}}
   if(url.pathname.endsWith('/test')){body={ok:true,event:'test-event'};lastTest={id:'test-event',state:'sent',receipt:null};}
   await route.fulfill({json:body});
  });
  await page.goto(origin+'/?view=product');
  await page.evaluate(()=>{const fixture=window.fetch;window.fetch=(url,options)=>String(url).startsWith('/api/push/')?window.__nativeFetch(url,options):fixture(url,options)});
  await page.evaluate(()=>document.getElementById('openAppSettings').click());
  assert.equal(await page.evaluate(()=>window.__notificationPermissionCalls),0,'never prompt on load');
  await page.locator('#taskNotificationToggle').click();
  await page.waitForFunction(()=>document.getElementById('taskNotificationState').dataset.enabled==='true',null,{timeout:5000}).catch(async error=>{console.log(await page.locator('#taskNotifications').innerText(),calls);throw error;});
  assert.equal(await page.evaluate(()=>window.__notificationPermissionCalls),1);
  await page.evaluate(()=>{window.__cwebAppBridge.getState=()=>({currentThread:{id:'one'},homeView:false});window.__cwebAppBridge.getScope=()=>({collection:'col'});});
  await page.bringToFront();
  await page.evaluate(()=>{const s=window.__pushEvents.at(-1);s.onmessage({data:JSON.stringify({id:'event-one',scope:'col',thread:'one'})});s.onmessage({data:JSON.stringify({id:'different',scope:'col',thread:'two'})});});
  await page.waitForTimeout(60);
  assert.equal(calls.filter(c=>c.path.endsWith('/ack')).length,1);
  await page.locator('#taskNotificationTest').click();
  await page.waitForFunction(()=>!document.getElementById('taskNotificationTest').disabled);
  assert.equal(calls.filter(c=>c.path.endsWith('/test')).length,1);
  await page.evaluate(()=>document.getElementById('openAppSettings').click());
  await page.waitForFunction(()=>/no device receipt|尚无设备回执/.test(document.getElementById('taskNotificationDelivery').textContent));
  await page.locator('.task-notification-diagnostics summary').click();
  await page.locator('#taskNotificationLocalTest').click();
  assert.equal(await page.evaluate(()=>window.__localNotices.length),1);
  assert.equal(calls.filter(c=>c.path.endsWith('/test')).length,1,'local check does not send another cloud push');
  lastTest.receipt='shown';
  await page.evaluate(()=>document.getElementById('openAppSettings').click());
  await page.waitForFunction(()=>/received by this device|设备已接收/.test(document.getElementById('taskNotificationDelivery').textContent));
  for(const language of ['zh','en']){
   await page.evaluate(lang=>{document.documentElement.lang=lang},language);await page.waitForTimeout(30);
   const issues=await page.evaluate(()=>{
    const card=document.getElementById('taskNotifications'),bounds=card.getBoundingClientRect(),issues=[];
    for(const node of card.querySelectorAll('button,label,small,span')){const r=node.getBoundingClientRect();if(r.width && (r.left<bounds.left || r.right>bounds.right+1 || node.scrollWidth>node.clientWidth+1))issues.push(node.id||node.tagName);if(node.tagName==='BUTTON'&&innerWidth<=600&&r.height<44)issues.push('touch target')}
    return issues;
   });assert.deepEqual(issues,[],`${width}/${theme}/${language}`);
  }
  await page.locator('#taskNotifications').screenshot({path:path.join(output,`${width}-${theme}.png`)});
  await page.locator('#taskNotificationToggle').click();await page.waitForFunction(()=>document.getElementById('taskNotificationState').dataset.enabled==='false');
  assert.equal(enabled,false);assert.equal(await page.evaluate(()=>window.__pushEvents.at(-1).closed),true);assert.deepEqual(errors,[]);
  await context.close();
 }
});

test('iOS Home Screen guidance and real notification-only Service Worker installation',async()=>{
 const context=await browser.newContext({userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',viewport:{width:390,height:844}});
 const page=await context.newPage();await page.goto(origin+'/?view=product');await page.evaluate(()=>document.getElementById('openAppSettings').click());
 assert.equal(await page.locator('#taskNotificationToggle').isDisabled(),true);assert.match(await page.locator('#taskNotificationHelp').innerText(),/Home Screen|主屏幕/);
 const scope=await page.evaluate(async()=>{await navigator.serviceWorker.register('/notifications-sw.js');return(await navigator.serviceWorker.ready).scope});
 assert.equal(scope,origin+'/');await context.close();
});

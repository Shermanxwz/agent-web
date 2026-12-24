const $ = id => document.getElementById(id);
const key = 'cweb_push_device_v1';
let device = '', enabled = false, available = false, busy = false, stream = null, revision = 0;
let lastTest=null, testPoll=null, pollUntil=0;
try { device = localStorage.getItem(key) || ''; } catch { /* optional browser storage */ }
const zh = () => (document.documentElement.lang || navigator.language).startsWith('zh');
const text = (cn,en) => zh() ? cn : en;
const supported = () => isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const ios = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1);
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const needsInstall = () => ios() && !installed();
async function api(path, method='GET', body) {
  const response = await fetch('/api/push/'+path,{method,credentials:'same-origin',headers:body?{'Content-Type':'application/json'}:{},...(body?{body:JSON.stringify(body)}:{})});
  if (!response.ok) throw Object.assign(new Error('Notification request failed'),{status:response.status});
  return response.json();
}
function remember(id) { device=id; try { if(id)localStorage.setItem(key,id);else localStorage.removeItem(key); } catch { /* service remains usable in this page */ } }
function render(message='') {
  const state = $('taskNotificationState'), action=$('taskNotificationToggle'), test=$('taskNotificationTest');
  if(!state || !action || !test)return;
  state.textContent = enabled ? text('此设备已开启','Enabled on this device') : text('此设备未开启','Off on this device');
  state.dataset.enabled=String(enabled);
  test.textContent=text('测试通知','Test notification');
  action.textContent=enabled?text('关闭通知','Turn off'):text('开启通知','Enable');
  action.disabled=busy || !available || !supported() || needsInstall(); test.disabled=busy || !enabled;
  const local=$('taskNotificationLocalTest');if(local)local.disabled=busy || !supported() || Notification.permission!=='granted';
  const delivery=$('taskNotificationDelivery');if(delivery)delivery.textContent=deliveryText(lastTest);
  $('taskNotificationHelp').textContent=message || (needsInstall()?text('iPhone / iPad：先将网页添加到主屏幕，再从主屏幕打开并开启通知。','On iPhone / iPad, add this site to your Home Screen, open it there, then enable notifications.'):
    !supported()?text('当前浏览器暂不支持，请使用支持 Web Push 的浏览器并通过 HTTPS 打开。','Use an HTTPS connection and a browser that supports Web Push.'):
    Notification.permission==='denied'?text('通知权限已被浏览器关闭，请在此网站的权限设置中允许通知。','Notifications are blocked. Allow them in this site’s browser permissions.'):
    text('正在查看的会话不打扰此设备。页面关闭后也可接收，送达受浏览器、系统和网络设置影响。','This device stays quiet while you view the conversation. Delivery with the page closed depends on your browser, system and network settings.'));
}
function deliveryText(result) {
  if(!result)return '';
  if(result.receipt==='shown')return text('测试：设备已接收，并已请求系统显示。横幅和声音由手机设置控制。','Test: received by this device and handed to the OS. Banners and sound follow system settings.');
  if(result.receipt==='failed')return text('测试：设备已接收，但系统通知调用失败。请检查通知权限。','Test: received, but displaying the notification failed. Check permissions.');
  if(result.receipt==='received')return text('测试：设备已接收，正在确认系统通知。','Test: received; waiting for system notification confirmation.');
  if(result.state==='sent')return text('测试：推送服务已接受，尚无设备回执。若通知栏也没有，请展开下方检查。','Test: accepted by the push service; no device receipt yet. If your notification tray is empty, check below.');
  if(result.state==='failed' || result.state==='expired')return text('测试推送未成功，请重新测试。','Test delivery failed or expired. Please test again.');
  return text('测试：等待推送服务处理…','Test: waiting for the push service…');
}
async function registrationReady() {
  const registration=await navigator.serviceWorker.register('/notifications-sw.js',{scope:'/',updateViaCache:'none'});
  const worker=registration.installing || registration.waiting;
  if(worker && worker.state!=='activated')await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(new Error('Notification worker update timed out')),10000);
    function finish(error){clearTimeout(timer);worker.removeEventListener('statechange',changed);error?reject(error):resolve();}
    function changed(){if(worker.state==='activated')finish();else if(worker.state==='redundant')finish(new Error('Notification worker unavailable'));}
    worker.addEventListener('statechange',changed);changed();
  });
  return navigator.serviceWorker.ready;
}
function pollTest() {
  clearTimeout(testPoll);
  if(Date.now()>=pollUntil || !enabled || ['shown','failed'].includes(lastTest?.receipt))return;
  testPoll=setTimeout(()=>void refresh(false).then(pollTest),2000);
}
export function viewingConversation(event, bridge=window.__cwebAppBridge) {
  if (String(event?.thread || '') === 'colab:usage') {
    const modal = typeof document !== 'undefined' ? document.getElementById('usageBillingModal') : null;
    return document.visibilityState==='visible' && document.hasFocus()
      && Boolean(modal && !modal.classList.contains('hidden'));
  }
  if (String(event?.thread || '').startsWith('jarvis:')) {
    const jw = typeof document !== 'undefined' ? document.getElementById('jarvisWorkspace') : null;
    const activeJarvis = typeof window !== 'undefined' && window.__cwebJarvisActiveThread
      ? `jarvis:${window.__cwebJarvisActiveThread}`
      : 'jarvis:main';
    return document.visibilityState==='visible' && document.hasFocus()
      && Boolean(jw && !jw.classList.contains('hidden'))
      && (activeJarvis === String(event.thread) || String(event.thread) === 'jarvis:new');
  }
  if (String(event?.thread || '').startsWith('dots:')) {
    const dw = typeof document !== 'undefined' ? document.getElementById('dotsWorkspace') : null;
    const activeDots = typeof window !== 'undefined' && window.__cwebDotsActiveThread
      ? `dots:${window.__cwebDotsActiveThread}`
      : 'dots:main';
    return document.visibilityState==='visible' && document.hasFocus()
      && Boolean(dw && !dw.classList.contains('hidden'))
      && activeDots === String(event.thread);
  }
  if (String(event?.thread || '').startsWith('gemini:')) {
    const gw = typeof document !== 'undefined' ? document.getElementById('geminiWorkspace') : null;
    const activeGemini = typeof window !== 'undefined' && window.__cwebGeminiActiveThread
      ? `gemini:${window.__cwebGeminiActiveThread}`
      : 'gemini:main';
    return document.visibilityState==='visible' && document.hasFocus()
      && Boolean(gw && !gw.classList.contains('hidden'))
      && activeGemini === String(event.thread);
  }
  const state=bridge?.getState?.(), scope=bridge?.getScope?.() || {};
  return document.visibilityState==='visible' && document.hasFocus() && !state?.homeView
    && String(state?.currentThread?.id||'')===String(event.thread||'') && Boolean(event.thread)
    && String(scope.collection||'')===String(event.scope||'');
}
function connect() {
  stream?.close(); stream=null;
  if(!enabled || !device)return;
  stream=new EventSource('/api/push/events?device='+encodeURIComponent(device));
  stream.onmessage=event=>{let value;try{value=JSON.parse(event.data)}catch{return}
    if(viewingConversation(value))void api('ack','POST',{event:value.id,device}).catch(()=>{});
  };
}
async function refresh(updateWorker=true) {
  if(busy)return;
  const generation=++revision;
  if(!supported() || needsInstall()){render();return;}
  try {
    const registration=await navigator.serviceWorker.getRegistration('/');
    const subscription=await registration?.pushManager.getSubscription();
    const config=await api('config?device='+encodeURIComponent(device));
    if(generation!==revision || busy)return;
    available=Boolean(config.publicKey);
    enabled=Boolean(device && subscription && config.enabled && Notification.permission==='granted');
    lastTest=config.lastTest || null;
    if(enabled && updateWorker)void navigator.serviceWorker.register('/notifications-sw.js',{scope:'/',updateViaCache:'none'}).catch(()=>{});
    render();connect();
  } catch { if(generation!==revision || busy)return;available=false;render(text('暂时无法核对通知状态，请稍后重新打开设置。','Cannot check notification status. Reopen settings to retry.')); }
}
function bytes(base64) { return Uint8Array.from(atob(base64.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0)); }
async function toggle() {
  if(busy)return;
  // Request permission directly from the click, before any network await (iOS).
  const permission=enabled ? null : Notification.requestPermission();
  revision++;busy=true;render();
  try {
    if(enabled) {
      await api('subscription','DELETE',{id:device});
      enabled=false;stream?.close();stream=null;remember('');
      lastTest=null;clearTimeout(testPoll);pollUntil=0;
      const registration=await navigator.serviceWorker.getRegistration('/');
      await (await registration?.pushManager.getSubscription())?.unsubscribe();
    } else {
      if(await permission!=='granted'){render();return;}
      const config=await api('config');
      const registration=await registrationReady();
      let subscription=await registration.pushManager.getSubscription();
      const oldKey=subscription?.options?.applicationServerKey;
      if(subscription && oldKey && String(new Uint8Array(oldKey))!==String(bytes(config.publicKey))){await subscription.unsubscribe();subscription=null;}
      if(!subscription)subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes(config.publicKey)});
      const result=await api('subscription','POST',{subscription:subscription.toJSON()});
      remember(result.id);enabled=true;connect();
    }
    render();
  } catch { render(text('设置未完成，请检查网络后重试。','Setup did not finish. Check your connection and retry.')); }
  finally {busy=false;render($('taskNotificationHelp')?.textContent);}
}
async function test() {
  if(busy || !enabled)return;
  busy=true;render();
  let message='';
  try {
    await registrationReady();
    const result=await api('test','POST',{id:device});lastTest={id:result.event,state:'pending'};
    pollUntil=Date.now()+30000;
    message=text('正在测试推送通道，下方会显示设备回执。','Testing push delivery. Device receipts appear below.');
  }
  catch(error){message=error.status===429?text('请等待 30 秒后再测试。','Wait 30 seconds before testing again.'):text('测试提交失败，请稍后重试。','Test could not be queued. Please retry.');}
  finally {busy=false;render(message);pollTest();}
}
async function localTest() {
  if(busy || !supported() || Notification.permission!=='granted')return;
  busy=true;render();
  try {
    const registration=await registrationReady();
    await registration.showNotification('Codex Web',{body:text('本机通知测试（不经过 Google 推送通道）','Local notification test (does not use Google push delivery)'),tag:'cweb-local-test',icon:'/icon-192.png'});
    $('taskNotificationLocalResult').textContent=text('已请求系统显示。请查看通知栏；如果仍不可见，请检查系统通知权限与勿扰设置。','Requested OS display. Check the notification tray; if absent, check OS permissions and Do Not Disturb.');
  } catch { $('taskNotificationLocalResult').textContent=text('系统通知调用失败，请检查浏览器和应用通知权限。','System notification failed. Check browser and app permissions.'); }
  finally {busy=false;render();}
}
$('taskNotificationToggle')?.addEventListener('click',()=>void toggle());
$('taskNotificationTest')?.addEventListener('click',()=>void test());
$('taskNotificationLocalTest')?.addEventListener('click',()=>void localTest());
$('openAppSettings')?.addEventListener('click',()=>void refresh());
window.addEventListener('cweb:app-ready',()=>void refresh());
window.addEventListener('storage',event=>{if(event.key===key){device=event.newValue||'';void refresh();}});
window.addEventListener('pagehide',()=>{stream?.close();stream=null;clearTimeout(testPoll);pollUntil=0;});
window.addEventListener('pageshow',()=>void refresh());
new MutationObserver(()=>render()).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});
render();

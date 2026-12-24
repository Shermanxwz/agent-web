// Notification worker only. Deliberately no fetch handler or chat/offline cache.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
async function reportReceipt(receipt,phase) {
  if(!receipt?.event || !receipt?.device || !receipt?.token)return;
  try {
    await fetch('/api/push/receipt',{method:'POST',credentials:'omit',redirect:'error',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...receipt,phase}),signal:AbortSignal.timeout(8000)});
  } catch { /* A missing return path must never prevent a visible notification. */ }
}
function isCompanionApproval(url) {
  return url.origin === self.location.origin && url.pathname === '/companion-approval.html'
    && !url.search && /^#(?:dots|muse|gemini)(?::[a-f0-9]{24})?$/.test(url.hash);
}
self.addEventListener('push', event => {
  let payload={};
  try { payload=event.data?.json() || {}; } catch { /* still show a visible notification */ }
  let url='/';
  try { const parsed=new URL(payload.url || '/',self.location.origin);if(isCompanionApproval(parsed))url=parsed.pathname+parsed.hash;else if(parsed.origin===self.location.origin && parsed.pathname==='/')url=parsed.pathname+parsed.search; } catch { /* safe fallback */ }
  // Foreground suppression happens on the server before push delivery. Every
  // received push remains visible, as required by userVisibleOnly/WebKit.
  event.waitUntil((async()=>{
    const received=reportReceipt(payload.receipt,'received');
    try {
      await self.registration.showNotification(String(payload.title || 'Codex Web').slice(0,80),{
        body:String(payload.body || '会话状态已更新').slice(0,160),icon:'/icon-192.png',badge:'/icon-192.png',
        tag:String(payload.tag || 'codex-task').slice(0,128),data:{url},renotify:false,
      });
      await reportReceipt(payload.receipt,'shown');
    } catch { await reportReceipt(payload.receipt,'failed'); }
    await received;
  })());
});
function sameScopeWindow(client, targetUrl) {
  try {
    const cUrl = new URL(client.url);
    return cUrl.origin === targetUrl.origin
      && cUrl.pathname === '/'
      && (cUrl.searchParams.get('collection') || '') === (targetUrl.searchParams.get('collection') || '');
  } catch {
    return false;
  }
}
async function notifyExistingClient(client, targetUrl) {
  const thread = targetUrl.searchParams.get('notificationThread') || '';
  if (!thread || typeof client.postMessage !== 'function' || typeof MessageChannel === 'undefined') return false;
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = ok => {
      clearTimeout(timer);
      try { channel.port1.close(); } catch {}
      resolve(Boolean(ok));
    };
    const timer = setTimeout(() => finish(false), 350);
    channel.port1.onmessage = event => finish(event?.data?.ok);
    try {
      client.postMessage({ type: 'cweb:notification-navigate', url: targetUrl.href, thread }, [channel.port2]);
    } catch {
      try { channel.port2.close(); } catch {}
      finish(false);
    }
  });
}
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const url=new URL(event.notification.data?.url || '/',self.location.origin);
    if(isCompanionApproval(url)){await self.clients.openWindow(url.href);return;}
    if(url.origin!==self.location.origin || url.pathname!=='/')return;
    const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const exact=windows.find(client=>client.url===url.href);
    if(exact){await exact.focus();return;}
    const reusable=windows.find(client=>sameScopeWindow(client,url));
    if(reusable){
      try { await reusable.focus(); } catch {}
      if(await notifyExistingClient(reusable,url))return;
      if(typeof reusable.navigate==='function'){
        try { await reusable.navigate(url.href); return; } catch {}
      }
    }
    await self.clients.openWindow(url.href);
  })());
});

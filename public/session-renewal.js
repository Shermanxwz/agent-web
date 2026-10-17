/** Renew only an authenticated, visible page. Background tabs do not keep a login alive. */
export function installSessionRenewal({ readSession, onExpired, win = window, doc = document, intervalMs = 15 * 60 * 1000 }) {
  let disposed = false, busy = false, lastAttempt = 0;
  async function renew() {
    if (disposed || busy || doc.visibilityState === 'hidden' || Date.now() - lastAttempt < 1000) return;
    busy = true; lastAttempt = Date.now();
    try {
      const session = await readSession();
      if (!disposed && session.authRequired !== false && session.authenticated === false) onExpired();
    } catch { /* Offline is not logout. Retry on the next foreground visit/interval. */ }
    finally { busy = false; }
  }
  const timer = win.setInterval(renew, intervalMs);
  win.addEventListener('pageshow', renew);
  win.addEventListener('focus', renew);
  doc.addEventListener('visibilitychange', renew);
  return () => {
    disposed = true;
    win.clearInterval(timer);
    win.removeEventListener('pageshow', renew);
    win.removeEventListener('focus', renew);
    doc.removeEventListener('visibilitychange', renew);
  };
}

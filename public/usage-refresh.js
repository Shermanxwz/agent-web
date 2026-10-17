/** Refresh account-wide official limits on entry/foreground and while visible. No conversation submission. */
export function watchUsageRefresh(load, { win = window, doc = document, enabled = () => true, now = () => Date.now() } = {}) {
  let disposed = false, last = -Infinity, pending = null;
  function refresh() {
    if (disposed || doc.visibilityState === 'hidden' || !enabled()) return Promise.resolve();
    if (pending) return pending;
    const age = now() - last;
    if (age >= 0 && age < 15000) return Promise.resolve();
    last = now();
    pending = Promise.resolve().then(load).catch(() => {}).finally(() => { pending = null; });
    return pending;
  }
  const onVisible = () => { void refresh(); };
  win.addEventListener('focus', onVisible);
  win.addEventListener('pageshow', onVisible);
  doc.addEventListener('visibilitychange', onVisible);
  const timer = setInterval(onVisible, 30000);
  return { refresh, dispose() {
    disposed = true;
    clearInterval(timer);
    win.removeEventListener('focus', onVisible);
    win.removeEventListener('pageshow', onVisible);
    doc.removeEventListener('visibilitychange', onVisible);
  } };
}

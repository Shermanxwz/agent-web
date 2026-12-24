// Android may resize only the visual viewport for keyboard / browser controls,
// leaving 100dvh larger than the part of the app the user can actually see.
export function installViewportSizing(win = window, root = document.documentElement) {
  const mobile = win.matchMedia('(max-width:760px)');
  const viewport = win.visualViewport;
  let frame = null;
  const clear = () => {
    root.style.removeProperty('--cweb-viewport-height');
    root.style.removeProperty('--cweb-viewport-top');
    root.removeAttribute('data-compact-viewport');
  };
  function update() {
    frame = null;
    if (!mobile.matches) { clear(); return; }
    // Preserve accessible browser zoom; don't reflow the app during a pinch.
    if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
    const height = Math.min(win.innerHeight, viewport?.height || win.innerHeight);
    if (!Number.isFinite(height) || height <= 0) return;
    root.style.setProperty('--cweb-viewport-height', `${height}px`);
    root.style.setProperty('--cweb-viewport-top', `${Math.max(0, viewport?.offsetTop || 0)}px`);
    root.toggleAttribute('data-compact-viewport', height <= 420);
  }
  function schedule() {
    if (frame === null) frame = win.requestAnimationFrame(update);
  }
  const events = [[win, 'resize'], [win, 'pageshow'], [mobile, 'change'],
    [viewport, 'resize'], [viewport, 'scroll']];
  for (const [target, name] of events) target?.addEventListener(name, schedule);
  update();
  return () => {
    for (const [target, name] of events) target?.removeEventListener(name, schedule);
    if (frame !== null) win.cancelAnimationFrame(frame);
    clear();
  };
}

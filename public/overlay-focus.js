// Mobile drawers cover the conversation: keep keyboard input inside until closed.
// Desktop detail panels remain non-modal so Main's composer stays usable.
export function createOverlayFocus({ document, panel, background = [], initialFocus = panel,
  media = document.defaultView?.matchMedia?.('(max-width:760px)') }) {
  let active = false, opener = null, saved = [];
  const role = panel.getAttribute?.('role');
  function sync() {
    for (const [element, inert] of saved) element.inert = inert;
    saved = [];
    const modal = active && Boolean(media?.matches);
    panel.setAttribute('aria-modal', String(modal));
    if (modal) {
      panel.setAttribute('role', 'dialog');
      saved = background.filter(Boolean).map(element => [element, element.inert]);
      for (const [element] of saved) element.inert = true;
    } else if (role) panel.setAttribute('role', role);
    else panel.removeAttribute?.('role');
  }
  panel.addEventListener('keydown', event => {
    if (!active || !media?.matches || event.key !== 'Tab') return;
    const controls = [...panel.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]')]
      .filter(element => {
        if (element.disabled || element.hidden || element.tabIndex < 0 || !element.getClientRects().length) return false;
        // Closed details can retain layout rectangles for their hidden contents.
        // Only their direct summary participates in keyboard navigation.
        for (let parent = element.parentElement; parent && parent !== panel; parent = parent.parentElement) {
          if (parent.tagName === 'DETAILS' && !parent.open && !parent.querySelector(':scope > summary')?.contains(element)) return false;
        }
        return true;
      });
    const first = controls[0] || initialFocus, last = controls.at(-1) || initialFocus;
    if (event.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement))
      || !event.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement))) {
      event.preventDefault(); (event.shiftKey ? last : first).focus({ preventScroll: true });
    }
  });
  media?.addEventListener?.('change', sync);
  return {
    open(trigger = document.activeElement) {
      if (!active) opener = trigger;
      active = true; sync(); initialFocus.focus({ preventScroll: true });
    },
    close({ restoreFocus = true } = {}) {
      if (!active) return;
      active = false; sync();
      if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
      opener = null;
    },
  };
}

// Reuse the app's modal styling with an explicit, safely focused cancel action.
export function createActionConfirmation({ document, panel, cancel, confirm, background = [] }) {
  const focus = createOverlayFocus({ document, panel, background, initialFocus: cancel, media: { matches: true } });
  let pending = null;
  function finish(value) {
    if (!pending) return;
    panel.classList.add('hidden'); panel.setAttribute('aria-hidden', 'true');
    focus.close(); const resolve = pending; pending = null; resolve(value);
  }
  cancel.onclick = () => finish(false); confirm.onclick = () => finish(true);
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); } });
  return () => {
    if (pending) return Promise.resolve(false);
    panel.classList.remove('hidden'); panel.setAttribute('aria-hidden', 'false'); focus.open();
    return new Promise(resolve => { pending = resolve; });
  };
}

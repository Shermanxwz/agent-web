import { createOverlayFocus } from './overlay-focus.js';

let currentDialog = null;
export function actionDialog({ title, message = '', inputLabel = '', value = '', choices = null, multiline = false, maxLength = 200, expected = null, confirmLabel, cancelLabel, danger = false, onConfirm }) {
  currentDialog?.();
  return new Promise(resolve => {
    const backdrop = document.createElement('div'); backdrop.className = 'modal action-dialog';
    const form = document.createElement('form'); form.className = 'modal-card'; form.setAttribute('role', 'dialog'); form.setAttribute('aria-modal', 'true');
    const heading = document.createElement('h2'); heading.id = 'actionDialogTitle'; heading.textContent = title; form.setAttribute('aria-labelledby', heading.id); form.append(heading);
    if (message) { const note = document.createElement('p'); note.textContent = message; form.append(note); }
    let input;
    if (inputLabel) {
      const label = document.createElement('label'); label.className = 'collection-form-label'; label.textContent = inputLabel;
      input = document.createElement(choices ? 'select' : multiline ? 'textarea' : 'input');
      if (choices) for (const choice of choices) { const option = document.createElement('option'); option.value = choice.value; option.textContent = choice.label; input.append(option); }
      input.value = value || choices?.[0]?.value || ''; input.autocomplete = 'off'; input.required = true; input.maxLength = maxLength;
      label.append(input); form.append(label);
    }
    const error = document.createElement('p'); error.className = 'error'; error.setAttribute('role', 'alert'); form.append(error);
    const actions = document.createElement('div'); actions.className = 'modal-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'secondary-button'; cancel.textContent = cancelLabel;
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = danger ? 'danger-button' : 'primary-button'; submit.textContent = confirmLabel;
    const valid = () => !input || (expected !== null ? input.value === expected : Boolean(input.value.trim()));
    submit.disabled = !valid(); input?.addEventListener('input', () => { submit.disabled = !valid(); error.textContent = ''; });
    actions.append(cancel, submit); form.append(actions); backdrop.append(form); document.body.append(backdrop);
    let pending = false, closed = false;
    const opener = document.activeElement, openerThread = opener?.closest?.('.thread')?.dataset.threadId;
    const focus = createOverlayFocus({ document, panel: form, initialFocus: input || (danger ? cancel : submit), background: [...document.body.children].filter(node => node !== backdrop), media: { matches: true } });
    const close = result => { if (closed || pending) return; closed = true; focus.close({ restoreFocus: false }); backdrop.remove(); document.removeEventListener('keydown', onKey); if (currentDialog === dismiss) currentDialog = null; const target = opener?.isConnected && opener.getClientRects().length ? opener : openerThread ? document.querySelector(`.thread[data-thread-id="${CSS.escape(openerThread)}"] .thread-menu-button`) : document.getElementById('newThread'); target?.focus?.({ preventScroll: true }); resolve(result); };
    const dismiss = () => close(false);
    const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(false); } };
    currentDialog = dismiss; cancel.onclick = dismiss; backdrop.onclick = event => { if (event.target === backdrop) close(false); };
    document.addEventListener('keydown', onKey); focus.open(); input?.select?.();
    form.onsubmit = async event => {
      event.preventDefault(); if (pending || !valid()) return; pending = true; submit.disabled = true; cancel.disabled = true; if (input) input.readOnly = true;
      form.setAttribute('aria-busy', 'true');
      try { const result = await onConfirm(input ? input.value.trim() : true); pending = false; close(result ?? true); }
      catch (failure) { error.textContent = failure.message || String(failure); pending = false; submit.disabled = !valid(); cancel.disabled = false; if (input) input.readOnly = false; submit.focus(); }
      finally { form.removeAttribute('aria-busy'); }
    };
  });
}

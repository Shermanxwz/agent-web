// Clipboard writes happen only in an explicit click handler. Never request
// read permission or silently report a rejected write as successful.
export async function copyText(text, { navigator = globalThis.navigator, document = globalThis.document } = {}) {
  const value = String(text ?? '');
  try {
    if (typeof navigator?.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return;
    }
  } catch { /* HTTP browsers and denied native writes can still support Copy. */ }
  if (!document?.body || typeof document.execCommand !== 'function') throw copyFailure();
  const active = document.activeElement, selection = document.getSelection?.();
  const ranges = [];
  for (let i = 0; i < (selection?.rangeCount || 0); i++) ranges.push(selection.getRangeAt(i).cloneRange());
  const caret = typeof active?.selectionStart === 'number'
    ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  const area = document.createElement('textarea');
  area.value = value; area.readOnly = true; area.tabIndex = -1;
  area.setAttribute('aria-hidden', 'true');
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;padding:0;border:0;font-size:16px';
  // Stay inside the active modal's focus boundary, when one is open.
  const parent = active?.closest?.('[role="dialog"]') || document.body;
  let copied = false;
  try {
    parent.append(area); area.focus({ preventScroll: true }); area.select();
    area.setSelectionRange(0, value.length);
    copied = document.execCommand('copy') === true;
  } catch { /* Restore focus/selection below even when legacy Copy throws. */ }
  finally {
    area.remove();
    try {
      if (active?.isConnected) {
        active.focus({ preventScroll: true });
        if (caret) active.setSelectionRange(...caret);
      }
      if (selection && ranges.length) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
    } catch { /* A streamed message may have been replaced while copying. */ }
  }
  if (!copied) throw copyFailure();
}

function copyFailure() {
  return Object.assign(new Error('Clipboard write unavailable'), { code: 'CLIPBOARD_UNAVAILABLE' });
}

export function conversationText(messages, { user = 'User', assistant = 'Codex' } = {}) {
  return messages.filter(message => ['user', 'assistant'].includes(message.role) && message.text)
    .map(message => `${message.role === 'user' ? user : assistant}:\n${message.text}`).join('\n\n');
}

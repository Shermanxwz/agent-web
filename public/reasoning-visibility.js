const KEY = 'cweb_show_reasoning_v1';
let memoryPreference=null;
export function reasoningVisible() { if(memoryPreference!==null)return memoryPreference;try { return localStorage.getItem(KEY) !== 'false'; } catch { return true; } }
export function applyReasoningVisibility() { document.documentElement.dataset.showReasoning = String(reasoningVisible()); }
export function setReasoningVisible(value) {
  memoryPreference=Boolean(value);
  try { localStorage.setItem(KEY, String(Boolean(value))); } catch { /* browser storage may be unavailable */ }
  document.documentElement.dataset.showReasoning = String(Boolean(value));
  window.dispatchEvent(new Event('cweb:reasoning-visibility'));
}
applyReasoningVisibility();
window.addEventListener('storage', event => { if (event.key === KEY||event.key===null) { memoryPreference=null;applyReasoningVisibility(); window.dispatchEvent(new Event('cweb:reasoning-visibility')); } });

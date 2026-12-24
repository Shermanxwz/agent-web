const KEY = 'cweb_external_model_settings_v1';
export function isExternalModelChoice(model) { return /^(agy|dsh)\//.test(String(model || '')) || /^custom\/[^/]+\/.+/.test(String(model || '')); }
export function readExternalModelChoice(storage) {
  try { const value = JSON.parse(storage.getItem(KEY) || 'null'); return isExternalModelChoice(value?.model) ? value : null; } catch { return null; }
}
export function saveExternalModelChoice(storage, model, effort) {
  const external = isExternalModelChoice(model);
  try { if (external) storage.setItem(KEY, JSON.stringify({ model, effort })); else storage.removeItem(KEY); } catch {}
  return external;
}

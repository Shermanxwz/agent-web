// Run before styles paint. Appearance is a browser preference, never an RPC setting.
(() => {
  const key = 'cweb_theme';
  const normalize = value => ['light', 'dark'].includes(value) ? value : 'system';
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let preference = 'system';
  try { preference = normalize(localStorage.getItem(key)); } catch { /* Storage may be disabled. */ }
  let effective;
  function apply() {
    const next = preference === 'system' ? (media.matches ? 'dark' : 'light') : preference;
    const changed = effective !== next;
    effective = next;
    document.documentElement.dataset.theme = effective;
    document.documentElement.dataset.themePreference = preference;
    document.documentElement.style.colorScheme = effective;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = effective === 'dark' ? '#191b18' : '#fcfcfa';
    window.dispatchEvent(new CustomEvent('cweb:theme-change', { detail: { preference, theme: effective, changed } }));
  }
  window.cwebTheme = Object.freeze({
    getPreference: () => preference,
    getTheme: () => effective,
    setPreference(value) {
      preference = normalize(value);
      try { localStorage.setItem(key, preference); } catch { /* Keep the choice for this page. */ }
      apply();
    },
  });
  media.addEventListener('change', () => { if (preference === 'system') apply(); });
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    preference = normalize(event.newValue);
    apply();
  });
  apply();
})();

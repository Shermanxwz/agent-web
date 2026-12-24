// Category navigation controller for Workspace Settings modal (desktop rail + mobile pill bar).
const byId = (id) => document.getElementById(id);

const STORAGE_KEY = 'cweb_settings_tab_v1';
const VALID_TABS = ['general', 'accounts', 'companions', 'models', 'workspace'];

function getTabs() {
  return Array.from(document.querySelectorAll('#appSettingsModal .st-nav-btn[data-st-tab]'));
}

function getPanes() {
  return Array.from(document.querySelectorAll('#appSettingsModal .st-pane[data-st-pane]'));
}

function selectTab(rawId, { persist = true, focus = false } = {}) {
  const tabs = getTabs();
  const panes = getPanes();
  if (!tabs.length || !panes.length) return;

  let target = VALID_TABS.includes(rawId) ? rawId : 'general';
  const targetBtn = tabs.find((b) => b.dataset.stTab === target);
  if (!targetBtn || targetBtn.hidden) {
    const firstVisible = tabs.find((b) => !b.hidden);
    target = firstVisible?.dataset.stTab || 'general';
  }

  for (const btn of tabs) {
    const active = btn.dataset.stTab === target;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.tabIndex = active ? 0 : -1;
    if (active) {
      try { btn.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }); } catch {}
      if (focus) btn.focus();
    }
  }

  for (const pane of panes) {
    const active = pane.dataset.stPane === target;
    pane.hidden = !active;
    pane.classList.toggle('is-active', active);
  }

  const content = byId('appSettingsContent');
  if (content) content.scrollTop = 0;

  if (persist) {
    try { localStorage.setItem(STORAGE_KEY, target); } catch {}
  }

  // Auto-open Runtime Details when user navigates into the Workspace tab so info is ready
  if (target === 'workspace') {
    const envDetails = byId('settingsEnvironment');
    if (envDetails && !envDetails.open) {
      envDetails.open = true;
      envDetails.dispatchEvent(new Event('toggle'));
    }
  }
}

function syncHeaderSubtitle() {
  const node = byId('appSettingsSubtitle');
  if (!node) return;
  const hasCompanions = !byId('settingsNavCompanions')?.hidden;
  const zh = hasCompanions
    ? '按你的习惯，管理外观、账号、云端通道、模型与工作区。'
    : '按你的习惯，管理外观、账号、模型与工作区。';
  const en = hasCompanions
    ? 'Manage appearance, accounts, cloud companions, models, and workspace.'
    : 'Manage appearance, accounts, models, and workspace.';
  node.dataset.uiZh = zh;
  node.dataset.uiEn = en;
  node.textContent = document.documentElement.lang.startsWith('en') ? en : zh;
}

function initSettingsNav() {
  const nav = byId('appSettingsNav');
  if (!nav) return;

  // The saved tab can be selected while the modal is hidden, or before
  // rotating into the narrow layout. Scroll only the horizontal tab strip.
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (!nav.clientWidth || nav.scrollWidth <= nav.clientWidth) return;
      const active = nav.querySelector('[aria-selected="true"]');
      if (!active) return;
      const tab = active.getBoundingClientRect(), rail = nav.getBoundingClientRect();
      if (tab.left < rail.left || tab.right > rail.right) {
        nav.scrollLeft += (tab.left + tab.right - rail.left - rail.right) / 2;
      }
    }).observe(nav);
  }

  nav.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('.st-nav-btn[data-st-tab]');
    if (!btn || btn.hidden) return;
    selectTab(btn.dataset.stTab, { persist: true });
  });

  nav.addEventListener('keydown', (ev) => {
    const visibleTabs = getTabs().filter((b) => !b.hidden);
    if (!visibleTabs.length) return;
    const idx = visibleTabs.indexOf(document.activeElement);
    if (idx < 0) return;
    let nextIdx = -1;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') nextIdx = (idx + 1) % visibleTabs.length;
    else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = visibleTabs.length - 1;
    if (nextIdx >= 0) {
      ev.preventDefault();
      selectTab(visibleTabs[nextIdx].dataset.stTab, { persist: true, focus: true });
    }
  });

  let initial = 'general';
  try {
    const saved = localStorage.getItem(STORAGE_KEY) || '';
    if (VALID_TABS.includes(saved)) initial = saved;
  } catch {}
  selectTab(initial, { persist: false });
  syncHeaderSubtitle();
  window.addEventListener('cweb:settings-nav-sync', syncHeaderSubtitle);

  window.__cwebSelectSettingsTab = (tabId) => selectTab(tabId, { persist: true });
}

initSettingsNav();

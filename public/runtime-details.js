const ENGINE_META = {
  codex: { name: 'Codex', vendor: 'OpenAI', icon: 'codex.svg' },
  agy: { name: 'AGY', vendor: 'Antigravity', icon: 'antigravity.svg' },
  dsh: { name: 'DeepSeek Harness', vendor: 'DeepSeek', icon: 'deepseek.svg' },
};
const FALLBACK_ENGINE_IDS = ['codex', 'agy', 'dsh'];

export function installRuntimeDetails({ document, api, getScope }) {
  const byId = id => document.getElementById(id);
  const details = byId('settingsEnvironment'), list = byId('settingsRuntime');
  const feedback = byId('runtimeDetailsStatus'), retry = byId('retryRuntimeDetails');
  const workspace = byId('settingsWorkspace'), hostSummary = byId('runtimeHostSummary');
  const text = (zh, en) => document.documentElement.lang.startsWith('en') ? en : zh;
  let serial = 0, busy = false, records = null, hostName = '', failure = false;
  const scopeKey = () => JSON.stringify(getScope?.() || {});
  let currentScope = scopeKey();
  const visible = () => details.open && !byId('appSettingsModal').classList.contains('hidden');

  function render() {
    list.replaceChildren();
    const items = Array.isArray(records) && records.length
      ? records
      : FALLBACK_ENGINE_IDS.map(id => ({ id }));
    for (const record of items) {
      const id = String(record?.id || '');
      if (!id) continue;
      const meta = ENGINE_META[id] || { name: record.label || id, vendor: '', icon: 'codex.svg' };
      const row = document.createElement('li'); row.className = 'runtime-engine'; row.dataset.engine = id;
      const image = document.createElement('img'); image.src = `/platform-icons/${meta.icon}`; image.alt = ''; image.width = 24; image.height = 24;
      const identity = document.createElement('div'); identity.className = 'runtime-engine-identity';
      const label = document.createElement('strong'); label.textContent = meta.name || record.label || id;
      const subtitle = document.createElement('span'); subtitle.textContent = meta.vendor || id;
      identity.append(label, subtitle);
      const version = document.createElement('span'); version.className = 'runtime-engine-version';
      row.dataset.status = busy ? 'loading' : record?.status || 'unknown';
      version.textContent = busy ? '—' : record?.status === 'available' ? record.version
        : record?.status === 'disabled' ? text('未启用', 'Disabled')
        : record?.status === 'not_installed' ? text('未检测到', 'Not detected')
        : record?.reason === 'timeout' ? text('读取超时', 'Timed out')
        : record?.status === 'unavailable' || failure ? text('读取失败', 'Unavailable') : '—';
      if (record?.checkedAt) version.title = text('读取时间：', 'Checked: ') + new Date(record.checkedAt).toLocaleString(document.documentElement.lang);
      row.append(image, identity, version); list.append(row);
    }
    if (hostSummary) {
      if (Array.isArray(records) && records.length) {
        const readyCount = records.filter(item => item?.status === 'available').length;
        const summary = text(`${readyCount}/${records.length} 就绪`, `${readyCount}/${records.length} ready`);
        hostSummary.textContent = hostName ? `${hostName} · ${summary}` : summary;
      } else {
        hostSummary.textContent = hostName || text('当前主机', 'Current host');
      }
    }
    list.setAttribute('aria-busy', String(busy));
    list.setAttribute('aria-label', text('平台版本', 'CLI versions'));
    retry.hidden = !failure && !records?.some(item => item.status === 'unavailable');
    retry.disabled = busy;
    feedback.textContent = busy ? text('正在读取版本…', 'Reading versions…')
      : failure ? text('暂时无法读取，请重试。', 'Could not load runtime details. Please retry.')
      : records ? text('版本来自各平台原生命令行。', 'Versions reported by each native CLI.')
      : text('展开后读取当前主机版本。', 'Open to read versions on this host.');
  }

  async function load() {
    if (!visible() || busy) return;
    const request = ++serial, scope = scopeKey();
    records = null; failure = false; busy = true; render();
    try {
      const result = await api('/api/runtime-details');
      if (request !== serial || scope !== scopeKey()) return;
      if (!Array.isArray(result?.engines) || !result.engines.length) throw new Error('Invalid runtime details');
      records = result.engines;
      hostName = String(result.host || '').trim();
      workspace.textContent = result.workspace || '—';
    } catch {
      if (request === serial && scope === scopeKey()) failure = true;
    } finally {
      if (request === serial) { busy = false; render(); }
    }
  }
  function close() { ++serial; busy = false; }
  function setContext(meta) {
    const scope = scopeKey();
    if (scope !== currentScope) { close(); records = null; hostName = ''; failure = false; currentScope = scope; }
    workspace.textContent = meta?.project?.path || meta?.workspace || '—';
    render(); if (visible()) void load();
  }
  details.addEventListener('toggle', () => { if (visible()) void load(); else close(); });
  retry.addEventListener('click', () => void load());
  render();
  return { open: load, close, setContext, render };
}

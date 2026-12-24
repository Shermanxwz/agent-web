// MemoryBridge model routing settings inside Models & Compaction.
// Reuses Custom Providers credentials; secrets are never returned to the browser.
const byId = (id) => document.getElementById(id);
const t = (zh, en) => (document.documentElement.lang.startsWith('en') ? en : zh);
const bridge = () => window.__cwebAppBridge;

let snapshot = null;
let busy = false;
let loadSeq = 0;

function formatInt(n) {
  const value = Number(n);
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}

function setFeedback(text, kind = '') {
  const el = byId('mbRoutingFeedback');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-error', kind === 'error');
  el.classList.toggle('is-ok', kind === 'ok');
}

function setBusy(nextBusy) {
  busy = nextBusy;
  for (const id of ['mbDailyPrimary', 'mbFallbackModel', 'mbRoutingTestBtn', 'mbRoutingSaveBtn']) {
    const el = byId(id);
    if (el) el.disabled = nextBusy;
  }
}

function fillSelect(select, options, selectedValue) {
  if (!select) return;
  const list = Array.isArray(options) ? options : [];
  select.replaceChildren();
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = String(item.value ?? '');
    opt.textContent = String(item.label || item.value || '');
    select.append(opt);
  }
  const wanted = String(selectedValue ?? '');
  if (!list.some((o) => String(o.value ?? '') === wanted)) {
    const extra = document.createElement('option');
    extra.value = wanted;
    extra.textContent = wanted || t('默认', 'Default');
    select.prepend(extra);
  }
  select.value = wanted;
}

function renderStatus(status) {
  const pill = byId('mbRoutingStatusSummary');
  if (!pill) return;
  const lastRun = status?.lastRun || null;
  const totalPoints = status?.totalPoints;
  const parts = [];
  pill.classList.remove('is-on', 'is-error', 'is-dirty');
  if (lastRun) {
    parts.push(lastRun.ok ? t('上次作业：成功', 'Last job: OK') : t('上次作业：失败', 'Last job: Failed'));
    parts.push(t(`新增 ${formatInt(lastRun.added)} 条`, `+${formatInt(lastRun.added)} added`));
    pill.classList.add(lastRun.ok ? 'is-on' : 'is-error');
  } else {
    parts.push(t('上次作业：暂无记录', 'Last job: none'));
  }
  if (Number.isFinite(Number(totalPoints))) {
    parts.push(t(`总计 ${formatInt(totalPoints)} 条记忆`, `${formatInt(totalPoints)} total`));
  }
  pill.textContent = parts.join(' · ');
  pill.title = lastRun?.finishedAt
    ? `${t('完成时间', 'Finished')}: ${new Date(lastRun.finishedAt).toLocaleString()}`
    : '';
}

function render() {
  const section = byId('memoryBridgeRoutingSection');
  if (!section || !snapshot) return;
  section.hidden = snapshot.configured === false;
  if (snapshot.configured === false) return;

  const { routing = {}, options = {}, status = {} } = snapshot;
  fillSelect(byId('mbDailyPrimary'), options.dailyPrimary, routing.dailyPrimary);
  fillSelect(byId('mbFallbackModel'), options.fallbackModel, routing.fallbackModel);

  const embed = byId('mbEmbeddingModel');
  if (embed) {
    const model = routing.embeddingModel || 'qwen3-embedding:0.6b';
    embed.textContent = t(`${model} · 本地 0 token`, `${model} · local 0-token`);
  }
  renderStatus(status);
}

async function callApi(body = null) {
  const api = bridge()?.api;
  if (!api) throw new Error(t('页面尚未就绪', 'Page is not ready'));
  return api('/api/memorybridge-routing', body
    ? { method: 'POST', body: JSON.stringify(body), timeoutMs: 35_000 }
    : { timeoutMs: 15_000 });
}

async function load({ silent = false } = {}) {
  if (busy) return;
  if (bridge()?.getState?.()?.meta?.plugins?.memory !== true) {
    snapshot = null;
    const section = byId('memoryBridgeRoutingSection');
    if (section) section.hidden = true;
    return;
  }
  const seq = ++loadSeq;
  try {
    const data = await callApi();
    if (seq !== loadSeq) return;
    snapshot = data;
    render();
    if (!silent) setFeedback('');
  } catch (err) {
    if (seq !== loadSeq) return;
    if (!snapshot) {
      const pill = byId('mbRoutingStatusSummary');
      if (pill) {
        pill.classList.remove('is-on', 'is-dirty');
        pill.classList.add('is-error');
        pill.textContent = t('读取失败 · 点此重试', 'Load failed · retry');
      }
      setFeedback(err?.message || t('读取 MemoryBridge 路由失败', 'Failed to load MemoryBridge routing'), 'error');
    } else if (!silent) {
      setFeedback(err?.message || t('读取 MemoryBridge 路由失败', 'Failed to load MemoryBridge routing'), 'error');
    }
  }
}

function readFormSelection() {
  return {
    dailyPrimary: byId('mbDailyPrimary')?.value ?? '',
    fallbackModel: byId('mbFallbackModel')?.value ?? '',
  };
}

async function handleSave(event) {
  event.preventDefault();
  if (busy) return;
  if (!snapshot) {
    await load();
    if (!snapshot) return;
  }
  setBusy(true);
  setFeedback(t('保存中…', 'Saving…'));
  try {
    const data = await callApi({ action: 'save', ...readFormSelection() });
    snapshot = data;
    render();
    setFeedback(t('已保存路由并同步密钥。', 'Saved routing and synced key.'), 'ok');
  } catch (err) {
    setFeedback(err?.message || t('保存失败', 'Save failed'), 'error');
  } finally {
    setBusy(false);
  }
}

async function handleTest() {
  if (busy) return;
  if (!snapshot) {
    await load();
    if (!snapshot) return;
  }
  setBusy(true);
  setFeedback(t('正在测试连通性…', 'Testing connectivity…'));
  try {
    const res = await callApi({ action: 'test', ...readFormSelection() });
    const checks = Array.isArray(res?.checks) ? res.checks : [];
    const lines = checks.map((c) => {
      const ms = Number(c.latencyMs) > 0 ? ` (${c.latencyMs}ms)` : '';
      const name = c.providerName ? `${c.providerName} · ${c.model}` : c.model;
      return `${c.role}：${c.ok ? t('成功', 'OK') : t('失败', 'Failed')}${ms} · ${name}${c.ok ? '' : ` — ${c.detail || ''}`}`;
    });
    setFeedback(lines.join(' ｜ ') || (res?.ok ? t('连通正常', 'Connected') : t('连通失败', 'Failed')), res?.ok ? 'ok' : 'error');
  } catch (err) {
    setFeedback(err?.message || t('测试失败', 'Test failed'), 'error');
  } finally {
    setBusy(false);
  }
}

byId('memoryBridgeRoutingForm')?.addEventListener('submit', handleSave);
byId('mbRoutingTestBtn')?.addEventListener('click', handleTest);
byId('mbRoutingStatusSummary')?.addEventListener('click', () => { if (!snapshot) void load(); });
byId('settingsNavModels')?.addEventListener('click', () => void load({ silent: true }));
window.addEventListener('cweb:custom-providers-updated', () => void load({ silent: true }));
window.addEventListener('cweb:app-ready', () => void load({ silent: true }));

const modal = byId('appSettingsModal');
if (modal) {
  new MutationObserver(() => {
    if (!modal.classList.contains('hidden')) void load({ silent: true });
  }).observe(modal, { attributes: true, attributeFilter: ['class'] });
}
new MutationObserver(() => {
  if (snapshot) render();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });

if (bridge()?.getState?.()?.meta) void load({ silent: true });

import { colabWindow, qwenColabMode } from './colab-runtime.js';
// Connections are managed in Models & Compaction. Keys never come back in a snapshot.
const byId = id => document.getElementById(id);
const t = (zh, en) => document.documentElement.lang.startsWith('en') ? en : zh;
const bridge = () => window.__cwebAppBridge;
const field = name => byId('customProvider' + name);
const expanded = new Set();
let snapshot, editingId, busy = false, loadId = 0;

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  chevron: [['path', { d: 'm6 9 6 6 6-6' }]],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
    ['path', { d: 'M21 3v6h-6' }],
  ],
  edit: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' }],
  ],
  trash: [
    ['path', { d: 'M3 6h18' }],
    ['path', { d: 'M8 6V4h8v2' }],
    ['path', { d: 'M19 6l-1 14H6L5 6' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'm20 20-3.5-3.5' }],
  ],
  sparkle: [['path', { d: 'M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2Z' }]],
  image: [
    ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2.5' }],
    ['circle', { cx: '9', cy: '9.5', r: '1.5' }],
    ['path', { d: 'm21 15-4.5-4.5L7 20' }],
  ],
  code: [
    ['path', { d: 'm8 8-4 4 4 4' }],
    ['path', { d: 'm16 8 4 4-4 4' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  chip: [
    ['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2.5' }],
    ['path', { d: 'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4' }],
  ],
  plug: [
    ['path', { d: 'M12 22v-5' }],
    ['path', { d: 'M9 8V2M15 8V2' }],
    ['path', { d: 'M18 8v5a6 6 0 0 1-12 0V8Z' }],
  ],
};

function icon(name, size = 14) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of ICONS[name] || []) {
    const child = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) child.setAttribute(k, v);
    svg.append(child);
  }
  return svg;
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== 'string') node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

function button(text, onclick, variant = 'subtle', extra = {}) {
  return el('button', { class: 'platform-auth-btn ' + variant, type: 'button', text, onclick, ...extra });
}

function iconAction(name, label, onclick, extraClass = '') {
  return el('button', {
    class: ('cp-icon-action ' + extraClass).trim(),
    type: 'button',
    'aria-label': label,
    title: label,
    onclick,
  }, [icon(name, 14)]);
}

function formatTokens(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1_000_000) {
    const binM = value / 1_048_576;
    if (Math.abs(binM - Math.round(binM)) < 0.01) return Math.round(binM) + 'M';
    const decM = value / 1_000_000;
    return (Number.isInteger(decM) ? decM : decM.toFixed(1).replace(/\.0$/, '')) + 'M';
  }
  if (value >= 1000) {
    if (value % 1024 === 0 && value >= 8192) return (value / 1024) + 'K';
    const k = value / 1000;
    return (k >= 100 || Number.isInteger(k) ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')) + 'K';
  }
  return String(value);
}

function providerTone(provider) {
  const key = String(provider.preset || provider.id || '').toLowerCase();
  if (provider.managed || key.includes('colab')) return { cls: 'is-colab', glyph: 'chip' };
  if (key.includes('deepseek')) return { cls: 'is-deepseek', text: 'DS' };
  if (key.includes('openai')) return { cls: 'is-openai', text: 'OA' };
  if (key.includes('anthropic') || key.includes('claude')) return { cls: 'is-anthropic', text: 'AN' };
  if (key.includes('google') || key.includes('gemini')) return { cls: 'is-google', text: 'G' };
  if (key.includes('openrouter')) return { cls: 'is-openrouter', text: 'OR' };
  if (key.includes('minimax')) return { cls: 'is-minimax', text: 'MM' };
  if (!provider.preset) return { cls: 'is-custom', glyph: 'plug' };
  const label = String(provider.name || provider.id || 'AI').trim();
  const letters = label.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '');
  const mono = /[\u4e00-\u9fff]/.test(letters[0] || '') ? letters.slice(0, 1) : letters.slice(0, 2).toUpperCase();
  return { cls: 'is-neutral', text: mono || 'AI' };
}

function providerAvatar(provider) {
  const tone = providerTone(provider);
  return el('div', { class: 'cp-avatar ' + tone.cls, 'aria-hidden': 'true' }, [
    tone.glyph ? icon(tone.glyph, 16) : el('span', { text: tone.text }),
  ]);
}

function compactUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  return text.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function feedback(message, error = false) {
  const node = field('Feedback');
  node.textContent = message || '';
  node.classList.toggle('is-error', Boolean(error && message));
}

function parseEfforts(text) {
  return String(text || '').split(/[\s,，]+/).map(v => v.trim().toLowerCase()).filter(Boolean);
}

async function call(body, query = '') {
  const api = bridge()?.api;
  if (!api) throw new Error(t('页面尚未就绪', 'Page is not ready'));
  return api('/api/custom-providers' + query, body ? { method: 'POST', body: JSON.stringify(body), timeoutMs: 60_000 } : {});
}

async function load() {
  if (busy) return;
  const request = ++loadId;
  try {
    const data = await call();
    if (request !== loadId) return;
    snapshot = data;
    render();
  } catch (error) { feedback(error.message, true); }
}

async function run(body, message) {
  if (busy) return false;
  busy = true;
  ++loadId;
  field('SaveBtn').disabled = true;
  field('Form').inert = true;
  field('List').inert = true;
  feedback(t('处理中…', 'Working…'));
  try {
    snapshot = await call(body);
    const saved = snapshot.providers.find(p => p.id === (body.id || body.provider?.id));
    if (body.action === 'save') {
      expanded.add(body.provider.id);
      closeForm();
    }
    if (saved?.source === 'catalog' && ['save', 'discover'].includes(body.action)) {
      feedback(t('提供商未开放模型列表。已使用本机 Harness 目录，密钥尚未验证。',
        'No listing endpoint. Using the local Harness catalog. The key is unverified.'));
    } else feedback(message);
    render();
    window.dispatchEvent(new CustomEvent('cweb:custom-providers-updated'));
    try { await bridge()?.reloadModels?.(); } catch {}
    return true;
  } catch (error) {
    feedback(error.message, true);
    return false;
  } finally {
    busy = false;
    field('SaveBtn').disabled = false;
    field('Form').inert = false;
    field('List').inert = false;
  }
}

function nextId(vendor) {
  const base = vendor.replaceAll('-', '_').slice(0, 28);
  const used = id => snapshot?.providers?.some(p => p.id === id);
  if (!used(base)) return base;
  for (let n = 2; ; n++) if (!used(base + '_' + n)) return base + '_' + n;
}

function renderRouteBar(preset) {
  const route = field('Route');
  route.hidden = !preset;
  route.replaceChildren();
  if (!preset) return;
  const protocols = (preset.protocols && preset.protocols.length ? preset.protocols : [preset.apiFormat]).filter(Boolean);
  route.append(
    el('code', { class: 'cp-route-url', text: preset.baseUrl }),
    el('span', { class: 'cp-route-protos' }, protocols.map(p => el('span', { class: 'cp-route-pill', text: p }))),
  );
}

const FORMAT_LABELS = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Generative AI',
};

function syncCustomFormatOptions() {
  const select = field('Format');
  const formats = Array.isArray(snapshot?.customFormats) && snapshot.customFormats.length ? snapshot.customFormats : null;
  if (!select || !formats) return;
  const current = select.value;
  select.replaceChildren(...formats.map(id => new Option(FORMAT_LABELS[id] || id, id)));
  if (formats.includes(current)) select.value = current;
}

function configureForm(provider) {
  syncCustomFormatOptions();
  const preset = snapshot?.presets?.find(p => p.id === field('Preset').value);
  for (const row of field('Form').querySelectorAll('[data-custom]')) {
    row.hidden = Boolean(preset);
    row.querySelector('select,input').disabled = Boolean(preset);
  }
  renderRouteBar(preset);
  field('Id').value = provider?.id || nextId(preset?.id || 'custom');
  field('Id').readOnly = Boolean(provider);
  field('Name').value = provider?.name || '';
  const baseName = preset?.name || t('自定义接口', 'Custom endpoint');
  const ordinal = field('Id').value.match(/_(\d+)$/)?.[1];
  field('Name').placeholder = ordinal ? baseName + ' ' + ordinal : baseName;
  field('Manual').value = provider?.source === 'manual' ? provider.models.map(m => m.id).join(', ') : '';
  field('BaseUrl').value = provider?.baseUrl || '';
  field('Format').value = provider?.apiFormat || 'openai-completions';
  field('Efforts').value = (provider?.defaultEfforts || []).join(',');
  const key = field('Key');
  key.value = '';
  key.required = !provider?.hasApiKey;
  key.placeholder = provider?.hasApiKey
    ? t(`已保存 ${provider.apiKeyHint}，留空则不修改`, `Saved ${provider.apiKeyHint}. Leave empty to keep.`)
    : t('粘贴 API Key', 'Paste an API key');
}

function openForm(provider = null) {
  if (busy || !snapshot) return;
  feedback('');
  editingId = provider?.id || null;
  const titleNode = field('FormTitle');
  if (titleNode) {
    titleNode.textContent = provider
      ? t(`编辑 ${provider.name}`, `Edit ${provider.name}`)
      : t('添加直连提供商', 'Add direct provider');
  }
  const presets = (snapshot.presets || []).filter(p => p.id !== 'deepseek' || editingId === p.id || !snapshot.providers.some(v => v.id === p.id));
  const picker = field('Preset');
  picker.replaceChildren(...presets.map(p => new Option(p.name || p.id, p.id)), new Option(t('自定义兼容接口', 'Custom endpoint'), ''));
  picker.disabled = Boolean(provider);
  picker.value = provider ? provider.preset || '' : presets[0]?.id || '';
  configureForm(provider);
  field('Form').hidden = false;
  field('AddBtn')?.classList.add('is-form-open');
  field('Form').scrollIntoView({ block: 'nearest' });
  (provider ? field('Key') : picker).focus();
}

function closeForm() {
  editingId = null;
  field('Form').hidden = true;
  field('AddBtn')?.classList.remove('is-form-open');
  field('Key').value = '';
}

async function copyJson(text, btn) {
  try {
    await navigator.clipboard?.writeText(text);
    const original = btn.textContent;
    btn.textContent = t('已复制', 'Copied');
    btn.classList.add('is-copied');
    window.setTimeout(() => {
      btn.textContent = original;
      btn.classList.remove('is-copied');
    }, 1500);
  } catch {}
}

async function toggleMetadata(provider, model, node, trigger) {
  node.hidden = !node.hidden;
  const isOpen = !node.hidden;
  trigger.setAttribute('aria-expanded', String(isOpen));
  trigger.classList.toggle('is-open', isOpen);
  if (!isOpen || node.childElementCount) return;
  node.replaceChildren(el('div', { class: 'cp-detail-loading', text: t('正在读取元数据…', 'Loading metadata…') }));
  try {
    const query = new URLSearchParams({ id: provider.id, model: model.id });
    const data = await call(null, '?' + query);
    node.replaceChildren();
    for (const [key, title] of [['upstream', t('上游原始字段', 'Upstream metadata')], ['catalog', t('Harness 内置目录', 'Harness catalog')]]) {
      if (data[key] == null) continue;
      const pretty = JSON.stringify(data[key], null, 2);
      const copyBtn = el('button', {
        class: 'cp-detail-copy',
        type: 'button',
        text: t('复制 JSON', 'Copy JSON'),
        onclick: e => void copyJson(pretty, e.currentTarget),
      });
      node.append(el('div', { class: 'cp-detail-block' }, [
        el('div', { class: 'cp-detail-head' }, [el('strong', { text: title }), copyBtn]),
        el('pre', { text: pretty }),
      ]));
    }
    if (!node.childElementCount) node.append(el('div', { class: 'cp-detail-loading', text: t('未返回模型详情', 'No model details') }));
  } catch (error) {
    node.replaceChildren(el('div', { class: 'cp-detail-loading is-error', text: error.message }));
  }
}

function specChip(text, extraClass = '', title = '', glyph = '') {
  return el('span', { class: ('cp-chip ' + extraClass).trim(), title: title || undefined }, [
    glyph ? icon(glyph, 11) : null,
    el('span', { text }),
  ]);
}

window.addEventListener('cweb:colab-updated', event => {
  const status = event.detail?.data;
  if (!status?.state) return;
  for (const chip of document.querySelectorAll('[data-colab-context]')) {
    const actual = colabWindow(status, chip.dataset.colabContext);
    if (!actual && status.mode === chip.dataset.colabContext && ['running', 'booting'].includes(status.state)) {
      chip.querySelector('span').textContent = t('窗口待确认', 'Checking context');
      chip.title = '';
      continue;
    }
    const target = Number(status.contextTargets?.[chip.dataset.colabContext] || chip.dataset.target);
    const size = formatTokens(actual || target);
    chip.querySelector('span').textContent = actual
      ? t(`${size} 上下文`, `${size} ctx`) : t(`目标 ${size}`, `Target ${size}`);
    chip.title = (actual || target).toLocaleString() + ' tokens';
  }
});

function modelRow(provider, model, patch, onDirty) {
  const row = el('div', { class: 'custom-provider-model' + (patch.enabled ? '' : ' is-off'), 'data-model-id': model.id });
  const enabled = el('input', {
    type: 'checkbox',
    checked: patch.enabled,
    'aria-label': model.id,
    onchange: e => {
      patch.enabled = e.target.checked;
      row.classList.toggle('is-off', !patch.enabled);
      onDirty();
    },
  });
  const toggleSwitch = el('label', { class: 'cp-switch', title: patch.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled') }, [
    enabled,
    el('span', { class: 'cp-switch-track', 'aria-hidden': 'true' }),
  ]);

  const hasFriendlyName = Boolean(model.displayName && model.displayName !== model.id);
  const titleLine = el('div', { class: 'custom-provider-model-name' }, [
    el('span', { class: 'cp-model-title' + (hasFriendlyName ? '' : ' is-mono'), text: hasFriendlyName ? model.displayName : model.id }),
    hasFriendlyName ? el('code', { class: 'cp-model-slug', text: model.id }) : null,
    model.nonChat ? specChip(t('非对话', 'Non-chat'), 'is-muted') : null,
  ]);

  const chips = [];
  if (model.contextWindow) {
    const shortCtx = formatTokens(model.contextWindow);
    const label = provider.preset === 'colab' && !model.runtimeContextWindow
      ? t(`目标 ${shortCtx}`, `Target ${shortCtx}`) : t(`${shortCtx} 上下文`, `${shortCtx} ctx`);
    const chip = specChip(label, '', `${model.contextWindow.toLocaleString()} tokens`);
    if (provider.preset === 'colab') {
      chip.dataset.colabContext = qwenColabMode(model.id) || '';
      chip.dataset.target = String(model.targetContextWindow || model.contextWindow);
    }
    chips.push(chip);
  }
  if (model.localOutputCap) {
    const capShort = formatTokens(model.localOutputCap);
    chips.push(specChip(
      t(`本机上限 ${capShort}`, `Local cap ${capShort}`),
      '',
      t(`本机输出上限 ${model.localOutputCap.toLocaleString()} tokens`, `Local output cap ${model.localOutputCap.toLocaleString()} tokens`),
    ));
  } else if (model.maxOutputTokens) {
    const shortOut = formatTokens(model.maxOutputTokens);
    chips.push(specChip(t(`${shortOut} 输出`, `${shortOut} out`), '', `${model.maxOutputTokens.toLocaleString()} tokens`));
  }
  if (model.image) {
    chips.push(specChip(t('图片', 'Vision'), 'is-vision', t('支持图片输入', 'Supports image input'), 'image'));
  }

  const efforts = (patch.efforts || model.efforts || []).join(',');
  const sourceLabels = { upstream: t('来源：上游声明', 'Source: Upstream'), manual: t('来源：手动', 'Source: Manual'), catalog: t('来源：Harness 目录', 'Source: Harness catalog'), default: t('来源：默认', 'Source: Default') };
  if (provider.preset && efforts) {
    chips.push(specChip(efforts.split(',').join(' · '), 'is-effort', sourceLabels[model.effortSource] || '', 'sparkle'));
  }
  const proto = model.protocol || provider.apiFormat;
  if (proto) {
    chips.push(specChip(proto, 'is-proto'));
  }

  const info = el('div', { class: 'custom-provider-detail', hidden: true });
  const details = el('button', {
    class: 'platform-auth-btn subtle cp-detail-btn',
    type: 'button',
    'aria-expanded': 'false',
    onclick: e => void toggleMetadata(provider, model, info, e.currentTarget),
  }, [icon('code', 12), el('span', { text: t('详情', 'Details') })]);

  const effortInput = !provider.preset
    ? el('input', {
        class: 'cp-effort-input',
        type: 'text',
        value: efforts,
        placeholder: t('思考强度 (如 low,high)', 'Efforts (e.g. low,high)'),
        spellcheck: 'false',
        'aria-label': t('思考强度', 'Reasoning efforts'),
        oninput: e => {
          patch.efforts = parseEfforts(e.target.value);
          onDirty();
        },
      })
    : null;

  const lead = el('div', { class: 'cp-model-lead' }, [
    toggleSwitch,
    el('div', { class: 'custom-provider-model-info' }, [
      titleLine,
      chips.length ? el('div', { class: 'cp-model-specs' }, chips) : null,
    ]),
  ]);
  row.append(...[lead, effortInput, details, info].filter(Boolean));
  return row;
}

function modelList(provider) {
  const models = provider.models || [];
  const list = el('div', { class: 'custom-provider-models' });
  if (!models.length) {
    list.append(el('div', { class: 'cp-empty-models', text: t('还没有发现模型，请点击刷新模型列表。', 'No models yet. Try refreshing the list.') }));
    return list;
  }
  const drafts = new Map(models.map(m => [m.id, { id: m.id, enabled: m.enabled !== false }]));
  const rows = el('div', { class: 'custom-provider-rows' + (models.length > 6 ? ' is-scrollable' : '') });
  const more = button(t('显示更多', 'Show more'), () => show(false), 'subtle cp-more-btn');
  const filter = el('input', {
    type: 'search',
    placeholder: t(`搜索 ${models.length} 个模型…`, `Search ${models.length} models…`),
    'aria-label': t('搜索模型', 'Search models'),
    oninput: () => show(),
  });
  const searchWrap = el('div', { class: 'cp-search-wrap' }, [icon('search', 14), filter]);

  const computeChanges = () => models
    .map(m => drafts.get(m.id))
    .filter((patch, i) => patch.enabled !== (models[i].enabled !== false) || patch.efforts);

  const save = button(t('保存模型', 'Save models'), () => {
    void run({ action: 'models', id: provider.id, models: computeChanges() }, t('模型设置已保存。', 'Models saved.'));
  }, 'primary cp-save-btn');

  const syncDirty = () => {
    const dirty = computeChanges().length > 0;
    save.classList.toggle('is-dirty', dirty);
  };

  let matches = models, shown = 0;
  function show(reset = true) {
    if (reset) {
      const q = filter.value.trim().toLowerCase();
      matches = models.filter(m => !q || [m.id, m.displayName, m.protocol].join(' ').toLowerCase().includes(q));
      rows.replaceChildren();
      shown = 0;
      if (!matches.length) rows.append(el('div', { class: 'cp-empty-models', text: t('没有匹配的模型', 'No matching models') }));
    }
    const page = matches.slice(shown, shown + 75);
    rows.append(...page.map(m => modelRow(provider, m, drafts.get(m.id), syncDirty)));
    shown += page.length;
    more.hidden = shown >= matches.length;
  }

  function setVisible(on) {
    for (const model of matches) if (!on || !model.nonChat) drafts.get(model.id).enabled = on;
    syncDirty();
    show();
  }

  list.append(
    el('div', { class: 'custom-provider-tools' }, [
      searchWrap,
      el('div', { class: 'cp-tools-actions' }, [
        button(t('全选对话模型', 'Select chat models'), () => setVisible(true), 'subtle cp-tool-link'),
        button(t('清空选择', 'Clear selection'), () => setVisible(false), 'subtle cp-tool-link'),
        save,
      ]),
    ]),
    rows,
    more,
  );
  show();
  return list;
}

function providerCard(provider) {
  const models = provider.models || [];
  const active = models.filter(m => m.enabled !== false).length;
  const open = expanded.has(provider.id);
  const ready = !provider.unavailable && provider.hasApiKey !== false;
  const unverified = provider.source === 'catalog' || provider.source === 'manual';
  const statusBase = !ready
    ? t('请检查密钥或适配器', 'Check key or adapter')
    : t(`已启用 ${active} / ${models.length} 个模型`, `${active} / ${models.length} models enabled`);
  const sourceNote = provider.source === 'catalog'
    ? t('本机目录，密钥未验证', 'Local catalog, unverified')
    : provider.source === 'manual' ? t('手动填写，密钥未验证', 'Manual, unverified') : '';
  const statusCls = !ready ? 'is-error' : unverified ? 'is-pending' : active ? 'is-authed' : '';

  const toggle = el('button', {
    class: 'platform-auth-btn cp-toggle-btn' + (open ? ' is-open' : ''),
    type: 'button',
    'aria-expanded': String(open),
    onclick: () => {
      if (open) expanded.delete(provider.id); else expanded.add(provider.id);
      card.replaceWith(providerCard(provider));
    },
  }, [el('span', { text: open ? t('收起', 'Collapse') : t('模型', 'Models') }), icon('chevron', 13)]);

  const actions = [
    toggle,
    iconAction('refresh', t('刷新模型', 'Refresh models'),
      () => void run({ action: 'discover', id: provider.id }, t('已刷新模型。', 'Models refreshed.'))),
  ];
  if (!provider.managed) {
    if (!provider.unavailable) {
      actions.push(iconAction('edit', t('编辑', 'Edit'), () => openForm(provider)));
    }
    actions.push(iconAction('trash', t('删除', 'Delete'), async () => {
      if (!window.confirm(t(`删除提供商「${provider.name}」和对应的密钥？`, `Delete "${provider.name}" and its key?`))) return;
      if (await run({ action: 'delete', id: provider.id }, t('已删除。', 'Deleted.'))) {
        expanded.delete(provider.id);
        if (editingId === provider.id) closeForm();
      }
    }, 'is-danger'));
  }

  const tagText = provider.managed ? t('本机托管', 'Managed') : provider.preset ? t('官方直连', 'Direct') : t('兼容接口', 'Custom');
  const tagCls = provider.managed ? 'is-managed' : provider.preset ? 'is-direct' : 'is-custom';
  const endpointTitle = [provider.baseUrl, provider.apiFormat, provider.discoveredAt && new Date(provider.discoveredAt).toLocaleString()].filter(Boolean).join(' · ');

  const card = el('div', {
    class: 'platform-auth-card custom-provider-card' + (open ? ' is-expanded' : ''),
    'data-provider': provider.id,
  }, [
    el('div', { class: 'platform-auth-row cp-card-head' }, [
      el('div', { class: 'cp-card-identity' }, [
        providerAvatar(provider),
        el('div', { class: 'platform-auth-meta' }, [
          el('div', { class: 'platform-auth-title-line' }, [
            el('strong', { class: 'platform-auth-name', text: provider.name }),
            el('span', { class: 'platform-auth-tag ' + tagCls, text: tagText, title: provider.id }),
          ]),
          el('span', {
            class: ('platform-auth-status ' + statusCls).trim(),
            text: [statusBase, sourceNote].filter(Boolean).join(' · '),
          }),
          el('div', { class: 'cp-card-subline' }, [
            el('span', { class: 'cp-endpoint-text', text: compactUrl(provider.baseUrl), title: endpointTitle }),
            provider.apiKeyHint ? el('code', { class: 'cp-key-pill', text: provider.apiKeyHint }) : null,
          ]),
        ]),
      ]),
      el('div', { class: 'platform-auth-actions cp-card-actions' }, actions),
    ]),
    open && modelList(provider),
  ]);
  return card;
}

function render() {
  const list = field('List');
  const providers = snapshot?.providers || [];
  list.replaceChildren(...providers.map(providerCard));
  if (!providers.length) {
    list.append(el('div', { class: 'cp-empty-state' }, [
      el('strong', { text: t('尚未接入模型提供商', 'No providers connected yet') }),
      el('small', { text: t('点击右上角「添加」，填入 API Key 即可原生直连上游模型。', 'Click Add above and paste an API key to connect directly.') }),
    ]));
  }
  const hint = field('RunnerHint');
  hint.hidden = Boolean(snapshot?.runnerInstalled);
  hint.textContent = hint.hidden ? '' : t('服务器尚未安装 DeepSeek Harness CLI。', 'DeepSeek Harness CLI is not installed on the server.');
}

field('AddBtn')?.addEventListener('click', async () => {
  if (!snapshot) await load();
  if (!field('Form').hidden && !editingId) closeForm();
  else openForm();
});
field('Preset')?.addEventListener('change', () => configureForm(null));
field('CancelBtn')?.addEventListener('click', closeForm);
field('FormClose')?.addEventListener('click', closeForm);
field('Form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const preset = field('Preset').value;
  const id = editingId || field('Id').value.trim().toLowerCase();
  if (!editingId && snapshot.providers.some(p => p.id === id)) return feedback(t('该标识已存在，请修改标识。', 'This ID is in use.'), true);
  const provider = { id, preset, name: field('Name').value.trim() || field('Name').placeholder };
  if (!preset) Object.assign(provider, {
    baseUrl: field('BaseUrl').value.trim(),
    apiFormat: field('Format').value,
    defaultEfforts: parseEfforts(field('Efforts').value),
  });
  if (!preset && field('Manual').value.trim()) provider.modelIds = field('Manual').value.trim().split(/[\s,，]+/).filter(Boolean);
  const key = field('Key').value.trim();
  field('Key').value = '';
  if (key) provider.apiKey = key;
  await run({ action: 'save', provider, create: !editingId },
    provider.modelIds ? t('已保存指定的模型 ID。', 'Saved the specified model IDs.') : t('已保存并读取模型。', 'Saved and loaded models.'));
});
byId('refreshPlatformAuth')?.addEventListener('click', () => void load());
window.addEventListener('cweb:app-ready', () => void load());
if (bridge()?.getState?.()?.meta) void load();

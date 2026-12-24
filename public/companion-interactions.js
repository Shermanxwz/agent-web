import { companions } from './companion-identity.js';
import { bindCompanionTakeover } from './companion-review.js';
import { renderMarkdown } from './markdown-render.js';

function node(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function externalUrl(url) {
  try {
    const target = new URL(url);
    if (['https:', 'http:'].includes(target.protocol)) return target.href;
  } catch {}
  return '';
}

function normalizeInteraction(item) {
  const choices = item.actions?.length ? item.actions : item.buttons;
  return {
    id: String(item.interactionId || item.id || ''),
    kind: item.kind || 'approval',
    title: item.title || '',
    body: item.body || item.description || item.prompt || '',
    url: externalUrl(item.url),
    actions: (Array.isArray(choices) ? choices : [])
      .filter(action => action && (action.label || action.id))
      .map(action => ({
        id: String(action.id || ''),
        label: String(action.label || action.id),
        description: action.description || '',
        tone: action.style || action.tone || '',
      })),
  };
}

function buildCard({ provider, item, viewerUrl, tr, choose }) {
  const { name, avatar } = companions[provider];
  const heading = item.kind === 'takeover' ? tr('人工接管', 'Takeover')
    : ['approval', 'confirm'].includes(item.kind) ? tr('审批确认', 'Approval') : tr('快捷选择', 'Action');
  const card = node('section', 'companion-interaction-card');
  card.dataset.interactionId = item.id;
  card.dataset.interactionKind = item.kind;
  card.dataset.companion = provider;
  card.setAttribute('aria-label', [name, heading, item.title].filter(Boolean).join(' · '));

  const head = node('div', 'companion-interaction-head');
  const image = node('img', 'companion-interaction-avatar');
  image.src = avatar;
  image.alt = '';
  const title = node('div', 'companion-interaction-copy');
  title.append(node('span', 'companion-interaction-kind', name + ' · ' + heading));
  if (item.title) title.append(node('strong', 'companion-interaction-title', item.title));
  head.append(image, title);
  card.append(head);

  if (item.body) {
    const body = node('div', 'companion-interaction-body');
    body.append(renderMarkdown(item.body, { lang: tr('zh', 'en') }));
    card.append(body);
  }

  const actions = node('div', 'approval-actions companion-interaction-actions');
  const target = item.url || (item.kind === 'takeover' && externalUrl(viewerUrl));
  if (target) {
    const link = node('a', 'companion-interaction-button link',
      item.kind === 'takeover' ? tr('打开页面接管', 'Open for takeover') : tr('查看链接', 'Open link'));
    link.href = target;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = target;
    bindCompanionTakeover(link, provider, item, viewerUrl, tr);
    actions.append(link);
  }

  if (item.actions.length) {
    const note = node('input', 'companion-interaction-note');
    note.type = 'text';
    note.placeholder = tr('补充说明（可选）', 'Optional note');
    note.setAttribute('aria-label', name + ' · ' + note.placeholder);
    card.append(note);
    for (const action of item.actions) {
      const ambiguous = item.actions.some(other => other !== action && other.label === action.label);
      const detail = ambiguous && (action.description || action.id);
      const button = node('button', 'companion-interaction-button', detail ? action.label + ' · ' + detail : action.label);
      button.type = 'button';
      button.dataset.actionId = action.id;
      if (action.description) button.title = action.description;
      if (['primary', 'danger'].includes(action.tone)) button.classList.add(action.tone);
      button.addEventListener('click', () => choose(action, note.value.trim()));
      actions.append(button);
    }
  }
  if (actions.childElementCount) card.append(actions);
  return card;
}

// Each host owns its controls. Repeated live snapshots must not reset a note,
// interrupt composition or re-enable a submitted choice while delivery is pending.
export function createInteractionCards(tr, notify) {
  const records = new Map();

  function card({ provider, threadId, turnId, requestId, item, viewerUrl, onChoose }) {
    if (!Object.hasOwn(companions, provider)) return null;
    const model = normalizeInteraction(item);
    const key = JSON.stringify([provider, threadId, turnId, requestId, model.id]);
    const version = JSON.stringify([model, viewerUrl, tr('zh', 'en')]);
    const current = records.get(key);
    if (current && (current.version === version || current.busy)) return current.element;

    const record = { version, busy: false };
    async function choose(action, note) {
      if (record.busy || records.get(key) !== record || !record.element.isConnected) return;
      const el = record.element;
      const controls = el.querySelectorAll('button, input');
      record.busy = true;
      el.setAttribute('aria-busy', 'true');
      controls.forEach(control => { control.disabled = true; });
      try {
        await onChoose({
          interaction_id: model.id,
          action_id: action.id,
          label: action.label,
          note,
          thread_id: threadId,
          ...(turnId ? { turn_id: turnId } : {}),
        });
      } catch (err) {
        notify(err.message || tr('提交失败', 'Failed to respond'), 'error');
        controls.forEach(control => { control.disabled = false; });
      } finally {
        record.busy = false;
        el.removeAttribute('aria-busy');
        if (!el.isConnected) records.delete(key);
      }
    }
    record.element = buildCard({ provider, item: model, viewerUrl, tr, choose });
    const note = record.element.querySelector('input');
    if (note && current) note.value = current.element.querySelector('input')?.value || '';
    records.set(key, record);
    return record.element;
  }

  // The slot also hosts non-companion requests. Remove obsolete siblings first
  // so an unchanged focused input need not be removed and mounted again.
  function sync(tray, entries) {
    const nodes = entries.filter(Boolean);
    const visible = new Set(nodes);
    for (const [key, record] of records) {
      if (!record.busy && !visible.has(record.element)) records.delete(key);
    }
    for (const child of [...tray.children]) {
      if (!visible.has(child)) child.remove();
    }
    nodes.forEach((el, index) => {
      if (tray.children[index] !== el) tray.insertBefore(el, tray.children[index] || null);
    });
  }

  return { card, sync };
}

export function createInteractionTray({ tray, provider, apiJson, tr, notify, viewerUrl, onResolved }) {
  const cards = createInteractionCards(tr, notify);
  let latestItems;
  return function render(items, threadId) {
    if (!tray) return;
    latestItems = items;
    const nodes = items
      .filter(item => (!item.status || item.status === 'pending') && (item.thread_id || 'main') === threadId)
      .map(item => cards.card({
        provider, threadId, turnId: item.turn_id, item, viewerUrl,
        async onChoose(choice) {
          const result = await apiJson('/api/' + provider + '/interact', {
            method: 'POST', body: JSON.stringify({ ...choice, action_label: choice.label }),
          });
          if (result.ok === false) throw new Error(result.error);
          // While delivery is pending the stream may have replaced this snapshot.
          const current = latestItems.find(row => String(row.id) === choice.interaction_id &&
            (row.thread_id || 'main') === choice.thread_id && (row.turn_id || '') === (choice.turn_id || ''));
          if (current) {
            current.status = 'resolved';
            current.resolution = result.interaction?.resolution || choice;
          }
          onResolved(result, choice);
          const name = companions[provider].name;
          notify(tr('已发送「' + choice.label + '」给 ' + name, 'Sent “' + choice.label + '” to ' + name));
        },
      }));
    cards.sync(tray, nodes);
    tray.hidden = !nodes.length;
    tray.classList.toggle('hidden', tray.hidden);
  };
}

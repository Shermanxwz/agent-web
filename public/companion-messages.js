import { companions } from './companion-identity.js';
import { companionReplyMarkdown, companionResultUrl } from './companion-content.js';
import { renderMarkdown, captureOpenCodeBlockIndices } from './markdown-render.js';
import { appendProgress, stoppedDraftLabel } from './companion-queue.js';
import { bindCompanionTakeover } from './companion-review.js';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function externalLink(prefix, href, label) {
  const a = element('a', prefix + '-link-pill', label);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

// Personal topics reference uploaded objects. Worker threads keep their
// own authenticated file gallery, including local file and history permissions.
export function appendCompanionUser(row, msg, { provider, prefix, tr }) {
  if (msg.origin === 'mcp_worker') {
    const text = msg.sender ? tr(`AI 协作 · ${msg.sender}`, `AI Collab · ${msg.sender}`) : tr('AI 协作任务', 'AI Collab');
    row.append(element('div', prefix + '-worker-badge', text));
  }
  const bubble = element('div', 'message-bubble');
  if (msg.content) bubble.append(element('div', '', msg.content));
  const thumbs = element('div', prefix + '-user-thumbs');
  const files = element('div', prefix + '-links-row');
  for (const item of msg.attachments || []) {
    const base = '/api/' + provider + '/media/';
    const name = item.stored_name || item.name;
    const url = item.url?.startsWith(base) ? item.url : name ? base + encodeURIComponent(name) : '';
    if (!url) continue;
    if (item.is_image || /^image\//i.test(item.mime)) {
      const img = element('img');
      img.src = url;
      img.alt = item.name || '';
      img.loading = 'lazy';
      img.setAttribute('data-' + prefix + '-zoom', url);
      img.setAttribute('data-' + prefix + '-name', item.name || name || '');
      thumbs.append(img);
    } else files.append(externalLink(prefix, url, '📎 ' + (item.name || name)));
  }
  if (thumbs.childElementCount) bubble.append(thumbs);
  if (files.childElementCount) bubble.append(files);
  row.append(bubble);
}

export function setReplyWaiting(row, waiting, tr) {
  const pill = row.querySelector('.companion-stream-pill');
  if (!pill || !row.classList.contains('is-streaming')) return;
  pill.textContent = waiting ? stoppedDraftLabel({ turn_status: 'awaiting_reply' }, tr) : tr('实时输出中…', 'Streaming…');
  pill.classList.toggle('is-live', !waiting);
}

// Both transport adapters supply one message. Only the surrounding timeline,
// copy handling, media viewer and delivery callback belong to the host.
export function renderCompanionReply(row, msg, {
  provider, prefix = 'dots', displayName, avatarSrc = '', tr, lang, cloudBrowserUrl, onFollowup,
  sentAt, updatedAt, waiting, mediaGrid, copyActions, markdownOptions,
}) {
  const personal = !copyActions;
  const info = companions[provider];
  const proactive = Boolean(msg.proactive || msg.turn_id?.startsWith('proactive_'));
  row.dataset.companion = provider;
  row.classList.toggle('is-proactive', proactive);
  row.classList.toggle('is-streaming', Boolean(msg.streaming));
  const head = element('div', prefix + '-agent-head');
  if (!personal) head.classList.add('message-label', 'companion-agent-label');
  const img = element('img');
  img.src = avatarSrc || info.avatar;
  img.alt = '';
  if (provider === 'gemini') img.className = 'gemini-agent-avatar';
  head.append(img, element('span', '', displayName || info.name));
  if (proactive) {
    const source = String(msg.source_label || msg.source || '').trim();
    head.append(element('span', prefix + '-proactive-badge', [tr('主动提醒', 'Proactive'), source].filter(Boolean).join(' · ')));
  }
  const status = stoppedDraftLabel(msg, tr) || (msg.streaming
    ? waiting ? stoppedDraftLabel({ turn_status: 'awaiting_reply' }, tr) : tr('实时输出中…', 'Streaming…')
    : msg.final === false ? tr('回复草稿', 'Draft reply') : '');
  if (!personal && status) head.append(element('span', 'companion-stream-pill' + (msg.streaming && !waiting ? ' is-live' : ''), status));

  const body = element('div', 'message-body');
  if (!personal) body.dataset.streamTarget = 'agent';
  const previous = row.querySelector('.message-body');
  const openCodeBlocks = previous ? captureOpenCodeBlockIndices(previous) : undefined;
  const links = new Map();
  const media = [];
  const images = [];
  const seen = new Set();
  for (const entry of msg.media || []) {
    const url = companionResultUrl(entry?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (mediaGrid && entry.kind !== 'file' && !url.startsWith('/api/flow/outputs/')) images.push({ ...entry, url });
    else media.push({ ...entry, url });
  }
  for (const link of msg.links || []) {
    const url = companionResultUrl(link?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (url.startsWith('/api/flow/outputs/')) media.push({ url, alt: link.title || link.label });
    else links.set(url, link);
  }
  const content = companionReplyMarkdown({ content: msg.content, media });
  body.append(renderMarkdown(content, { lang, openCodeBlocks, streaming: Boolean(msg.streaming), ...markdownOptions }));
  row.replaceChildren(head, body);
  const grid = images.length && mediaGrid?.(images);
  if (grid) row.append(grid);
  const pills = element('div', prefix + '-links-row');
  for (const [url, link] of links) {
    const a = externalLink(prefix, url, '↗ ' + (link.title || link.label || url));
    bindCompanionTakeover(a, provider, link, cloudBrowserUrl, tr);
    pills.append(a);
  }
  if (pills.childElementCount) row.append(pills);

  const followups = element('div', prefix + '-followups-row');
  for (const suggestion of msg.followups || []) {
    const label = String(suggestion?.label || '').trim();
    const prompt = String(suggestion?.prompt || label).trim();
    if (!label || !prompt) continue;
    const chip = element('button', prefix + '-followup-chip', label);
    chip.type = 'button';
    chip.onclick = () => void onFollowup(prompt);
    followups.append(chip);
  }
  if (followups.childElementCount) row.append(followups);
  if (msg.progress?.finished_at) appendProgress(row, msg.progress, tr);
  const actions = copyActions?.() || element('div', 'message-actions');
  const time = element('span', prefix + '-time', [sentAt, personal && status].filter(Boolean).join(' · '));
  if (updatedAt && updatedAt !== sentAt) time.title = tr(`最后更新于 ${updatedAt}`, `Last updated at ${updatedAt}`);
  if (time.textContent) actions.prepend(time);
  if (personal && msg.content) {
    const copy = element('button', 'message-copy', tr('复制', 'Copy'));
    copy.type = 'button';
    copy.setAttribute('data-' + prefix + '-copy', msg.content);
    actions.append(copy);
  }
  row.append(actions);
  return content;
}

// Fallback for complex prompts and human handoffs. The original viewer owns
// every interaction inside the frame. Inline approval cards are separate.
const providers = { dots: 'ChatGPT · Dots', muse: 'Muse', gemini: 'Gemini' };
const SVG_NS = 'http://www.w3.org/2000/svg';
let current = null;

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function svgIcon(nodes, cls = 'review-icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of nodes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  }
  return svg;
}

const ICONS = {
  globe: () => svgIcon([
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3.2 12h17.6' }],
    ['path', { d: 'M12 3a13 13 0 0 1 0 18' }],
    ['path', { d: 'M12 3a13 13 0 0 0 0 18' }],
  ]),
  locate: () => svgIcon([
    ['circle', { cx: '12', cy: '12', r: '6.5' }],
    ['circle', { cx: '12', cy: '12', r: '1.8', fill: 'currentColor', stroke: 'none' }],
    ['path', { d: 'M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3' }],
  ]),
  external: () => svgIcon([
    ['path', { d: 'M14 4.5h5.5V10' }],
    ['path', { d: 'M10.5 13.5 19.5 4.5' }],
    ['path', { d: 'M18.5 13.5v4a2 2 0 0 1-2 2h-10a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2h4' }],
  ]),
  close: () => svgIcon([
    ['path', { d: 'M6.5 6.5 17.5 17.5' }],
    ['path', { d: 'M17.5 6.5 6.5 17.5' }],
  ]),
  chevron: () => svgIcon([
    ['path', { d: 'm9.5 6.5 5.5 5.5-5.5 5.5' }],
  ], 'review-choice-arrow'),
};

function button(text, onClick, cls = 'review-action') {
  const el = element('button', cls, text);
  el.type = 'button';
  el.addEventListener('click', onClick);
  return el;
}

function safeViewer(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.origin === location.origin || u.username || u.password) return null;
    return u;
  } catch { return null; }
}

// Match only the configured viewer entry. In particular, an arbitrary
// website link in a message must never become an embedded browser.
export function bindCloudBrowserLinks(getUrl, tr) {
  document.addEventListener('click', event => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 || event.ctrlKey
        || event.metaKey || event.altKey || event.shiftKey) return;
    const link = event.target.closest?.('a[href]');
    if (!link || link.hasAttribute('download') || link.closest('dialog.companion-review,[data-review-provider]')) return;
    const viewer = safeViewer(getUrl());
    if (!viewer || link.href !== viewer.href) return;
    // Use the already-open tab. The Flow and Gemini usage actions can
    // still request their target via their existing click handlers.
    if (openCompanionReview(null, { currentViewer: true, viewerHref: viewer.href }, tr)) event.preventDefault();
  }, true);
}

function pageTarget(value) {
  return /^[a-f0-9]{24}$/.test(value) ? value : '';
}

export function nativeApprovalHref(provider, target) {
  return '/companion-approval.html#' + provider + (pageTarget(target) ? ':' + target : '');
}

export function bindCompanionReview(link, provider, run, tr) {
  link.href = nativeApprovalHref(provider, run?.approval_target);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.dataset.reviewProvider = provider;
  link.setAttribute('aria-haspopup', 'dialog');
  link.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (openCompanionReview(provider, run, tr)) event.preventDefault();
  });
}

// A takeover may already be displaying another site or a login prompt.
// Keep that tab in place, and never frame a URL supplied by a message.
export function bindCompanionTakeover(link, provider, item, viewerUrl, tr) {
  if (item?.kind !== 'takeover' || !safeViewer(viewerUrl)) return;
  const onViewer = safeViewer(link.href)?.origin === safeViewer(viewerUrl).origin;
  const hosts = { dots: ['chatgpt.com', 'chat.openai.com'], muse: ['muse.ai', 'agent.meta.ai', 'www.meta.ai', 'meta.ai'], gemini: ['gemini.google.com'] };
  if (!onViewer && !hosts[provider].includes(safeViewer(link.href)?.hostname)) return;
  link.textContent = tr('在此会话处理', 'Review here');
  link.setAttribute('aria-haspopup', 'dialog');
  link.addEventListener('click', e => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (openCompanionReview(provider, { waiting_owner: true, currentViewer: onViewer }, tr)) e.preventDefault();
  });
}

// A fresh run must not inherit a previous turn's viewer, even when the user
// has left it open. The caller only supplies trusted live run metadata.
export function syncCompanionReview(provider, threadId, run) {
  // A background topic or another workspace cannot dismiss
  // the foreground review, even when both use the same companion.
  if (current?.provider !== provider || !current.turnId || current.threadId !== threadId) return;
  if (run?.turn_id !== current.turnId
      || ['done', 'completed', 'error'].includes(run.state || run.status)) {
    current.close();
    return;
  }
  current.update(run);
}

// Only the outer page sees an Android keyboard over a cross-origin frame.
// Clip the viewer to that area without resizing the shared Chrome desktop.
// The viewer can then pan its own stream to the actual focused control.
function watchReviewViewport(modal, body, frame) {
  const viewport = window.visualViewport;
  const keyboard = navigator.virtualKeyboard;
  let pending = null;
  let layout = '';
  function reset() {
    modal.removeAttribute('data-review-keyboard');
    for (const name of ['--review-top', '--review-visible', '--review-frame-height']) modal.style.removeProperty(name);
    layout = '';
  }
  function update() {
    pending = null;
    if (!modal.open || !body.contains(frame)) return;
    // Keep browser pinch zoom and its panning independent.
    if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
    const full = window.innerHeight;
    const top = Math.max(0, viewport?.offsetTop || 0);
    const overlay = keyboard?.boundingRect;
    const bottom = overlay?.height && overlay.width >= window.innerWidth * 0.6 && overlay.bottom >= full - 2
      ? overlay.top : full;
    const height = Math.min(viewport?.height || full, bottom - top);
    if (height <= 0 || full - height < 80) { reset(); return; }
    const size = window.innerWidth + 'x' + full;
    if (layout !== size) {
      // Re-measure the ordinary layout after rotating the device.
      reset();
      const natural = frame.clientHeight || frame.getBoundingClientRect().height;
      if (!natural) return;
      modal.style.setProperty('--review-frame-height', natural + 'px');
      layout = size;
    }
    modal.style.setProperty('--review-top', top + 'px');
    modal.style.setProperty('--review-visible', height + 'px');
    modal.setAttribute('data-review-keyboard', '');
  }
  function schedule() {
    if (pending === null) pending = requestAnimationFrame(update);
  }
  const events = [[viewport, 'resize'], [viewport, 'scroll'], [window, 'resize'], [keyboard, 'geometrychange']];
  for (const [target, name] of events) target?.addEventListener(name, schedule);
  schedule();
  return () => {
    for (const [target, name] of events) target?.removeEventListener(name, schedule);
    if (pending !== null) cancelAnimationFrame(pending);
    reset();
  };
}

export function openCompanionReview(provider, run, tr) {
  if ((!run?.currentViewer && !Object.hasOwn(providers, provider))
      || typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) return false;
  if (current?.viewer && run?.currentViewer) return true;
  current?.close();
  const isGeneralViewer = Boolean(run?.currentViewer);
  const title = isGeneralViewer ? tr('云端浏览器', 'Cloud Browser') : providers[provider];
  let target = pageTarget(run?.approval_target);
  const modal = element('dialog', 'companion-review');
  modal.dataset.viewerMode = isGeneralViewer ? 'browser' : 'companion';
  modal.setAttribute('aria-labelledby', 'review-title');
  modal.setAttribute('aria-describedby', 'review-status');

  const head = element('header', 'review-head');
  const identity = element('div', 'review-identity');
  const mark = element('span', 'review-mark');
  mark.setAttribute('aria-hidden', 'true');
  mark.append(ICONS.globe());
  const name = element('h2', 'review-title', title);
  name.id = 'review-title';
  const badge = element('span', 'review-badge');
  badge.setAttribute('aria-live', 'polite');
  if (isGeneralViewer) badge.hidden = true;
  identity.append(mark, name, badge);

  const actions = element('div', 'review-actions');
  let locateBtn = null;
  if (!isGeneralViewer) {
    const locateLabel = tr('重新定位', 'Locate tab');
    locateBtn = element('button', 'review-tool review-locate');
    locateBtn.type = 'button';
    locateBtn.title = locateLabel;
    locateBtn.setAttribute('aria-label', locateLabel);
    locateBtn.append(ICONS.locate(), element('span', 'review-tool-label', locateLabel));
    locateBtn.addEventListener('click', () => { void focusTab(); });
    actions.append(locateBtn);
  }

  const externalLabel = tr('新窗口打开', 'Open in new tab');
  const externalShort = tr('新窗口', 'Pop out');
  const external = element('a', 'review-action review-tool review-external');
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  external.title = externalLabel;
  external.setAttribute('aria-label', externalLabel);
  external.append(ICONS.external(), element('span', 'review-tool-label', externalShort));
  external.addEventListener('click', e => {
    // Let the browser follow the link before detaching the old video
    // stream. The shared browser and any other viewers remain untouched.
    if (!e.defaultPrevented && e.button === 0 && !(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) setTimeout(close, 0);
  });

  const divider = element('span', 'review-divider');
  divider.setAttribute('aria-hidden', 'true');

  const closeButton = element('button', 'review-close');
  closeButton.type = 'button';
  closeButton.title = tr('关闭 (Esc)', 'Close (Esc)');
  closeButton.setAttribute('aria-label', tr('关闭网页窗口', 'Close viewer'));
  closeButton.append(ICONS.close());
  closeButton.addEventListener('click', close);

  actions.append(external, divider, closeButton);
  head.append(identity, actions);

  const status = element('div', 'review-status');
  status.id = 'review-status';
  status.setAttribute('role', 'status');
  status.dataset.empty = 'true';

  const body = element('div', 'review-body');
  modal.append(head, status, body);

  let controller;
  let loadingTimer;
  let unwatchViewport;
  let closed = false;

  function setStatus(text, tone = '') {
    const clean = String(text || '').trim();
    status.textContent = clean;
    status.dataset.empty = clean ? 'false' : 'true';
    if (tone) status.dataset.tone = tone;
    else status.removeAttribute('data-tone');
  }

  function close() {
    if (closed) return;
    closed = true;
    unwatchViewport?.();
    controller?.abort();
    clearTimeout(loadingTimer);
    body.replaceChildren();
    if (modal.open) modal.close();
    modal.remove();
    window.removeEventListener('pagehide', close);
    window.removeEventListener('hashchange', close);
    if (current?.close === close) current = null;
  }

  function update(next) {
    const nextTarget = pageTarget(next?.approval_target);
    if (nextTarget && target && nextTarget !== target) { close(); return; }
    if (!target && nextTarget) {
      target = nextTarget;
      // Never move a live viewer underneath a user making a decision.
      if (body.querySelector('iframe')) {
        setStatus(tr('已收到目标页面，请点击右上角「重新定位」核对任务。', 'Target received. Use Locate tab above to verify.'), 'attention');
      }
    }
    if (isGeneralViewer) return;
    const hasCard = next?.approval_card && next.approval_confirmed;
    badge.hidden = false;
    badge.textContent = run?.blocked ? tr('原请求未执行', 'Request blocked')
      : hasCard ? tr('已检测到授权卡', 'Request detected')
      : next?.waiting_owner ? tr('等待本人处理', 'Your input needed')
      : next?.approval_hint && next.approval_confirmed ? tr('可能需要确认', 'Check for a request')
      : tr('原网页', 'Original site');
    badge.dataset.tone = hasCard || next?.waiting_owner || run?.blocked ? 'attention' : '';
  }

  function showMessage(text, { loading = false, retryable = false, detail = '' } = {}) {
    unwatchViewport?.();
    unwatchViewport = null;
    const box = element('div', 'review-message');
    if (loading) {
      const spinner = element('div', 'review-spinner');
      spinner.setAttribute('aria-hidden', 'true');
      box.append(spinner);
    }
    box.append(element('p', 'review-message-title', text));
    if (detail) box.append(element('p', 'review-message-sub', detail));
    if (retryable) {
      const ctaRow = element('div', 'review-message-actions');
      const retryBtn = button(tr('重试连接', 'Try again'), () => { void focusTab(); }, 'review-primary-btn');
      ctaRow.append(retryBtn);
      box.append(ctaRow);
    }
    body.replaceChildren(box);
    return box;
  }

  async function focusTab(choice) {
    if (closed) return;
    controller?.abort();
    clearTimeout(loadingTimer);
    const request = controller = new AbortController();
    const stale = () => controller !== request || closed;
    const requestedTarget = target;
    const href = isGeneralViewer ? safeViewer(run.viewerHref)?.href : nativeApprovalHref(provider, target);
    external.hidden = !href;
    if (href) external.href = href;
    if (locateBtn) locateBtn.disabled = true;
    setStatus('');
    showMessage(
      isGeneralViewer ? tr('正在连接云端浏览器…', 'Connecting to Cloud Browser…') : tr('正在定位云端标签页…', 'Locating the cloud tab…'),
      { loading: true },
    );
    try {
      const query = new URLSearchParams({ provider, target, view: 'inline' });
      if (choice) { query.set('choice', choice.id); query.set('binding', choice.binding); }
      const url = isGeneralViewer ? '/api/cloud-browser/config' : '/api/cloud-browser/approval?' + query;
      const response = await fetch(url, {
        method: isGeneralViewer ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(55000)]),
      });
      const data = await response.json();
      if (isGeneralViewer && data.enabled) { data.ok = true; data.mode = 'activated'; }
      if (stale()) return;
      if (response.status === 409 || target !== requestedTarget) {
        showMessage(tr('任务标签页已变化', 'The task tab has changed'), {
          detail: tr('请重新定位以核对当前页面。', 'Locate the tab again to verify the current task.'),
          retryable: true,
        });
        return;
      }
      if (response.status === 401) {
        showMessage(tr('登录状态已过期', 'Session expired'), {
          detail: tr('请重新登录 OWeb 后再试。', 'Please sign in to OWeb again.'),
        });
        return;
      }
      const viewer = safeViewer(data.url);
      if (!response.ok || !data.ok || !viewer) throw new Error('NO_VIEWER');
      if (data.mode === 'choose') {
        if (!Array.isArray(data.tabs) || !data.tabs.length) throw new Error('NO_TABS');
        const box = showMessage(
          data.targetMissing
            ? tr('原任务页未找到', 'Original task tab not found')
            : tr('选择对应的云端标签页', 'Choose the matching cloud tab'),
          {
            detail: data.targetMissing
              ? tr('请核对下方标签页后继续。', 'Verify the open tabs below before continuing.')
              : tr('检测到多个相关页面，请选择你要核对的任务。', 'Multiple related tabs are open. Pick the one to review.'),
          },
        );
        const choices = element('div', 'review-choices');
        for (const tab of data.tabs) {
          const label = tab.title || title;
          const kind = { dots: 'Dots', chatgpt: 'ChatGPT', muse: 'Muse', gemini: 'Gemini',
            scheduled: tr('已安排', 'Scheduled') }[tab.kind] || tr('标签页', 'Tab');
          const pick = element('button', 'review-choice');
          pick.type = 'button';
          pick.dir = 'auto';
          const copy = element('span', 'review-choice-copy');
          if (tab.ordinal) copy.append(element('span', 'review-choice-kind', kind + ' ' + tab.ordinal));
          copy.append(element('span', 'review-choice-title', label));
          pick.append(copy, ICONS.chevron());
          pick.addEventListener('click', () => { void focusTab(tab); });
          choices.append(pick);
        }
        box.append(choices);
        return;
      }
      if (!['activated', 'opened'].includes(data.mode)) throw new Error('UNKNOWN_MODE');
      external.href = viewer.href;
      external.hidden = false;
      if (!isGeneralViewer && data.mode === 'opened' && !data.conversation) {
        setStatus(tr('未找到原标签页，已打开平台入口，请在页面中选择对应任务。', 'Original tab not found. Find the task on the site.'), 'attention');
      } else {
        setStatus('');
      }
      const frame = element('iframe', 'review-frame');
      frame.title = isGeneralViewer ? title : title + tr(' 云端浏览器', ' cloud browser');
      frame.referrerPolicy = 'no-referrer';
      frame.allow = 'clipboard-read; clipboard-write; fullscreen; autoplay; microphone; camera';
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-pointer-lock allow-downloads');
      frame.src = viewer.href;
      loadingTimer = setTimeout(() => {
        if (!stale()) setStatus(tr('载入较慢，可点击右上角在新窗口打开。', 'Taking longer than expected. Open in a new window above.'), 'attention');
      }, 12000);
      frame.addEventListener('load', () => { if (!stale()) clearTimeout(loadingTimer); }, { once: true });
      body.replaceChildren(frame);
      unwatchViewport = watchReviewViewport(modal, body, frame);
    } catch {
      if (!stale()) {
        showMessage(tr('无法在此显示云端浏览器', 'Cloud Browser unavailable'), {
          detail: tr('请重试，或点击右上角在新窗口打开原网页。', 'Try again, or open the viewer in a new window above.'),
          retryable: true,
        });
      }
    } finally {
      if (!stale() && locateBtn) locateBtn.disabled = false;
    }
  }

  current = { provider, viewer: isGeneralViewer, threadId: run?.thread_id, turnId: run?.turn_id, close, update };
  modal.addEventListener('close', close, { once: true });
  modal.addEventListener('cancel', e => { e.preventDefault(); close(); });
  window.addEventListener('hashchange', close);
  window.addEventListener('pagehide', close);
  modal.tabIndex = -1;
  document.body.append(modal);
  update(run);
  modal.showModal();
  modal.focus({ preventScroll: true });
  void focusTab();
  return true;
}

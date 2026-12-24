import { approvalSite } from './approval.mjs';
import { reviewDestination } from './approval-tabs.mjs';

// Executed read-only in an already open Gemini tab. Never read command arguments,
// message text or form fields. This function returns just the signed index of an actionable or resolved card.
export function readGeminiCard(doc = document) {
  const path = doc.location.pathname;
  if (doc.location.origin !== 'https://gemini.google.com' || !/^\/(?:u\/\d+\/)?app\/[\w-]+\/?$/.test(path)) return null;
  const isGeminiCard = el => /^remy-confirmation-card(?:-v\d+)?$/i.test(el?.localName || '');
  let candidates = [...doc.querySelectorAll('remy-confirmation-card-v2')];
  if (!candidates.length && typeof doc.createTreeWalker === 'function' && (doc.body || doc.documentElement)) {
    const walker = doc.createTreeWalker(doc.body || doc.documentElement, 1);
    for (let el, budget = 8000; budget > 0 && (el = walker.nextNode()); budget--) {
      if (isGeminiCard(el)) candidates.push(el);
    }
  }
  const cards = candidates.filter(card =>
    /^cweb\s+chatgpt\b/i.test((card.querySelector('h3') || card.querySelector('h1,h2,h4,[role="heading"]'))?.textContent?.trim() || ''));
  const card = cards.at(-1);
  if (!card) return null;
  const buttons = [...card.querySelectorAll('button')];
  const allow = buttons.find(b => /^(允许|允許|允许一次|允許一次|仅允许一次|僅允許一次|allow|allow once|allow this time|approve once)$/i.test(b.textContent.trim()));
  const deny = buttons.find(b => /^(不允许|不允許|拒绝|拒絕|don['’]t allow|deny)$/i.test(b.textContent.trim()));
  if (!allow || !deny) return null;
  const disabled = b => b.disabled || b.getAttribute('aria-disabled') === 'true';
  if (disabled(allow) && disabled(deny)) return -cards.length;
  if ([allow, deny].every(b => !disabled(b) && b.checkVisibility({ visibilityProperty: true }))) return cards.length;
  return null;
}

// Executed read-only in-page alongside readGeminiCard. Exports only opaque DOM
// structural identifiers (conversation container ID + card ordinal) and a
// boolean generating flag — never prose, arguments, titles or URLs.
export function readGeminiCardMeta(doc = document) {
  const isGeminiCard = el => /^remy-confirmation-card(?:-v\d+)?$/i.test(el?.localName || '');
  let candidates = [...doc.querySelectorAll('remy-confirmation-card-v2')];
  if (!candidates.length && typeof doc.createTreeWalker === 'function' && (doc.body || doc.documentElement)) {
    const walker = doc.createTreeWalker(doc.body || doc.documentElement, 1);
    for (let el, budget = 8000; budget > 0 && (el = walker.nextNode()); budget--) {
      if (isGeminiCard(el)) candidates.push(el);
    }
  }
  const cards = candidates.filter(card =>
    /^cweb\s+chatgpt\b/i.test((card.querySelector('h3') || card.querySelector('h1,h2,h4,[role="heading"]'))?.textContent?.trim() || ''));
  const card = cards.at(-1);
  let token = '';
  if (card && typeof card.closest === 'function') {
    const container = card.closest('.conversation-container[id]');
    const cid = typeof container?.id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(container.id) ? container.id : '';
    if (cid) {
      let local = 0;
      for (const item of cards) {
        if (item.closest?.('.conversation-container[id]') === container) {
          local += 1;
          if (item === card) break;
        }
      }
      if (local > 0) token = cid + '-' + local;
    }
  }
  const allowRe = /^(允许|允許|允许一次|允許一次|仅允许一次|僅允許一次|allow|allow once|allow this time|approve once)$/i;
  const denyRe = /^(不允许|不允許|拒绝|拒絕|don['’]t allow|deny)$/i;
  const isDisabled = b => b.disabled || b.getAttribute?.('aria-disabled') === 'true';
  const anyPending = candidates.some(c => {
    const buttons = [...(c.querySelectorAll?.('button') || [])];
    const allow = buttons.find(b => allowRe.test((b.textContent || '').trim()));
    const deny = buttons.find(b => denyRe.test((b.textContent || '').trim()));
    return Boolean(allow && deny && [allow, deny].every(b => !isDisabled(b)
      && (!b.checkVisibility || b.checkVisibility({ visibilityProperty: true }))));
  });
  const stopLabel = /^(?:停止回答|停止生成|stop response|stop generating|stop)$/i;
  const generating = Boolean(
    [...doc.querySelectorAll('button,[role="button"]')].some(b => {
      return (stopLabel.test(b.getAttribute?.('aria-label')?.trim()) || stopLabel.test(b.textContent?.trim()))
        && (!b.checkVisibility || b.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
    })
    || doc.querySelector?.('model-response [aria-busy="true"]'),
  );
  return { token, generating, ...(anyPending ? { anyPending: true } : {}) };
}

// Advisory only. Compare opaque turn IDs in the last rendered answers in-page.
// No prose, code, URL or tool arguments are exported. A footer on an older
// response (or "done" in a chat bubble) cannot complete an OWeb task.
export function geminiFinishedHint(doc, turnId) {
  if (doc.location.origin !== 'https://gemini.google.com'
      || !/^\/(?:u\/\d+\/)?app\/[\w-]+\/?$/.test(doc.location.pathname)
      || !/^turn_gemini_[a-z0-9]{1,18}_[a-f0-9]{8}$/.test(turnId)) return false;
  const responses = [...doc.querySelectorAll('model-response')].slice(-2).reverse();
  const visible = n => n?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    && n.getBoundingClientRect().height > 0;
  for (const response of responses) {
    if (response.querySelector('[aria-busy="true"]')) return false;
    const footer = response?.querySelector('remy-goal-status-footer > .status-done[data-test-id="status-footer"]');
    // Only an empty response shell or a scheduled annotation without an
    // answer may be skipped. An actual later reply supersedes older footers.
    if (!footer) {
      if (!response.hasChildNodes?.() || (response.querySelector('schedule-annotation-v2')
          && !response.querySelector('message-content, remy-goal-status-footer'))) continue;
      return false;
    }
    if (!visible(footer) || footer.closest('message-content')) return false;
    const content = [...response.querySelectorAll('model-response-content message-content')].at(-1);
    if (!content) return false;
    const markers = content.querySelectorAll('[aria-busy="false"] code:not(pre code)');
    for (let i = markers.length - 1; i >= 0; --i) {
      const node = markers[i];
      if (node.childElementCount || node.textContent.length > 64) continue;
      const value = node.textContent.trim();
      if (/^turn_gemini_[\w-]+$/.test(value) && visible(node)) {
        return value === turnId;
      }
    }
    return false;
  }
  return false;
}

function observeCard(socket, signal, turnId) {
  return new Promise(resolve => {
    const finish = value => {
      resolve(value);
      signal.removeEventListener('abort', abort);
      socket.close();
    };
    const abort = () => finish(null);
    socket.onerror = socket.onclose = abort;
    signal.addEventListener('abort', abort, { once: true });
    const readIndex = `(${readGeminiCard.toString()})()`;
    const readMeta = `(${readGeminiCardMeta.toString()})()`;
    // Keep the card result even if optional metadata/status readers encounter a changed DOM.
    const expression = `(() => {
      const index = ${readIndex};
      let token = '', generating, anyPending = false;
      try {
        const meta = ${readMeta};
        token = meta?.token || '';
        if (typeof meta?.generating === 'boolean') generating = meta.generating;
        anyPending = meta?.anyPending === true;
      } catch {}
      let ended = false;
      if (${JSON.stringify(Boolean(turnId))} && !(index > 0)) {
        try {
          ended = Boolean((${geminiFinishedHint.toString()})(document, ${JSON.stringify(turnId)}));
        } catch {}
      }
      return { index, token, generating, anyPending, ended };
    })()`;
    socket.onopen = () => socket.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, silent: true },
    }));
    socket.onmessage = ({ data }) => {
      try {
        const reply = JSON.parse(data);
        if (reply.id !== 1) return;
        const value = reply.result?.result?.value;
        const rawIndex = typeof value === 'number' ? value : value?.index;
        const index = Number.isSafeInteger(rawIndex) && rawIndex !== 0 ? rawIndex : null;
        const token = typeof value?.token === 'string' && /^[A-Za-z0-9_-]{10,80}$/.test(value.token) ? value.token : '';
        const generating = typeof value?.generating === 'boolean' ? value.generating : undefined;
        const anyPending = value?.anyPending === true;
        finish({ index, token, generating, anyPending, ended: !!turnId && value?.ended === true });
      } catch { finish(null); }
    };
  });
}

function reloadTab(socket, signal) {
  return new Promise(resolve => {
    const finish = ok => {
      resolve(Boolean(ok));
      signal.removeEventListener('abort', abort);
      socket.close();
    };
    const abort = () => finish(false);
    socket.onerror = socket.onclose = abort;
    signal.addEventListener('abort', abort, { once: true });
    socket.onopen = () => socket.send(JSON.stringify({
      id: 1, method: 'Page.reload', params: { ignoreCache: false },
    }));
    socket.onmessage = ({ data }) => {
      try {
        const reply = JSON.parse(data);
        if (reply.id !== 1) return;
        finish(!reply.error);
      } catch { finish(false); }
    };
  });
}

async function isIdleForResync(config, fetchImpl, signal) {
  const adminUrl = String(config?.cloudBrowserAdminUrl || '').trim().replace(/\/+$/, '');
  const adminToken = String(config?.cloudBrowserAdminToken || '').trim();
  if (!adminUrl || !adminToken) return false;
  try {
    const res = await fetchImpl(adminUrl + '/internal/status', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + adminToken, Accept: 'application/json' },
      redirect: 'error',
      signal,
    });
    if (!res.ok) return false;
    const status = await res.json().catch(() => null);
    return status?.running === true && status.activeViewers === 0;
  } catch {
    return false;
  }
}

// Use the gateway's loopback-only raw port. Its normal CDP proxy would wake
// sleeping Chrome and each poll would extend the owner's idle timeout.
export function createGeminiCardProbe(config, { fetchImpl = fetch, Socket = globalThis.WebSocket } = {}) {
  if (!config.cloudBrowserUrl || !config.cloudBrowserAdminUrl || !Socket) return null;
  const port = Number(config.cloudBrowserRawCdpPort ?? process.env.CWEB_CLOUD_BROWSER_RAW_CDP_PORT ?? 19223);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const addr = '127.0.0.1:' + port;
  const defaultUrl = reviewDestination('gemini', config.cloudBrowserCompanionPaths, '');
  const defaultTarget = defaultUrl ? approvalSite('gemini', defaultUrl)?.target || '' : '';
  const findTab = async (target, signal) => {
    const response = await fetchImpl('http://' + addr + '/json/list', { redirect: 'error', signal });
    if (!response.ok) return null;
    const tabs = (await response.json()).filter(tab => {
      if (tab?.type !== 'page' || !/^[\w-]{8,128}$/.test(tab.id)) return false;
      const site = approvalSite('gemini', tab.url);
      return site?.target && (!target || target === site.target)
        && /^\/(?:u\/\d+\/)?app\/[\w-]+\/?$/.test(new URL(tab.url).pathname);
    });
    return tabs.length === 1 && !signal.aborted ? tabs[0] : null;
  };
  return async (target = '', turnId = '', options = {}) => {
    const signal = AbortSignal.timeout(2500);
    // Never substitute a lone personal conversation for a missing task tab.
    const expectedTarget = target || defaultTarget;
    if (options?.resync === true && !expectedTarget) return null;
    const tab = await findTab(expectedTarget, signal);
    if (!tab) return null;
    const key = approvalSite('gemini', tab.url).target;
    if (options?.resync === true) {
      if (!(await isIdleForResync(config, fetchImpl, signal)) || signal.aborted) {
        return { target: key, resynced: false, viewer_active: true };
      }
      // A person can navigate or close the tab during the gateway round trip.
      if ((await findTab(key, signal))?.id !== tab.id) return null;
      const ok = await reloadTab(new Socket('ws://' + addr + '/devtools/page/' + tab.id), signal);
      return { target: key, resynced: ok };
    }
    const expected = /^turn_gemini_[a-z0-9]{1,18}_[a-f0-9]{8}$/.test(turnId) ? turnId : '';
    const socket = new Socket('ws://' + addr + '/devtools/page/' + tab.id);
    const { index, token, generating, anyPending, ended } = await observeCard(socket, signal, expected) || {};
    const extra = {
      ...(typeof generating === 'boolean' ? { generating } : {}),
      ...(anyPending ? { any_pending: true } : {}),
    };
    if (!index && !ended) {
      return Object.keys(extra).length ? { target: key, ...extra } : null;
    }
    if (!index) return { target: key, web_ended: true, ...extra };
    const id = token ? key + '-' + token : key + '-' + Math.abs(index);
    return { target: key, id, pending: index > 0,
      ...(ended && index < 0 ? { web_ended: true } : {}), ...extra };
  };
}

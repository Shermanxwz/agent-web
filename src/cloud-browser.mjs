import { focusApprovalTab } from './companions/approval-tabs.mjs';
import { visibleAndParked } from './companions/turn-state.mjs';
import { isNativeApprovalActiveRun, isNativeApprovalHintText } from './companions/constants.mjs';
import { parseCookies, readJson } from './security.mjs';
import { createReviewSurface } from './companions/review-surface.mjs';
import { createReviewRelay } from './companions/review-relay.mjs';
// Opt-in bridge for the host-managed Cloud Browser gateway (e.g. browser.example.com).
// Disabled cleanly when config.cloudBrowserUrl is unset.

function sanitizePublicUrl(raw) {
  try {
    const url = new URL(String(raw || '').trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || !/^[a-z0-9.\-]+$|^\[[a-f0-9:.]+\]$/i.test(url.hostname)) return '';
    return url.href.replace(/\/+$/, '');
  } catch { return ''; }
}

// Limit embedding to the configured viewer. HTTP installations can still
// open a separate window. The gateway authenticates its own session.
export function viewerFrameOrigin(raw) {
  const url = sanitizePublicUrl(raw);
  return url.startsWith('https://') ? new URL(url).origin : '';
}

const COMPANIONS = ['dots', 'muse', 'gemini'];

// A scheduler timeout leaves the webhook open for a late reply. Do not keep
// Chrome awake on that dispatch alone. Never stop the run or sleep the browser.
function expiredWake(state, run, expiredDotsDispatch, reviews) {
  if (!expiredDotsDispatch || run.state !== 'dispatched' || run.status || run.progress
      || run.approval_hint || run.approval_target || run.approval_confirmed || run.approval_id
      || isNativeApprovalHintText(run.status_text) || isNativeApprovalHintText(run.step_detail)
      || state.interactions?.some(i => i.status === 'pending') || reviews?.hasOpenPrompt('dots')) return false;
  const owner = state.messages?.findLast(m => m.role === 'user'
    && m.thread_id === run.thread_id && m.turn_id === run.turn_id);
  if (owner?.turn_status !== 'pending' || owner.delivery?.status !== 'delivered'
      || owner.progress || owner.picked_up_at || typeof owner.task_id !== 'string'
      || !owner.task_id.startsWith('cweb-sched-')) return false;
  if (state.messages.some(m => m !== owner && m.thread_id === run.thread_id && m.role === 'user'
      && ['working', 'awaiting_reply', 'pending'].includes(m.turn_status))) return false;
  const updatedAt = Math.max(Date.parse(run.updated_at), Date.parse(owner.updated_at));
  if (!Number.isFinite(updatedAt)) return false;
  try {
    return expiredDotsDispatch({ id: owner.task_id.slice('cweb-sched-'.length),
      thread: 'dots:' + run.thread_id, turn: run.turn_id, updatedAt }) === true;
  } catch {
    return false; // An unavailable scheduler is not a timeout receipt.
  }
}

// Use the hub's live stores, including scheduled and internal cweb_ threads.
// A Gemini email dispatch can sit in cooldown before the first actual pickup.
// Dots, in contrast, starts execution on a successful webhook delivery.
function activeCompanions(hub, expiredDotsDispatch, reviews) {
  const auto = hub?.unattendedReview?.() === true;
  return COMPANIONS.filter(name => {
    const state = hub[name + 'Store']?.state;
    return hub[name]?.enabled && state?.runs && visibleAndParked(state).some(run => {
      if (auto && name === 'muse' && run?.status === 'waiting_hook') return true;
      if (!isNativeApprovalActiveRun(run)) return false;
      if (name === 'dots' && expiredWake(state, run, expiredDotsDispatch, reviews)) return false;
      if (name !== 'gemini' || run.state !== 'dispatched') return true;
      // Gemini also uses dispatched when resuming the same turn after a human reply,
      // or right after a wake email is delivered in unattended mode (before pickup).
      const ownerMessage = state.messages?.findLast(m => m.role === 'user'
        && m.thread_id === run.thread_id && m.turn_id === run.turn_id);
      return ownerMessage?.turn_status === 'working'
        || (auto && !run.cooldown_wake_at && ownerMessage?.delivery?.status === 'delivered');
    });
  });
}

export function createCloudBrowserHandler({
  config,
  json,
  requireAuth,
  requireOrigin,
  fetchImpl = globalThis.fetch,
  canReview = () => true,
  reviewSurface,
  onReview = () => {},
  expiredDotsDispatch,
}) {
  const publicUrl = sanitizePublicUrl(config?.cloudBrowserUrl);
  const adminUrl = String(config?.cloudBrowserAdminUrl || '').trim().replace(/\/+$/, '');
  const adminToken = String(config?.cloudBrowserAdminToken || '').trim();
  const enabled = Boolean(publicUrl);
  let keptAwakeBy = [];
  let stopMonitoring = null;
  let reviews = null;
  let geminiPath;
  let geminiPageClaimed;
  const opening = new Map();

  async function callAdmin(method, pathname, timeoutMs = 4_000) {
    if (!adminUrl || !adminToken) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${adminUrl}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function runMaintenance({ dryRun = false } = {}) {
    if (!enabled || !adminUrl || !adminToken) return null;
    return await callAdmin('POST', `/internal/maintenance${dryRun ? '?dry_run=1' : ''}`, 20_000);
  }

  // /internal/wake renews the gateway's normal activity clock even when Chrome
  // is already running. Never force sleep on release: a viewer may still be using it.
  function monitorCompanions(hub) {
    stopMonitoring?.();
    if (!enabled || !adminUrl || !adminToken || !hub) return;
    if (config.requireAuth === true && viewerFrameOrigin(publicUrl)) {
      geminiPath = hub.gemini?.reviewPath;
      const channels = hub.geminiStore?.channels;
      geminiPageClaimed = path => channels?.scoped && Boolean(channels.ownerOf(path));
      const visit = reviewSurface || createReviewSurface(config, { fetchImpl, opening, geminiPath, geminiPageClaimed });
      if (visit) reviews = createReviewRelay({ visit, notify: onReview, canRestore: () => canReview() });
    }
    let stopped = false;
    let timer = null;
    let inFlight = false;
    let reported = false;

    function reconcile() {
      if (stopped) return;
      keptAwakeBy = activeCompanions(hub, expiredDotsDispatch, reviews);
      reviews?.reconcile(hub);
      if (!keptAwakeBy.length) {
        clearTimeout(timer);
        timer = null;
        return;
      }
      if (!timer && !inFlight) void renew();
    }

    async function renew() {
      inFlight = true;
      const result = await callAdmin('POST', '/internal/wake', 35_000);
      inFlight = false;
      if (stopped || !keptAwakeBy.length) return;
      const ready = result?.running === true;
      if (!ready && !reported) console.warn('[cloud-browser] Companion wake unavailable, retrying');
      reported = !ready;
      timer = setTimeout(() => {
        timer = null;
        reconcile();
      }, ready ? 30_000 : 10_000);
      timer.unref?.();
    }

    const unsubscribers = COMPANIONS.filter(name => hub[name]?.enabled)
      .map(name => hub[name].subscribe(reconcile));
    reconcile();
    stopMonitoring = () => {
      stopped = true;
      clearTimeout(timer);
      for (const unsubscribe of unsubscribers) unsubscribe();
      reviews?.stop();
      reviews = null;
      keptAwakeBy = [];
      stopMonitoring = null;
    };
  }

  async function cloudBrowserApi(req, res, url) {
    if (!requireAuth(req, res)) return;
    const pathname = url.pathname;
    if (pathname === '/api/cloud-browser/config' && req.method === 'GET') {
      if (!enabled) {
        return json(res, 200, { enabled: false });
      }
      const st = await callAdmin('GET', '/internal/status', 3_000);
      return json(res, 200, {
        enabled: true,
        url: publicUrl,
        running: typeof st?.running === 'boolean' ? st.running : null,
        keptAwakeBy,
        activeViewers: Number(st?.activeViewers || 0),
        activeCdp: Number(st?.activeCdp || 0),
        idleRemainingSec: typeof st?.idleRemainingSec === 'number' ? st.idleRemainingSec : null,
      });
    }
    if (!enabled) {
      return json(res, 503, { ok: false, error: 'CLOUD_BROWSER_DISABLED' });
    }
    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }
    if (!requireOrigin(req, res)) return;
    if (['/api/cloud-browser/review', '/api/cloud-browser/decision', '/api/cloud-browser/review-details', '/api/cloud-browser/review-navigate'].includes(pathname)) {
      const session = parseCookies(req).cweb_session;
      if (!session || !canReview() || url.search || req.headers['x-oweb-review'] !== '1'
          || req.headers['sec-fetch-site'] !== 'same-origin') {
        return json(res, 403, { state: 'unavailable' });
      }
      if (!reviews) return json(res, 503, { state: 'unavailable' });
      const input = await readJson(req, 1024);
      const decide = pathname.endsWith('/decision');
      const details = pathname.endsWith('/review-details');
      const navigate = pathname.endsWith('/review-navigate');
      const fields = (decide || navigate) ? ['ticket', 'action'] : details ? ['ticket'] : ['provider', 'threadId', 'turnId'];
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== fields.length
          || fields.some(k => !Object.hasOwn(input, k) || typeof input[k] !== 'string')) {
        return json(res, 400, { state: 'unavailable' });
      }
      const authorized = () => !res.destroyed && canReview(session);
      let response;
      if (decide) response = await reviews.decide(session, input, authorized);
      else if (navigate) response = await reviews.navigate(session, input, authorized);
      else if (details) response = await reviews.details(session, input, authorized);
      else if (!input.threadId && !input.turnId) response = await reviews.readWebsite(session, input.provider);
      else response = reviews.read(session, input);
      const { status, ...result } = response;
      return json(res, status, result);
    }
    if (pathname === '/api/cloud-browser/approval') {
      try {
        const provider = url.searchParams.get('provider') || '';
        const { status, ...result } = await focusApprovalTab({
          opening,
          provider,
          geminiPageClaimed,
          conversationPath: provider === 'gemini' && geminiPath
            ? geminiPath(url.searchParams.get('target') || '')
            : config.cloudBrowserCompanionPaths?.[provider],
          target: url.searchParams.get('target') || '',
          choice: url.searchParams.get('choice') || '',
          inline: url.searchParams.get('view') === 'inline',
          binding: url.searchParams.get('binding') || '',
          cdpUrl: config.cloudBrowserCdpUrl || process.env.CWEB_CLOUD_BROWSER_CDP_URL || 'http://127.0.0.1:19222',
          fetchImpl,
        });
        return json(res, status, { ok: !result.error, url: publicUrl, ...result });
      } catch {
        return json(res, 502, { ok: false, error: 'TAB_UNAVAILABLE', url: publicUrl });
      }
    }
    if (pathname === '/api/cloud-browser/wake') {
      const data = await callAdmin('POST', '/internal/wake', 35_000);
      if (!data) return json(res, 502, { ok: false, error: 'CLOUD_BROWSER_UNAVAILABLE' });
      return json(res, 200, data);
    }
    if (pathname === '/api/cloud-browser/sleep') {
      const data = await callAdmin('POST', '/internal/sleep', 25_000);
      if (!data) return json(res, 502, { ok: false, error: 'CLOUD_BROWSER_UNAVAILABLE' });
      return json(res, 200, data);
    }
    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  cloudBrowserApi.enabled = enabled;
  cloudBrowserApi.hasReviewRelay = () => Boolean(reviews);
  cloudBrowserApi.reviewSettingsChanged = () => reviews?.settingsChanged();
  cloudBrowserApi.monitorCompanions = monitorCompanions;
  cloudBrowserApi.stopMonitoring = () => stopMonitoring?.();
  cloudBrowserApi.runMaintenance = runMaintenance;
  return cloudBrowserApi;
}

import { createHash, randomUUID } from 'node:crypto';
import { isNativeApprovalActiveRun, SAFE_THREAD_ID } from './constants.mjs';
import { isReviewChoice } from './approval.mjs';
import { recordDecision, visibleAndParked } from './turn-state.mjs';

const providers = ['dots', 'muse', 'gemini'];
const digest = value => createHash('sha256').update(value).digest('hex');
const key = (provider, run) => JSON.stringify([provider, run.thread_id, run.turn_id]);
const automaticKey = (w, card) => card.nativeKey ? card.autoKey : digest(JSON.stringify([w.key, card.autoKey]));
const stale = { status: 409, state: 'changed' };
const SITE_RUN = Object.freeze({ thread_id: '__site__', turn_id: '__unattended__' });
const UNASSIGNED_RUN = Object.freeze({ thread_id: '__unassigned__', turn_id: '__unattended__' });

function isWatchableRun(provider, run, auto = false) {
  if (!run?.turn_id) return false;
  if (isNativeApprovalActiveRun(run)) return true;
  return auto && provider === 'muse' && run.status === 'waiting_hook';
}

function chooseAutoAction(card) {
  if (!card?.data) return '';
  if (card.autoAction && isReviewChoice(card.autoAction) && card.autoAction !== 'deny' && card.data[card.autoAction]) {
    return card.autoAction;
  }
  if (card.data.always) return 'always';
  if (card.data.session) return 'session';
  if (card.data.allow) return 'allow';
  return '';
}

// A turn must be live in the hub. Standalone website requests have their
// own scope. The client cannot supply a page, selector or action payload.
export function candidates(hub, provider) {
  if (!providers.includes(provider) || !hub?.[provider]?.enabled) return [];
  const state = hub[provider + 'Store']?.state;
  if (!state) return [];
  const auto = hub.unattendedReview?.() === true;
  const runs = visibleAndParked(state).filter(r => isWatchableRun(provider, r, auto));
  return runs.filter(r => {
    if (state.runs[r.thread_id]?.turn_id !== r.turn_id) return false;
    if (r.state === 'dispatched' && provider !== 'dots') {
      if (!auto || provider !== 'gemini' || r.cooldown_wake_at) return false;
      const msg = state.messages?.findLast(m => m.role === 'user' && m.thread_id === r.thread_id && m.turn_id === r.turn_id);
      if (!msg || (msg.turn_status !== 'working' && msg.delivery?.status !== 'delivered')) return false;
    }
    if (state.interactions?.some(i => i.thread_id === r.thread_id && (!i.turn_id || i.turn_id === r.turn_id)
        && i.status === 'pending')) return false;
    // Scoped Gemini watches without a known page can only learn from a
    // verified native card bearing the exact live thread AND turn.
    if (provider === 'gemini' && hub.geminiStore.channels?.scoped) return true;
    if (runs.length === 1) return true;
    return Boolean(r.approval_target && runs.every(other => other === r
      || (other.approval_target && other.approval_target !== r.approval_target)));
  });
}

export function createReviewRelay({ visit, notify = () => {}, canRestore = () => true, now = Date.now, interval = 5000 }) {
  const watches = new Map();
  const seen = new Map();
  const tickets = new Map();
  const spent = new Set();
  const autoOpened = new Set();
  const autoExpanded = new Set();
  const changedRetries = new Map();
  // A disabled prompt may redraw with fresh DOM handles. Until a clean
  // observation of that page, identical content is not a new request.
  const recentlyClosed = new Map();
  const spentKeys = card => [card.id, card.requestKey, card.nativeKey].filter(Boolean);
  const consumed = card => spentKeys(card).some(id => spent.has(id));
  function capSet(set, size) {
    while (set.size > size) set.delete(set.values().next().value);
  }
  // Allow a reloaded owner page to distinguish an acknowledged operation
  // from an unknown outcome, even if it missed the HTTP response. Never
  // retain labels, arguments, a URL or a transferable decision capability.
  const deliveries = new Map();
  const deliveryKey = (client, w) => digest(JSON.stringify([client, (w.originWatch || w).key]));
  function recordDelivery(t, state, action) {
    if (closed) return;
    const at = now();
    for (const [slot, last] of deliveries) if (last.expires <= at) deliveries.delete(slot);
    deliveries.set(deliveryKey(t.client, t.watch), {
      state, ref: t.refs[action], website: !!t.watch.site, expires: at + 120000,
    });
    cap(deliveries, 256);
  }
  let hub;
  let closed = false;
  let policyVersion = 0;

  function unattended() {
    return !closed && canRestore() && hub?.unattendedReview?.() === true && hub.reviewHistory?.available();
  }
  function isCardForWatchRun(w, card) {
    if (!w || w.siteAuto || w.unbound) return false;
    if (card?.binding) {
      return card.binding.provider === w.provider
        && card.binding.thread === w.run?.thread_id
        && card.binding.turn === w.run?.turn_id;
    }
    if (w.provider === 'dots' && card?.source === 'chatgpt') return false;
    if (w.target && card?.target !== w.target) return false;
    return true;
  }
  function isAttributedRun(run) {
    return Boolean(run && run !== SITE_RUN && run !== UNASSIGNED_RUN);
  }
  function resolveRun(w, card) {
    if (!w.siteAuto && !w.unbound) {
      if (isCardForWatchRun(w, card)) return w.run;
      if (card?.binding && card.binding.provider === w.provider) {
        const store = hub?.[w.provider + 'Store']?.state;
        const matched = store?.runs?.[card.binding.thread];
        if (matched?.turn_id === card.binding.turn) return matched;
      }
      return SITE_RUN;
    }
    if (card?.binding && card.binding.provider === w.provider) {
      const store = hub?.[w.provider + 'Store']?.state;
      const matched = store?.runs?.[card.binding.thread];
      if (matched?.turn_id === card.binding.turn) return matched;
    }
    return w.siteAuto ? SITE_RUN : UNASSIGNED_RUN;
  }
  function isStoppedBoundTurn(provider, binding) {
    if (!binding || binding.provider !== provider) return false;
    const state = hub?.[provider + 'Store']?.state;
    const msg = state?.messages?.findLast(m => m.role === 'user' && m.thread_id === binding.thread
      && m.turn_id === binding.turn);
    if (!msg) return false;
    return Boolean(msg.stopped_at || msg.replied_at || msg.covered_by_turn_id
      || ['interrupted', 'expired', 'failed', 'timed_out'].includes(msg.turn_status));
  }
  function scopedGemini(w) {
    return w.provider === 'gemini' && !w.site && hub.geminiStore?.channels?.scoped;
  }
  function unboundGeminiAuto() {
    if (closed || !unattended() || !hub?.gemini?.enabled || !hub.geminiStore?.channels?.scoped
        || idleWebsite('gemini')) return false;
    const channels = hub.geminiStore.channels;
    return candidates(hub, 'gemini').some(r => !r.approval_target)
      && !hub.geminiStore.state?.interactions?.some(i => i.status === 'pending' && !channels.forThread(i.thread_id).target);
  }
  function matchesGemini(w, card) {
    if (w.unboundTabs) {
      if (!card?.target || hub.geminiStore?.channels?.boundTargets?.().has(card.target)) return false;
      // A card with an explicit owner belongs to that turn's verified
      // discovery or pinned watch, never to the anonymous fallback.
      return !card.binding && ![...watches.values()].some(other => other.matchingSchedule);
    }
    if (!scopedGemini(w)) return true;
    if (w.unbound || !w.target || card.target !== w.target) return false;
    if (card.binding) return isCardForWatchRun(w, card);
    return !visibleAndParked(hub.geminiStore.state).some(r => isWatchableRun('gemini', r, true)
      && r.approval_target === w.target && key('gemini', r) !== w.key);
  }
  function canAllow(w, card) {
    if (!matchesGemini(w, card)) return false;
    if ((w.site && !w.siteAuto) || !unattended() || !attached(w) || w.card?.id !== card.id
        || !card.autoKey || !chooseAutoAction(card) || card.manual || card.unassigned) return false;
    if (card.binding && isStoppedBoundTurn(w.provider, card.binding)) return false;
    if (w.siteAuto || w.unbound) return true;
    const state = hub[w.provider + 'Store'].state;
    const current = state.runs[w.run.thread_id];
    const message = state.messages?.findLast(m => m.role === 'user' && m.thread_id === current?.thread_id
      && m.turn_id === current?.turn_id);
    if (!current || !message || message.stopped_at || message.replied_at || message.covered_by_turn_id
        || ['interrupted', 'expired', 'failed', 'timed_out'].includes(message.turn_status)) return false;
    return message.turn_status === 'working'
      || (w.provider === 'dots' && message.turn_status === 'pending' && message.delivery?.status === 'delivered')
      || (w.provider === 'gemini' && message.turn_status === 'pending' && !current.cooldown_wake_at
        && message.delivery?.status === 'delivered')
      || (w.provider === 'muse' && message.turn_status === 'pending' && current.status === 'waiting_hook');
  }

  function settingsChanged() {
    policyVersion++;
    if (hub) reconcile(hub);
    for (const w of watches.values()) {
      if ((w.site && !w.siteAuto) || w.busy || w.deciding || w.inspecting) continue;
      clearTimeout(w.timer);
      void scan(w);
    }
  }

  function warnUnknown(w) {
    const receipt = hub.reviewHistory?.read(w.provider, w.run);
    if (receipt?.state !== 'unknown') return;
    // A crash can leave no visible card. Use the same push identity on
    // recovery so the notification store can coalesce an earlier alert.
    const id = digest(JSON.stringify([w.key, 'unknown', receipt.updated_at]));
    if (w.unknownAlert === id) return;
    w.unknownAlert = id;
    notify(w.provider, w.run, { target: w.card?.target || w.target, id, manual: 'unknown' });
  }

  function idleWebsite(provider) {
    const state = hub?.[provider + 'Store']?.state;
    const auto = hub?.unattendedReview?.() === true;
    return !closed && providers.includes(provider) && !!hub?.[provider]?.enabled && state &&
      !visibleAndParked(state).some(r => isWatchableRun(provider, r, auto)) &&
      !state.interactions?.some(i => i.status === 'pending');
  }
  // After a restart a card may predate the first observation. Do not
  // attach it to a turn. An independent read can verify the website card
  // even when the sole active run never sent a textual approval hint.
  function websiteObservation(provider) {
    if (closed || !providers.includes(provider) || !hub?.[provider]?.enabled) return null;
    const state = hub[provider + 'Store']?.state;
    if (!state || state.interactions?.some(i => i.status === 'pending')) return null;
    const auto = hub?.unattendedReview?.() === true;
    const runs = visibleAndParked(state).filter(r => isWatchableRun(provider, r, auto));
    if (runs.length !== 1 || runs[0].approval_target) return null;
    const w = watches.get(key(provider, runs[0]));
    return w?.websiteCandidate && w.unverified && !w.unbound && !w.site
      && now() - w.observed <= interval + 4000
      && !seen.has(w.observation) && attached(w) ? w : null;
  }
  // During concurrent or pre-pickup work, a real web prompt may be
  // visible before its owner can be known. Share presence only, never
  // arguments, a target, a navigation control or a decision ticket.
  function unsupervised(provider) {
    if (closed || !hub?.[provider]?.enabled || candidates(hub, provider).length) return false;
    const state = hub[provider + 'Store']?.state;
    const auto = hub?.unattendedReview?.() === true;
    return !!state && visibleAndParked(state).some(r => isWatchableRun(provider, r, auto));
  }
  function attached(w) {
    if (closed || watches.get(w.key) !== w) return false;
    if (w.siteAuto) return unattended() && (w.unboundTabs ? unboundGeminiAuto() : idleWebsite(w.provider));
    if (w.unbound) return unsupervised(w.provider);
    if (w.site) return w.originWatch
      ? websiteObservation(w.provider) === w.originWatch && w.originWatch.observation === w.originalId
      : idleWebsite(w.provider);
    return candidates(hub, w.provider).some(r => key(w.provider, r) === w.key
      && (r.approval_target || '') === w.target);
  }
  function forget(w) {
    const unassigned = w.unbound || w.siteAuto || w.unverified;
    w.card = null;
    w.problem = '';
    w.unverified = false;
    w.websiteCandidate = false;
    w.observation = '';
    for (const [id, ticket] of tickets) if (ticket.watch === w) tickets.delete(id);
    const signalled = w.signalled;
    w.signalled = false;
    if (signalled) notify(w.provider, unassigned ? SITE_RUN : w.run, null);
  }
  function retire(w) {
    w.monitor?.abort();
    clearTimeout(w.timer);
    w.pendingVerify = null;
    w.pendingRetry = null;
    w.pendingDetect = '';
    w.cancelFollowUntil = 0;
    forget(w);
    if (watches.get(w.key) === w) watches.delete(w.key);
  }
  function cap(map, size) {
    while (map.size > size) map.delete(map.keys().next().value);
  }

  function unverified(w, result, detectedOnly) {
    const repeated = w.observation === result.id;
    if (!repeated) forget(w);
    w.lastVerified = null;
    w.observation = result.id;
    w.observed = now();
    w.unverified = detectedOnly ? { evidence: result.manual } : { evidence: 'review' };
    w.websiteCandidate = !result.unassigned && !result.binding && !result.seq && !!result.page
      && (w.provider === 'muse' || result.source === w.provider)
      && Boolean(result.data || result.navigation?.openReview);
    // No original text or controls on an unassigned notification.
    // The first poll after a browser/server restart may already find a
    // request. Alert the owner even when attribution is impossible, without
    // announcing it twice when the Gemini CWeb monitor has a confirmed card.
    const reported = w.provider === 'gemini'
      && ((w.run.approval_card && w.run.approval_confirmed)
        || (!String(w.run.thread_id || '').startsWith('cweb_') && hub?.geminiStore?.pendingCard?.(w.run)));
    if (!w.signalled && (!w.site || (w.siteAuto && result.manual !== 'dialog'))
        && (w.unbound || detectedOnly || (repeated && w.websiteCandidate && !reported))
        && result.manual !== 'recovery') {
      w.signalled = true;
      notify(w.provider, null, { id: result.id, unassigned: true, manual: w.unverified.evidence });
    }
  }

  function handlingWebsite(w) {
    const site = watches.get('website:' + w.provider);
    return site?.originWatch === w && (site.deciding || site.inspecting);
  }
  function recheck(w) {
    const source = w.originWatch || (!w.site && w);
    if (!source || !attached(source)) return;
    source.followUntil = now() + 6500;
    if (!source.busy) {
      clearTimeout(source.timer);
      void scan(source);
    }
  }
  function shouldDeferDetectedOnly(w, result, autoMode) {
    if (!autoMode || w.problem || w.signalled || result.data || result.autoKey) return false;
    if (w.siteAuto ? result.manual !== 'review' : (result.manual !== 'review' && result.manual !== 'dialog')) return false;
    if (w.pendingDetect) return false;
    w.pendingDetect = result.id;
    return true;
  }
  function lostView(w) {
    w.pendingDetect = '';
    w.page = '';
    w.cleanPages = [];
    // A failed read cannot clear a queued warning about a spent click.
    // These cards have no live decision ticket.
    if (w.problem !== 'still_open' && w.problem !== 'unknown') forget(w);
  }
  function pushCheck(w, card) {
    if (w.problem !== 'still_open' || !card.page) return {};
    const { provider, target, site, unboundTabs } = w;
    const { page, nativeKey } = card;
    return { beforePush: async () => {
      try {
        const excludeTargets = unboundTabs && provider === 'gemini'
          ? hub.geminiStore?.channels?.boundTargets?.() : undefined;
        // Read only, never expand prompts, restore a tab or submit a choice.
        const scan = await visit(provider, target, null, {
          inTurn: !site, expand: false, unattended: true, peek: true,
          ...(excludeTargets ? { excludeTargets } : {}),
        });
        if (!scan) return true;
        if (!scan.id) return !(scan.pages || [scan.page]).includes(page);
        return !(scan.page === page && nativeKey && scan.nativeKey && scan.nativeKey !== nativeKey);
      } catch { return true; }
    } };
  }
  async function scan(w) {
    if (w.busy || w.deciding || w.inspecting || !attached(w)) return;
    clearTimeout(w.timer);
    w.busy = true;
    let fastRecheck = false;
    let slowRetryRecheck = false;
    let verifyRecheck = false;
    try {
      if (handlingWebsite(w)) return;
      w.monitor ??= new AbortController();
      const autoMode = unattended();
      const discover = scopedGemini(w) && !w.target && !w.unbound;
      // Prefer the rule's own link, including when its tab is closed. Keep
      // exact live-card discovery available while reading the schedule.
      if (discover && canRestore() && hub.gemini.matchReviewPath && (!w.nextLookup || now() >= w.nextLookup)) {
        w.nextLookup = now() + 60_000;
        w.matchingSchedule = true;
        void hub.gemini.matchReviewPath(w.run, () => canRestore() && attached(w))
          .catch(() => {}) // Sleeping browser or no unique rule. Manual linking remains available.
          .finally(() => { w.matchingSchedule = false; });
      }
      if (w.unboundTabs && [...watches.values()].some(other => other.matchingSchedule)) return;
      const excludeTargets = (discover || w.unboundTabs) && w.provider === 'gemini'
        ? hub.geminiStore?.channels?.boundTargets?.() : undefined;
      const result = await visit(w.provider, w.target, null, {
        inTurn: !w.site, expand: !w.unbound || autoMode, lifetime: w.monitor.signal,
        ...(discover ? { geminiOwner: { thread: w.run.thread_id, turn: w.run.turn_id } } : {}),
        ...(excludeTargets ? { excludeTargets } : {}),
        unattended: autoMode,
        allowRestore: !discover && !w.unbound && !w.site ? () => canRestore() && attached(w) && !w.deciding && !w.inspecting : undefined,
      });
      if (!attached(w) || w.deciding || w.inspecting || handlingWebsite(w)) return;
      if (discover) {
        // Learning retires this watch. Only a fresh scan on the pinned
        // target can create a ticket or make an automatic decision.
        if (result?.binding && !result.manual && !result.unassigned && canRestore()) hub.gemini.learnReviewPath(w.run, result);
        return;
      }
      if (result?.id && !result.connectionOnly && !matchesGemini(w, result)) return lostView(w);
      if (!result || (w.target && !autoMode && result.target !== w.target)
          || (w.originWatch && (result.id !== w.originalId || result.unassigned || result.binding))) {
        return lostView(w);
      }
      if (!result.id) {
        const cleanPages = result.pages || [result.page].filter(Boolean);
        const busyPages = result.busyPages || (result.busyPage ? [result.busyPage] : []);
        if (result.confirmedClosed?.length) {
          for (const reqKey of result.confirmedClosed) {
            const matchedPv = w.pendingVerify?.autoKey === reqKey ? w.pendingVerify : null;
            hub.reviewHistory?.confirmClosed?.(w.provider, reqKey, matchedPv?.targetRun || null, matchedPv?.reserveKey || '');
          }
        }
        if (busyPages.length && !cleanPages.length) {
          if (w.pendingVerify && busyPages.includes(w.pendingVerify.page) && now() < (w.pendingVerify.until || 0)) {
            verifyRecheck = true;
          }
          return;
        }
        if (w.card?.page && !cleanPages.includes(w.card.page) && ['still_open', 'unknown'].includes(w.problem)) {
          return lostView(w);
        }
        w.pendingDetect = '';
        w.cancelFollowUntil = 0;
        for (const page of cleanPages) recentlyClosed.delete(page);
        if (w.pendingVerify) {
          const pv = w.pendingVerify;
          if (pv.page && cleanPages.includes(pv.page)) {
            w.pendingVerify = null;
            if (!result.confirmedClosed?.includes(pv.autoKey)) {
              hub.reviewHistory?.settleSubmitted?.(w.provider, pv.targetRun, pv.reserveKey);
            }
            if (isAttributedRun(pv.targetRun)) {
              recordDecision(hub[w.provider + 'Store']?.state, pv.targetRun, new Date(now()).toISOString());
            }
            w.followUntil = now() + 6500;
          } else if (pv.page && busyPages.includes(pv.page) && now() < (pv.until || 0)) {
            verifyRecheck = true;
          }
        }
        if (w.pendingRetry) {
          const pr = w.pendingRetry;
          w.pendingRetry = null;
          if (isAttributedRun(pr.targetRun)) hub.reviewHistory?.observe(w.provider, pr.targetRun, 'cleared');
        }
        forget(w);
        w.page = result.pages || result.page;
        w.cleanPages = cleanPages;
        if (!w.unbound && !w.site) hub.reviewHistory?.observe(w.provider, w.run, 'cleared');
        return;
      }
      // A missing tab is a connection status, never an approval or a
      // notification. An owner can reconnect it without authorizing a task.
      if (result.connectionOnly) {
        if (w.site || w.unbound || !canRestore()) { forget(w); return; }
        if (w.card?.id !== result.id) forget(w);
        w.page = '';
        w.cleanPages = [];
        w.card = { ...result, observed: now() };
        if (result.manual === 'restoring') w.followUntil = now() + 4500;
        return;
      }
      // In unattended mode, automatically open Muse background review badges
      // ("1 task needs review" -> Review) so the underlying card can be allowed.
      if (autoMode && (!w.site || w.siteAuto) && result.manual === 'background'
          && result.navigation?.openReview && !result.navigation.openReview.disabled && !autoOpened.has(result.id)) {
        autoOpened.add(result.id);
        capSet(autoOpened, 128);
        const version = policyVersion;
        const canApply = () => policyVersion === version && unattended() && attached(w);
        const opened = await visit(w.provider, w.target,
          { action: 'openReview', id: result.id, navigate: true, canApply },
          { inTurn: !w.site, lifetime: w.monitor.signal, unattended: true }).catch(() => null);
        if (opened?.navigated) {
          forget(w);
          w.followUntil = now() + 4500;
          fastRecheck = true;
          return;
        }
      }
      // Never attach an old pending card to a newly picked-up conversation.
      // Normal ChatGPT chats share the host with Dots. In strict/manual mode
      // do not transfer a card across those surfaces; in full unattended mode
      // standalone ChatGPT approvals are allowed when autoKey is verified.
      if (!w.site && w.provider === 'dots' && result.source === 'chatgpt' && !(autoMode && result.autoKey)) {
        forget(w);
        w.lastVerified = null;
        w.page = '';
        return;
      }
      const detectedOnly = ['review', 'dialog', 'multiple', 'popup', 'native', 'group', 'background', 'recovery'].includes(result.manual);
      if (shouldDeferDetectedOnly(w, result, autoMode)) {
        fastRecheck = true;
        return;
      }
      if (result.autoKey || result.data) w.pendingDetect = '';
      if ((w.unbound && !(autoMode && result.autoKey && !result.unassigned)) || result.unassigned) {
        w.cleanPages = [];
        if (result.unassigned && !detectedOnly) { forget(w); return; }
        if (result.unassigned && (result.page || result.pages)) w.page = result.pages || result.page;
        if (!result.binding && (result.data || detectedOnly) && !consumed(result) && !seen.has(result.id)) {
          unverified(w, result, detectedOnly);
        } else forget(w);
        return;
      }
      const own = result.binding;
      if (own && !w.unbound && !w.siteAuto
          && (w.site || own.thread !== w.run.thread_id || own.turn !== w.run.turn_id || own.provider !== w.provider)) {
        forget(w);
        w.lastVerified = null;
        w.cleanPages = [];
        return;
      }
      if (own && (w.unbound || w.siteAuto) && isStoppedBoundTurn(w.provider, own)) {
        forget(w);
        return;
      }
      // A website-initiated request has no OWeb turn. Keep it separate from
      // every conversation. It can only be read on the matching provider.
      if (w.site && !result.data && !detectedOnly) { forget(w); return; }
      const owner = seen.get(result.id);
      const notice = result.manual === 'owner' || result.manual === 'blocked';
      const seq = notice && !w.site && !w.unbound && w.provider === 'muse' && hub.museStore?.state?.messages?.findLast(m => m.role === 'user'
        && m.thread_id === w.run.thread_id && m.turn_id === w.run.turn_id)?.doorbell_seq;
      if (notice && !w.siteAuto && (!seq || seq !== result.seq)) {
        forget(w);
        return;
      }
      // An already verified request can come back in a new document of
      // this very tab. Do not transfer an old ticket
      // or evidence from a separate website, ambiguous scan or another turn.
      const resumed = !w.site && result.data && result.continuity
        && result.continuity === w.lastVerified?.key && now() - w.lastVerified.at <= 60000;
      const observed = resumed || (Array.isArray(w.page) ? w.page.includes(result.page) : !!w.page && w.page === result.page);
      if (w.problem && w.card?.id === result.id && consumed(result)) {
        w.card.observed = now();
        return;
      }
      if (['unknown', 'still_open'].includes(w.problem) && result.autoKey
          && w.card?.autoKey === result.autoKey) {
        for (const id of spentKeys(result)) spent.add(id);
        cap(spent, 512);
        w.card = { ...result, observed: now() };
        return;
      }
      if (w.problem === 'changed' && result.autoKey && w.card?.autoKey === result.autoKey
          && !changedRetries.has(automaticKey(w, result))
          && !changedRetries.has(digest(JSON.stringify([automaticKey(w, result), result.requestKey || result.id])))) {
        for (const [id, ticket] of tickets) if (ticket.watch === w && ticket.id !== result.id) tickets.delete(id);
        w.card = { ...result, observed: now() };
        return;
      }
      const targetRun = resolveRun(w, result);
      // A site may briefly disable its buttons, then re-enable the same
      // request after a failed submission. Never silently discard that
      // signal as an already spent owner ticket, and never send it twice.
      const previous = (!w.site || w.siteAuto) && result.autoKey
        && (hub.reviewHistory?.unresolved?.(w.provider, targetRun, result.autoKey)
          || (result.legacyKey && hub.reviewHistory?.previousAttempt(w.provider, result.legacyKey))
          || hub.reviewHistory?.previousAttempt(w.provider, automaticKey(w, result), targetRun));
      const returned = previous && previous !== 'changed' && previous !== 'sending';
      const allowColdAuto = autoMode && Boolean(result.autoKey) && !result.manual;
      // A receipt from this exact turn can restore a read-only warning.
      // It can never restore a decision ticket or authorize a new click.
      if ((consumed(result) && !returned) || (owner && owner !== w.key)
          || (!w.site && !w.unbound && !own && !w.target && !owner && !seq && !observed && !returned && !allowColdAuto)) {
        if (!owner && !consumed(result)) unverified(w, result, detectedOnly);
        else { w.lastVerified = null; forget(w); }
        return;
      }
      if (w.card?.id !== result.id) forget(w);
      w.card = { ...result, observed: now() };
      if (seq || own || w.target || resumed || allowColdAuto) w.page = result.page;
      if (!w.site && result.data && result.continuity) w.lastVerified = { key: result.continuity, at: now() };
      else if (result.manual === 'multiple') w.lastVerified = null;
      if (!owner && !w.originWatch) {
        seen.set(result.id, w.key);
        cap(seen, 512);
      }
      // The same claim and final browser preflight protect both paths. An
      // approval hint or a caller-provided URL never arms a page by itself.
      if ((!w.site || w.siteAuto) && result.autoKey && hub.reviewHistory) {
        const outcome = await automaticDecision(w, result, previous, targetRun);
        if (!attached(w) || outcome === 'closed') return;
        if (outcome === 'expanding' || outcome === 'retrying') { fastRecheck = true; return; }
        if (outcome === 'retrying_slow') { slowRetryRecheck = true; return; }
        if (outcome === 'verifying') { verifyRecheck = true; return; }
        if (outcome) w.problem = outcome;
      } else if (w.pendingVerify) {
        w.pendingVerify = null;
      }
      if (!w.site && !w.unbound && !w.problem && targetRun === w.run) hub.reviewHistory?.observe(w.provider, targetRun, 'manual');
      // The Gemini index probe owns the standalone chat only. A worker
      // must receive both the manual notice and the next verified
      // card from this same observer, even if the card index is unchanged.
      const geminiCweb = w.provider === 'gemini'
        && (result.binding?.provider === 'gemini' || /^cweb\s+chatgpt\b/i.test(result.data?.title || ''));
      if (w.siteAuto || w.unbound) {
        // On an idle website with no active OWeb turn, suppress generic UI
        // dialogs that carry no approval signal, but still alert for real
        // auto-allow failures, verified non-auto cards, and unparsed approval
        // or auth/2FA/CAPTCHA surfaces (review/multiple/group/native/popup).
        const shouldNotify = w.siteAuto
          ? Boolean(w.problem || notice || (result.data && !result.autoKey)
            || (detectedOnly && result.manual !== 'dialog' && result.manual !== 'recovery'))
          : Boolean(w.problem || detectedOnly || notice || !result.autoKey);
        if (!w.signalled && shouldNotify && result.manual !== 'recovery') {
          w.signalled = true;
          if (w.problem === 'still_open') w.cancelFollowUntil = now() + 2500;
          const id = w.problem && result.autoKey ? digest(JSON.stringify([w.key, result.autoKey])) : result.id;
          notify(w.provider, null, { id, unassigned: true, manual: w.problem || result.manual || 'review', ...pushCheck(w, result) });
        }
        return;
      }
      if (!w.site && (!geminiCweb || w.run.thread_id.startsWith('cweb_') || unattended() || w.problem) && !w.signalled) {
        w.signalled = true;
        if (w.problem === 'still_open') w.cancelFollowUntil = now() + 2500;
        if (w.problem === 'unknown') return warnUnknown(w);
        const id = w.problem && result.autoKey ? digest(JSON.stringify([w.key, result.autoKey])) : result.id;
        notify(w.provider, w.run, { target: result.target, id, manual: w.problem || result.manual, ...pushCheck(w, result) });
      }
    } catch {
      lostView(w);
    } finally {
      w.busy = false;
      if ((!w.site || w.siteAuto) && attached(w) && !w.deciding && !w.inspecting) {
        const cancelWindow = w.cancelFollowUntil > now();
        const following = fastRecheck || slowRetryRecheck || verifyRecheck || cancelWindow
          || (w.followUntil > now() && !w.card?.data && !w.websiteCandidate);
        const delay = fastRecheck ? Math.min(interval, 400)
          : slowRetryRecheck ? Math.min(interval, 2000)
          : verifyRecheck ? Math.min(interval, 2000)
          : cancelWindow ? Math.min(interval, 600)
          : following ? Math.min(interval, 800) : interval;
        w.timer = setTimeout(() => void scan(w), delay);
        w.timer.unref?.();
      }
    }
  }

  function reconcile(source) {
    if (closed) return;
    hub = source;
    const clean = new Map();
    for (const w of watches.values()) if (!attached(w)) {
      // A progress update can supply the target after the first empty
      // scan. Keep only the same turn's verified document identities,
      // never a ticket, an existing card or an unassigned observation.
      if (!w.site && !w.unbound && !w.card && !w.unverified && w.cleanPages?.length) {
        clean.set(w.key, w.cleanPages);
      }
      retire(w);
    }
    for (const provider of providers) {
      if (unsupervised(provider)) {
        const id = 'unassigned:' + provider;
        if (!watches.has(id)) {
          const watch = { key: id, provider, run: {}, unbound: true, target: '', page: '', card: null };
          watches.set(id, watch);
          void scan(watch);
        }
        continue;
      }
      for (const run of candidates(hub, provider)) {
        const id = key(provider, run);
        const existing = watches.get(id);
        if (existing) { existing.run = run; continue; }
        const watch = { key: id, provider, run, target: run.approval_target || '', page: clean.get(id) || '', card: null,
          cleanPages: clean.get(id) || [] };
        watches.set(id, watch);
        warnUnknown(watch);
        void scan(watch);
      }
      if (unattended() && idleWebsite(provider)) {
        const id = 'site-auto:' + provider;
        if (!watches.has(id)) {
          const watch = { key: id, provider, run: SITE_RUN, site: true, siteAuto: true, target: '', page: '', card: null };
          watches.set(id, watch);
          void scan(watch);
        }
      } else if (provider === 'gemini' && unboundGeminiAuto()) {
        const id = 'unbound-auto:gemini';
        if (!watches.has(id)) {
          const watch = { key: id, provider, run: SITE_RUN, site: true, siteAuto: true, unboundTabs: true, target: '', page: '', card: null };
          watches.set(id, watch);
          void scan(watch);
        }
      }
    }
  }

  // On demand only. A raw CDP read does not start a sleeping browser.
  // No native request is copied to the message store or associated with a
  // fabricated task. One short-lived watch is shared by the owner's devices.
  async function readWebsite(session, provider) {
    if (session && providers.includes(provider) && unsupervised(provider)) return issue(session, watches.get('unassigned:' + provider));
    if (session && providers.includes(provider) && unattended()) {
      const autoWatch = watches.get('site-auto:' + provider);
      if (autoWatch && attached(autoWatch)) {
        if (!autoWatch.pending && !autoWatch.busy && !autoWatch.deciding && (!autoWatch.checked || now() - autoWatch.checked >= 1500)) {
          autoWatch.checked = now();
          autoWatch.pending = scan(autoWatch).finally(() => { autoWatch.pending = null; });
        }
        await autoWatch.pending;
        return issue(session, autoWatch);
      }
    }
    const originWatch = websiteObservation(provider);
    if (!session || (!originWatch && !idleWebsite(provider))) return { status: 200, state: 'unavailable' };
    const id = 'website:' + provider;
    let w = watches.get(id);
    if (w && !attached(w)) { retire(w); w = null; }
    if (!w) {
      w = { provider, key: id, site: true, target: '', run: {}, card: null, page: '',
        originWatch, originalId: originWatch?.observation };
      watches.set(id, w);
    }
    if (!w.pending && (!w.checked || now() - w.checked >= 1500)) {
      w.checked = now();
      w.pending = scan(w).finally(() => { w.pending = null; });
    }
    await w.pending;
    if (attached(w)) {
      clearTimeout(w.timer);
      w.timer = setTimeout(() => retire(w), 70000);
      w.timer.unref?.();
    }
    return issue(session, w);
  }

  function read(session, input) {
    const { provider, threadId, turnId } = input;
    if (!session || !providers.includes(provider) || !SAFE_THREAD_ID.test(threadId || '')
        || !/^[\w-]{1,160}$/.test(turnId || '')) return stale;
    const scoped = watches.get(key(provider, { thread_id: threadId, turn_id: turnId }));
    if (scoped) return issue(session, scoped);
    const current = hub?.[provider + 'Store']?.state?.runs?.[threadId];
    return issue(session, current?.turn_id === turnId && isNativeApprovalActiveRun(current)
      ? watches.get('unassigned:' + provider) : null);
  }
  function issue(session, w) {
    const result = current(session, w);
    if (!session || !w || w.unbound || !attached(w)) return result;
    const review = !w.site && hub.reviewHistory?.read(w.provider, w.run);
    if (review && (review.auto_submitted || ['sending', 'unknown', 'changed'].includes(review.state))) {
      result.nativeReview = review;
    }
    const slot = deliveryKey(digest(session), w);
    const last = deliveries.get(slot);
    if (last?.expires > now()) result.recentDecision = { state: last.state, website: last.website, ref: last.ref };
    else if (last) deliveries.delete(slot);
    return result;
  }
  function current(session, w) {
    if (w?.problem && w.card && attached(w) && consumed(w.card) && now() - w.card.observed <= interval + 4000) {
      return { status: 200, state: 'manual', reason: w.problem, target: w.card.target };
    }
    if (w?.unverified && attached(w) && now() - w.observed <= interval + 4000) {
      return { status: 200, state: 'manual', reason: 'unverified', ...w.unverified,
        ...(websiteObservation(w.provider) === w ? { websiteAvailable: true } : {}) };
    }
    if (!w || !attached(w) || w.unbound || !w.card || consumed(w.card)
        || now() - w.card.observed > interval + 4000) return { status: 200, state: 'unavailable' };
    const meta = {
      ...(w.card.surface ? { surface: w.card.surface } : {}),
      ...(w.card.navigation ? { navigation: w.card.navigation } : {}),
    };
    const manual = w.card.manual && { status: 200, state: 'manual', reason: w.card.manual, target: w.card.target,
      ...(w.site ? { website: true, source: w.card.source } : {}), ...meta };
    if (manual && !w.card.navigation) return manual;
    for (const [id, t] of tickets) if (t.expires <= now()) tickets.delete(id);
    const client = digest(session);
    let ticket;
    for (const [id, t] of tickets) {
      if (t.client === client && t.watch === w && t.id === w.card.id && t.expires > now() + 10000) {
        ticket = id;
        break;
      }
    }
    if (!ticket) {
      ticket = randomUUID();
      // Two tabs in the same login may share this ticket but choose
      // opposite actions. An acknowledgement must match the actual one.
      const refs = {};
      for (const action of Object.keys(w.card.data || {})) {
        if (isReviewChoice(action) && w.card.data[action]) refs[action] = randomUUID();
      }
      tickets.set(ticket, { client, watch: w, refs, id: w.card.id, expires: now() + 60000 });
      cap(tickets, 256);
    }
    if (manual) return { ...manual, ticket };
    return { status: 200, state: 'ready', ticket, receiptRefs: tickets.get(ticket).refs,
      card: w.card.data, target: w.card.target, website: !!w.site, ...meta,
      ...(w.site && w.provider === 'dots' && w.card.source ? { source: w.card.source } : {}) };
  }

  // A separate owner gesture may reveal a waiting background task, page
  // through a Muse deck or toggle permission options. Invalidate old tickets.
  async function navigate(session, { ticket, action }, allowed = () => true) {
    const t = tickets.get(ticket);
    if (!session || !t || t.client !== digest(session) || !['openReview','next','previous','more','reconnect'].includes(action)) return stale;
    const w = t.watch;
    const entry = w.card?.navigation?.[action];
    const canApply = () => allowed() && attached(w) && now() < t.expires
      && w.card?.id === t.id && !consumed(w.card) && tickets.get(ticket) === t;
    const reconnect = action === 'reconnect';
    if ((reconnect ? !w.card?.connectionOnly || !canRestore() : action === 'more' ? !w.card?.data : w.provider !== 'muse')
        || !entry || entry.disabled || w.deciding || w.inspecting || !canApply()) return stale;
    w.inspecting = true;
    clearTimeout(w.timer);
    for (const [id, old] of tickets) {
      if (old.watch !== w) continue;
      if (old !== t) tickets.delete(id);
    }
    try {
      const r = await visit(w.provider, w.target, { action, id: t.id, navigate: true, canApply }, {
        inTurn: !w.site, lifetime: w.monitor.signal, allowRestore: reconnect ? canRestore : undefined,
      });
      if (!canApply() || !r?.navigated) return stale;
      return { status: 200, state: 'navigated' };
    } catch {
      return { status: 502, state: 'unknown' };
    } finally {
      w.inspecting = false;
      forget(w);
      w.checked = 0;
      if (w.site) {
        recheck(w);
        w.timer = setTimeout(() => retire(w), 70000);
        w.timer.unref?.();
      } else if (attached(w) && !w.busy) {
        w.timer = setTimeout(() => void scan(w), 250);
        w.timer.unref?.();
      }
    }
  }

  // Preview is not a decision. No ticket is consumed and a simultaneous
  // approval cannot act on the host page while its details dialog is open.
  async function details(session, { ticket }, allowed = () => true) {
    const t = tickets.get(ticket);
    if (!session || !t || t.client !== digest(session)) return stale;
    const w = t.watch;
    const canApply = () => allowed() && attached(w) && now() < t.expires &&
      w.card?.id === t.id && !consumed(w.card) && tickets.get(ticket) === t;
    if (!canApply() || w.deciding || w.inspecting || w.provider !== 'dots' || !w.card.data?.detailsLabel) return stale;
    w.inspecting = true;
    clearTimeout(w.timer);
    try {
      const result = await visit(w.provider, w.target, { action: 'details', id: t.id, canApply }, { inTurn: !w.site, lifetime: w.monitor.signal });
      if (!canApply() || !result) return stale;
      if (!result.args) return { status: 200, state: 'unavailable' };
      return { status: 200, state: 'details', args: result.args };
    } catch {
      return { status: 200, state: 'unavailable' };
    } finally {
      w.inspecting = false;
      if (attached(w) && w.site) {
        clearTimeout(w.timer);
        w.timer = setTimeout(() => retire(w), 70000);
        w.timer.unref?.();
      } else if (attached(w) && !w.busy) {
        w.timer = setTimeout(() => void scan(w), 500);
        w.timer.unref?.();
      }
    }
  }

  async function automaticDecision(w, card, previous, targetRun = resolveRun(w, card)) {
    const version = policyVersion;
    const history = hub.reviewHistory;
    const baseKey = automaticKey(w, card);
    let reserveKey = baseKey;
    let prior = previous;
    let retryChanged = false;
    if (w.pendingVerify) {
      const pv = w.pendingVerify;
      if (pv.baseKey === baseKey) {
        prior = 'submitted';
      } else if (pv.page && pv.page === card.page) {
        w.pendingVerify = null;
        history.settleSubmitted?.(w.provider, pv.targetRun, pv.reserveKey);
        if (isAttributedRun(pv.targetRun)) {
          recordDecision(hub[w.provider + 'Store']?.state, pv.targetRun, new Date(now()).toISOString());
        }
      }
    }
    if (w.pendingRetry && w.pendingRetry.baseKey !== baseKey) {
      w.pendingRetry = null;
    }
    // A brand-new DOM node with identical visible text after the previous
    // card verified closed (e.g. a second status check in the same turn) is
    // a fresh request when the platform does not supply a native request ID.
    if (card.page && recentlyClosed.get(card.page) === card.autoKey) prior = 'submitted';
    if (prior === 'closed' && !card.nativeKey && !consumed(card)) {
      reserveKey = digest(JSON.stringify([baseKey, card.requestKey || card.id]));
      prior = history.previousAttempt(w.provider, reserveKey, targetRun);
    }
    // Newly mounted controls with identical content are not a second
    // request unless the platform supplies a different native identifier.
    if (prior && prior !== 'changed') {
      // A new document can show the same native request after a restart.
      // Keep uncertain delivery visible without issuing another ticket.
      for (const id of spentKeys(card)) spent.add(id);
      cap(spent, 512);
      const state = prior === 'sending' || prior === 'unknown' ? 'unknown' : 'still_open';
      history.observe(w.provider, targetRun, state);
      return state;
    }
    if (prior === 'changed') {
      const retry = changedRetries.get(reserveKey);
      if (retry && retry.lastId !== card.id && retry.count < 3) {
        retryChanged = true;
      } else if (retry && retry.lastId === card.id && retry.count < 3 && (retry.samePolls || 0) < 1
          && policyVersion === version && unattended() && attached(w)) {
        retry.samePolls = (retry.samePolls || 0) + 1;
        w.pendingRetry = { baseKey, reserveKey, targetRun };
        w.followUntil = now() + 4500;
        return 'retrying_slow';
      } else {
        changedRetries.delete(reserveKey);
        w.pendingRetry = null;
        history.observe(w.provider, targetRun, 'changed');
        return 'changed';
      }
    }
    if (!canAllow(w, card)) return '';
    // If the platform hides "Always allow" / "Allow for this session" inside
    // a collapsed split menu, expand it once before deciding so we can prefer
    // lasting/session grants over one-time allow.
    const expandKey = card.requestKey || card.id;
    if (!card.data?.always && !card.data?.session && card.navigation?.more
        && !card.navigation.more.expanded && !card.navigation.more.disabled && !autoExpanded.has(expandKey)) {
      autoExpanded.add(expandKey);
      capSet(autoExpanded, 128);
      const canApply = () => policyVersion === version && canAllow(w, card);
      const excludeTargets = w.unboundTabs && w.provider === 'gemini'
        ? hub.geminiStore?.channels?.boundTargets?.() : undefined;
      const expanded = await visit(w.provider, w.target,
        { action: 'more', id: card.id, navigate: true, canApply },
        { inTurn: !w.site, lifetime: w.monitor.signal, unattended: true, ...(excludeTargets ? { excludeTargets } : {}) }).catch(() => null);
      if (expanded?.navigated) {
        w.followUntil = now() + 4500;
        return 'expanding';
      }
    }
    const action = chooseAutoAction(card);
    if (!action) return '';
    const finish = history.reserve(w.provider, targetRun, reserveKey, { retryChanged, request: card.autoKey });
    if (!finish) {
      history.observe(w.provider, targetRun, 'manual');
      return 'review';
    }
    const canApply = () => policyVersion === version && canAllow(w, card);
    const { state } = await submit(w, card, action, canApply);
    if (state === 'changed') {
      const retry = changedRetries.get(reserveKey);
      const nextCount = (retry?.count || 0) + 1;
      if (nextCount < 3 && policyVersion === version && unattended() && attached(w)) {
        changedRetries.set(reserveKey, { lastId: card.id, count: nextCount, samePolls: 0 });
        cap(changedRetries, 128);
        finish('changed', { defer: true });
        w.pendingRetry = { baseKey, reserveKey, targetRun };
        w.followUntil = now() + 4500;
        return 'retrying';
      }
      changedRetries.delete(reserveKey);
      w.pendingRetry = null;
      finish('changed');
      return 'changed';
    }
    changedRetries.delete(reserveKey);
    w.pendingRetry = null;
    if (state === 'closed') {
      if (card.page && !card.nativeKey) {
        recentlyClosed.set(card.page, card.autoKey);
        cap(recentlyClosed, 512);
      }
      finish('closed');
      if (isAttributedRun(targetRun)) {
        recordDecision(hub[w.provider + 'Store']?.state, targetRun, new Date(now()).toISOString());
      }
      w.cleanPages = [card.page];
      forget(w);
      w.followUntil = now() + 6500;
      return state;
    }
    if (state === 'submitted') {
      finish('submitted', { defer: true });
      w.pendingVerify = { baseKey, reserveKey, targetRun, page: card.page, autoKey: card.autoKey, until: now() + 15000 };
      w.followUntil = now() + 4500;
      return 'verifying';
    }
    finish(state);
    return state;
  }

  async function decide(session, { ticket, action }, allowed = () => true) {
    const t = tickets.get(ticket);
    if (!session || !t || t.client !== digest(session) || !isReviewChoice(action) || !Object.hasOwn(t.refs, action)
        || now() >= t.expires || spent.has(t.id)) return stale;
    const w = t.watch;
    const canApply = () => allowed() && attached(w) && now() < t.expires && w.card?.id === t.id;
    if (w.inspecting || w.deciding || !canApply() || !matchesGemini(w, w.card) || !w.card.data || consumed(w.card)
        || !Object.hasOwn(w.card.data, action)) return stale;
    return submit(w, w.card, action, canApply, t);
  }

  async function submit(w, card, action, canApply, t = null) {
    if (w.deciding || w.inspecting || !canApply() || consumed(card)) return stale;
    // Claim the card across every signed-in device before the first await.
    // Do not retry a decision even on an unknown transport outcome.
    const claim = spentKeys(card);
    for (const id of claim) spent.add(id);
    w.deciding = true;
    cap(spent, 512);
    clearTimeout(w.timer);
    try {
      const excludeTargets = w.unboundTabs && w.provider === 'gemini'
        ? hub.geminiStore?.channels?.boundTargets?.() : undefined;
      const decision = { action, id: card.id, canApply: () => canApply() && matchesGemini(w, card), ...(!t ? { automatic: true, autoKey: card.autoKey } : {}) };
      const outcome = await visit(w.provider, w.target, decision, {
        inTurn: !w.site, lifetime: w.monitor.signal, unattended: !t || unattended(),
        ...(excludeTargets ? { excludeTargets } : {}),
      });
      if (!outcome?.sent) {
        // A negative preflight is proof that no click was sent. Invalidate
        // the old tickets, but allow a fresh scan and a NEW owner gesture.
        for (const id of claim) spent.delete(id);
        return stale;
      }
      w.lastVerified = null;
      const state = outcome.closed ? 'closed' : 'submitted';
      if (t) recordDelivery(t, state, action);
      return { status: 200, state };
    } catch {
      w.lastVerified = null;
      if (t) recordDelivery(t, 'unknown', action);
      return { status: 502, state: 'unknown' };
    } finally {
      w.deciding = false;
      if (t) {
        if (w.card?.id === t.id) forget(w);
        if (w.site) retire(w);
        recheck(w);
      }
    }
  }
  function stop() {
    closed = true;
    for (const w of watches.values()) retire(w);
    deliveries.clear();
    spent.clear();
    seen.clear();
    tickets.clear();
    autoOpened.clear();
    autoExpanded.clear();
    changedRetries.clear();
    recentlyClosed.clear();
    hub = null;
  }
  function hasOpenPrompt(provider) {
    for (const w of watches.values()) {
      if (w.provider === provider && (w.card || w.problem || w.deciding || w.inspecting || w.websiteCandidate)) return true;
    }
    return false;
  }
  return { read, readWebsite, details, navigate, decide, reconcile, settingsChanged, hasOpenPrompt, stop };
}

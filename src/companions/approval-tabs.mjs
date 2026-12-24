import { approvalSite } from './approval.mjs';
import { createHash } from 'node:crypto';

export const approvalHomes = Object.freeze({
  dots: 'https://chatgpt.com/dots',
  muse: 'https://muse.ai/',
  gemini: 'https://gemini.google.com/app',
});

const conversations = Object.freeze({
  dots: /^\/dots\/[\w-]{1,128}~[\w-]{1,128}$/,
  gemini: /^\/(?:u\/\d+\/)?app\/[\w-]{1,128}$/,
});

// Only server-side paths can be reopened. The viewer and push link carry
// opaque targets, never a caller-supplied destination or a private URL.
function conversationUrl(provider, path) {
  if (typeof path !== 'string' || !conversations[provider]?.test(path)) return '';
  return new URL(path, approvalHomes[provider]).href;
}

// Automatic recovery is deliberately narrower than manual navigation.
// No dashboard, generic ChatGPT chat, caller URL, query or fragment can
// become a background destination. A pinned turn cannot change targets.
export function reviewDestination(provider, paths, target, previous = '') {
  if (!paths || !Object.hasOwn(approvalHomes, provider)) return '';
  const preferred = provider === 'muse' ? approvalHomes.muse : conversationUrl(provider, paths[provider]);
  for (const url of [previous, preferred]) {
    const site = approvalSite(provider, url);
    if (!site || (target && target !== site.target)) continue;
    const parsed = new URL(url);
    if (url !== parsed.origin + parsed.pathname || parsed.origin !== new URL(approvalHomes[provider]).origin) continue;
    if (companionPageKind(provider, url) === provider || url === approvalHomes.muse) return url;
  }
  return '';
}

// Called only after approvalSite has verified the HTTPS origin. A plain
// ChatGPT conversation is a different source from a Dots activity.
export function companionPageKind(provider, href) {
  const path = new URL(href).pathname.replace(/\/+$/, '');
  if (conversations[provider]?.test(path)) return provider;
  if (provider === 'dots') return /^\/dots(?:\/home)?$/.test(path) ? 'home' : 'chatgpt';
  if (provider === 'gemini') {
    if (/^\/(?:u\/\d+\/)?app$/.test(path)) return 'home';
    if (/^\/(?:u\/\d+\/)?scheduled$/.test(path)) return 'scheduled';
  }
  if (provider === 'muse' && /^\/(?:chat|chats|c)\/[\w-]+$/.test(path)) return 'muse';
  return 'other';
}

// Focus only. Repeated copies of the same conversation can share a
// shortcut, never an approval ticket. Different queries, fragments, titles
// or unscoped home pages may be separate work and stay distinguishable.
function viewerChoices(matches, provider, target, pinned) {
  const exact = target ? matches.filter(t => t.target === target) : [];
  if (exact.length || pinned) {
    matches = exact;
  } else if (provider !== 'muse') {
    const chats = matches.filter(t => t.kind === provider);
    matches = chats.length ? chats : matches.filter(t => t.kind === 'home');
  }
  const seen = new Set();
  return matches.filter(tab => {
    if (tab.kind !== provider) return true;
    const key = JSON.stringify([tab.url, tab.title]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The only browser operations here are listing, activating and opening a
// trusted companion page. No page scripting, input injection or approval actions.
export async function focusApprovalTab({ provider, target = '', choice = '', inline = false, binding = '', conversationPath = '', geminiPageClaimed, cdpUrl, fetchImpl, opening = new Map() }) {
  if (!Object.hasOwn(approvalHomes, provider) || (target && !/^[a-f0-9]{24}$/.test(target))) {
    return { error: 'INVALID_COMPANION', status: 400 };
  }
  const endpoint = new URL(cdpUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('CDP_NOT_LOCAL');
  async function command(path, method = 'GET') {
    const res = await fetchImpl(endpoint.origin + '/json/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) throw new Error('TAB_UNAVAILABLE');
    return res;
  }
  const conversation = conversationUrl(provider, conversationPath);
  const defaultTarget = conversation ? approvalSite(provider, conversation).target : '';
  // An explicit request (including one from an independent approval card)
  // always wins. Never silently substitute the default for another target.
  const pinned = Boolean(conversation && (!target || target === defaultTarget));
  const destination = pinned ? conversation : approvalHomes[provider];
  // A human open during background recovery should focus the restored
  // page, not create a second copy or mistake a background open for focus.
  await opening.get('background:' + destination)?.catch(() => {});
  const opened = { status: 200, mode: 'opened', ...(pinned ? { conversation: true } : {}) };
  const shared = (key, start) => {
    if (!opening.has(key)) opening.set(key, start().finally(() => opening.delete(key)));
    return opening.get(key);
  };
  // Coalesce discovery as well as creation. Two overlapping lists can
  // otherwise return the same stale snapshot on opposite sides of a PUT.
  // Always re-read the browser for an explicit choice.
  if (!choice && (pinned || !target) && opening.has(destination)) {
    await opening.get(destination);
    return opened;
  }
  const list = async () => (await command('list')).json();
  const raw = await (choice ? list() : shared('list', list));
  if (!Array.isArray(raw)) throw new Error('INVALID_TAB_LIST');
  const matches = [];
  for (const tab of raw) {
    if (tab?.type !== 'page' || !/^[\w-]{8,128}$/.test(tab.id)) continue;
    const site = approvalSite(provider, tab.url);
    if (!site) continue;
    // An unlinked channel must not jump into another channel's only open tab.
    if (provider === 'gemini' && !pinned && !target
        && geminiPageClaimed?.(new URL(tab.url).pathname.replace(/\/+$/, ''))) continue;
    // A tab may navigate to a different task on the same provider while the
    // chooser is open. Bind the owner's selection to the original page.
    const fingerprint = createHash('sha256').update(JSON.stringify([tab.id, tab.url])).digest('hex').slice(0, 24);
    matches.push({ id: tab.id, target: site.target, title: String(tab.title || site.host).slice(0, 130),
      url: tab.url, kind: companionPageKind(provider, tab.url), fingerprint });
  }
  const options = viewerChoices(matches, provider, target || defaultTarget, pinned);
  const missing = Boolean(target && !matches.some(t => t.target === target));
  const selected = choice ? options.find(t => t.id === choice && (!(inline || binding) || t.fingerprint === binding))
    : !missing && options.length === 1 ? options[0] : null;
  if (selected) {
    await command('activate/' + selected.id);
    return { status: 200, mode: 'activated' };
  }
  if (choice) return { status: 409, error: 'TAB_CHANGED' };
  if (options.length) {
    return { status: 200, mode: 'choose',
      ...(inline ? { targetMissing: missing } : {}),
      tabs: options.map(({ id, title, fingerprint, kind }, i) => {
        const repeated = options.some((other, j) => i !== j && other.title === title);
        return { id, title, ...(inline ? { binding: fingerprint } : {}),
          ...(repeated ? { ordinal: i + 1, kind } : {}) };
      }) };
  }
  await shared(destination, () => command('new?' + encodeURIComponent(destination), 'PUT'));
  return opened;
}

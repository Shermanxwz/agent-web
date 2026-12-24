import { setTimeout as wait } from 'node:timers/promises';
import { withPage } from './cdp.mjs';
import { reviewDestination } from './approval-tabs.mjs';

// Run only in our own temporary /scheduled tab. Read the active rule's
// filter and link, never conversation text, the prompt, or the email query.
export async function readGeminiScheduleRows() {
  const here = () => location.origin === 'https://gemini.google.com'
    && /^\/(?:u\/\d+\/)?scheduled$/.test(location.pathname);
  if (!here()) return null;
  const active = [...document.querySelectorAll('section.tasks-section')].filter(section =>
    /^(已启用|已啟用|enabled|active)$/i.test(section.querySelector('.section-title')?.textContent.trim()));
  if (active.length !== 1) return null;
  const rows = [...active[0].querySelectorAll('.schedules-list-item')];
  if (!rows.length) return null;
  if (rows.length > 32) return [];
  const pane = 'scheduled-tasks-side-pane.is-open';
  const result = [];
  const until = predicate => new Promise(resolve => {
    const done = () => { if (predicate()) { observer.disconnect(); clearTimeout(timer); resolve(true); } };
    const observer = new MutationObserver(done);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    const timer = setTimeout(() => { observer.disconnect(); resolve(false); }, 2000);
    done();
  });
  for (const row of rows) {
    const links = row.querySelectorAll('a.go-to-thread-button');
    const button = row.querySelector('button.schedules-list-item-primary-action[type=button]');
    const title = button?.querySelector('.schedules-list-item-title')?.textContent.trim();
    if (!here() || !row.isConnected || !title || button.form || links.length !== 1
        || document.querySelector(pane)) return [];
    const url = links[0].href;
    button.click();
    if (!await until(() => document.querySelector(pane + ' input.title-input')?.value.trim() === title
        && document.querySelector(pane + ' .frequency-card'))) return [];
    const panel = document.querySelector(pane);
    const close = panel.querySelector('.close-button button');
    if (!here() || !close || close.form || !row.isConnected || links[0].href !== url) return [];
    const filter = panel.querySelector('.frequency-card .event-trigger-info')?.textContent || '';
    const tags = [...filter.matchAll(/\bsubject:\s*"(\[CWEB-[\w-]+\])"/gi)];
    const tag = tags.length === 1 && (filter.match(/subject:/gi) || []).length === 1
      && !/-subject:|\bNOT\s+subject:/i.test(filter) ? tags[0][1] : '';
    result.push({ url, tag });
    close.click();
    if (!await until(() => !document.querySelector(pane))) return [];
  }
  return here() ? result : [];
}

// Never wake Chrome to enumerate rules or switch the owner's active tab.
// The browser endpoint, destination, and page to clean up are server-owned.
export async function listGeminiSchedulePages(config) {
  const port = Number(config.cloudBrowserRawCdpPort ?? process.env.CWEB_CLOUD_BROWSER_RAW_CDP_PORT ?? 19223);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('BROWSER_UNAVAILABLE');
  const addr = '127.0.0.1:' + port;
  const res = await fetch('http://' + addr + '/json/version', { redirect: 'error', signal: AbortSignal.timeout(2500) });
  const endpoint = new URL((await res.json()).webSocketDebuggerUrl);
  if (!res.ok || !/^\/devtools\/browser\/[\w-]{8,128}$/.test(endpoint.pathname)) throw Error('BROWSER_UNAVAILABLE');
  return withPage(new WebSocket('ws://' + addr + endpoint.pathname), AbortSignal.timeout(21_000), async browser => {
    const { targetId } = await browser('Target.createTarget', { url: 'https://gemini.google.com/scheduled', background: true });
    if (!/^[\w-]{8,128}$/.test(targetId)) throw Error('BROWSER_UNAVAILABLE');
    try {
      const signal = AbortSignal.timeout(15_000);
      return await withPage(new WebSocket('ws://' + addr + '/devtools/page/' + targetId), signal, async call => {
        const expression = '(' + readGeminiScheduleRows.toString() + ')()';
        // The initial empty document can be replaced while CDP attaches.
        for (let attempt = 0; attempt < 35; attempt++) {
          await wait(250, undefined, { signal });
          const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
            .catch(e => { if (e.message !== 'REVIEW_UNAVAILABLE') throw e; });
          if (Array.isArray(r?.result?.value)) return r.result.value;
        }
        return [];
      });
    } finally {
      await browser('Target.closeTarget', { targetId });
    }
  });
}

export function uniqueScheduledPath(rows, tag) {
  const matches = rows.filter(r => r.tag === tag);
  if (!tag || matches.length !== 1) return '';
  const url = matches[0].url;
  if (!url || reviewDestination('gemini', {}, '', url) !== url) return '';
  const path = new URL(url).pathname;
  const key = path.split('/').at(-1);
  return rows.some(r => r !== matches[0] && r.url?.split('/').at(-1) === key) ? '' : path;
}

import { createHash, randomUUID } from 'node:crypto';

const hash = keys => createHash('sha256').update(JSON.stringify(keys)).digest('hex');

// Alert/confirm/prompt block the renderer. A later DOM read cannot tell
// that apart from an unresponsive tab, and Chrome does not replay opening
// events to late subscribers. Only subscribe while a watch is in use.
export function browserPrompts({ addr, Socket }) {
  const groups = new WeakMap();
  function observe(tabs, lifetime, { keepAwake = false } = {}) {
    if (!lifetime || lifetime.aborted) return;
    let entries = groups.get(lifetime);
    if (!entries) {
      entries = new Map();
      groups.set(lifetime, entries);
      lifetime.addEventListener('abort', () => {
        for (const entry of entries.values()) entry.end();
        groups.delete(lifetime);
      }, { once: true });
    }
    const keep = new Set(tabs.map(t => t.id));
    for (const [id, entry] of entries) if (!keep.has(id)) entry.end();
    for (const tab of tabs) {
      const id = tab.id;
      const locationKey = hash([id, tab.url]);
      let entry = entries.get(id);
      if (entry && entry.locationKey !== locationKey) { entry.end(); entry = null; }
      if (!entry) {
        const socket = new Socket('ws://' + addr + '/devtools/page/' + id);
        entry = {
          locationKey, page: '', modal: '',
          open: false, seq: 1, wantAwake: Boolean(keepAwake), focusEmulated: false,
          wake() {
            entry.wantAwake = true;
            if (!entry.open || entry.focusEmulated || entries.get(id) !== entry) return;
            entry.focusEmulated = true;
            try {
              socket.send(JSON.stringify({
                id: ++entry.seq,
                method: 'Emulation.setFocusEmulationEnabled',
                params: { enabled: true },
              }));
            } catch {
              entry.focusEmulated = false;
            }
          },
          end() {
            clearTimeout(entry.timer);
            if (entries.get(id) !== entry) return;
            entries.delete(id);
            entry.modal = '';
            entry.open = false;
            socket.close();
          },
        };
        entries.set(id, entry);
        socket.onerror = socket.onclose = entry.end;
        socket.onopen = () => {
          if (entries.get(id) !== entry) return;
          entry.open = true;
          socket.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
          if (entry.wantAwake) entry.wake();
        };
        socket.onmessage = ({ data }) => {
          // Ignore resource events. Never copy dialog text, defaults or
          // credentials, and never answer or dismiss a page dialog here.
          if (!data.includes('javascriptDialog') && !data.includes('frameNavigated')
              && !data.includes('"error"')) return;
          let packet;
          try { packet = JSON.parse(data); } catch { return; }
          if (packet.id === 1 && packet.error) entry.end();
          if (packet.method === 'Page.javascriptDialogOpening') entry.modal = randomUUID();
          if (packet.method === 'Page.javascriptDialogClosed') entry.modal = '';
          if (packet.method === 'Page.frameNavigated' && !packet.params.frame.parentId) {
            entry.page = '';
            entry.modal = '';
            if (hash([id, packet.params.frame.url + (packet.params.frame.urlFragment || '')]) !== locationKey) entry.end();
          }
        };
      } else if (keepAwake) {
        entry.wake();
      }
      clearTimeout(entry.timer);
      entry.timer = setTimeout(entry.end, 16000);
      entry.timer.unref?.();
    }
    return entries;
  }
  return observe;
}

// A separate browser window with this exact opener is evidence of a
// popup, not proof of an approval. Regular tabs in the same window do
// not qualify. Do not attach to the child or transmit its URL or title.
export async function childWindow(call, parentId) {
  try {
    const { targetInfos } = await call('Target.getTargets', { filter: [{ type: 'page' }] });
    const children = targetInfos.filter(t => t.type === 'page' && t.openerId === parentId
      && /^[\w-]{8,128}$/.test(t.targetId));
    if (!children.length) return '';
    const parent = (await call('Browser.getWindowForTarget', { targetId: parentId })).windowId;
    if (!Number.isInteger(parent)) return '';
    for (const { targetId } of children.slice(0, 10)) {
      const { windowId } = await call('Browser.getWindowForTarget', { targetId });
      if (Number.isInteger(windowId) && windowId !== parent) return hash([parentId, targetId, windowId]);
    }
  } catch { /* An unsupported command is not evidence of a popup. */ }
  return '';
}

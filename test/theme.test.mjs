import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const themeSource = fs.readFileSync(new URL('../public/theme.js', import.meta.url), 'utf8');
const hostSource = fs.readFileSync(new URL('../public/mcp-app-host.js', import.meta.url), 'utf8');
const section = (start, end) => hostSource.slice(hostSource.indexOf(start), hostSource.indexOf(end, hostSource.indexOf(start)));
function fixture({ dark = false, stored = null, blocked = false } = {}) {
  const listeners = new Map(), values = new Map(stored == null ? [] : [['cweb_theme', stored]]), changes = [];
  const document = { documentElement: { dataset: {}, style: {} }, querySelector: () => meta };
  const meta = {}, media = { matches: dark, addEventListener: (_, fn) => { media.change = fn; } };
  const window = { matchMedia: () => media,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener() {}, dispatchEvent(event) { if (event.type === 'cweb:theme-change') changes.push(event.detail); for (const fn of listeners.get(event.type) || []) fn(event); },
  };
  const c = vm.createContext({ window, document, matchMedia: window.matchMedia,
    localStorage: { getItem: key => { if (blocked) throw new Error('blocked'); return values.get(key) ?? null; }, setItem: (key, value) => { if (blocked) throw new Error('blocked'); values.set(key, value); } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
  });
  vm.runInContext(themeSource, c);
  return { c, window, document, meta, values, changes, theme: window.cwebTheme,
    system(value) { media.matches = value; media.change(); },
    storage(key, newValue) { window.dispatchEvent({ type: 'storage', key, newValue }); },
  };
}

test('appearance initializes before paint and explicit preference overrides the system in both directions', () => {
  const h = fixture({ dark: true, stored: 'light' });
  assert.equal(h.document.documentElement.dataset.theme, 'light');
  assert.equal(h.document.documentElement.style.colorScheme, 'light');
  h.system(false); h.system(true); assert.equal(h.theme.getTheme(), 'light');
  h.theme.setPreference('dark'); h.system(false);
  assert.equal(h.theme.getTheme(), 'dark'); assert.equal(h.values.get('cweb_theme'), 'dark');
  assert.equal(fixture({ dark: false, stored: h.values.get('cweb_theme') }).theme.getTheme(), 'dark', 'reload keeps explicit choice');
  h.theme.setPreference('system'); assert.equal(h.theme.getTheme(), 'light');
  h.system(true); assert.equal(h.theme.getTheme(), 'dark'); assert.equal(h.meta.content, '#191b18');
});

test('appearance handles cross-tab resets, invalid values and unavailable storage', () => {
  const h = fixture({ stored: 'invalid' }); assert.equal(h.theme.getPreference(), 'system');
  h.storage('unrelated', 'dark'); assert.equal(h.theme.getTheme(), 'light');
  h.storage('cweb_theme', 'dark'); assert.equal(h.theme.getTheme(), 'dark');
  h.storage(null, null); assert.equal(h.theme.getPreference(), 'system'); assert.equal(h.theme.getTheme(), 'light');
  const limited = fixture({ dark: true, blocked: true });
  limited.theme.setPreference('light'); limited.system(true); assert.equal(limited.theme.getTheme(), 'light');
  limited.theme.setPreference('not-a-theme'); assert.equal(limited.theme.getPreference(), 'system');
});

test('MCP theme uses the initial context, respects handshake, catches up, deduplicates and stops after teardown', async () => {
  const h = fixture(), sent = [], sessions = new Map();
  Object.assign(h.c, { sessions, MAX_SLOT_HEIGHT: 1200, MAX_SESSION_REQUESTS: 32, MCP_APPS_PROTOCOL_VERSION: '2026-01-26',
    navigator: { language: 'zh-CN', userAgent: 'fixture', maxTouchPoints: 0 },
    notification: (method, params) => ({ jsonrpc: '2.0', method, params }),
    response: (id, result) => ({ jsonrpc: '2.0', id, result }), rpcError: (id, code, message) => ({ id, error: { code, message } }),
    post: (session, message) => sent.push({ session: session.id, message }),
    jsonRpcEnvelope: x => x, sendToolState() {}, items: new Map(),
  });
  vm.runInContext(section('function theme()', 'function sendToolState('), h.c);
  vm.runInContext(section('async function handleRequest(', 'async function mountApp('), h.c);
  vm.runInContext(section('function teardown(', 'const observer ='), h.c);
  const frame = { contentWindow: {}, remove() {} };
  const session = { id: 'active', frame, slot: { clientWidth: 640, remove() {} }, item: { id: 'item' }, pending: 0, initialized: false, isCurrent: () => true };
  sessions.set(session.id, session);
  h.theme.setPreference('dark'); assert.equal(sent.length, 0);
  const initial = await h.c.handleRequest(session, { id: 1, method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } });
  assert.equal(initial.result.hostContext.theme, 'dark');
  h.theme.setPreference('light'); assert.equal(sent.length, 0, 'no notification before initialized');
  await h.c.onMessage(session, { source: {}, origin: 'null', data: { method: 'ui/notifications/initialized' } });
  assert.equal(session.initialized, false, 'untrusted frame cannot complete the handshake');
  await h.c.onMessage(session, { source: frame.contentWindow, origin: 'null', data: { method: 'ui/notifications/initialized' } });
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].message)), { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
  h.theme.setPreference('system'); assert.equal(sent.length, 1, 'same effective color does not notify');
  h.system(true); assert.equal(sent.length, 2);
  session.isCurrent = () => false; h.system(false); assert.equal(sent.length, 2, 'stale conversation is not notified');
  h.c.teardown(session.id, 'removed'); const afterClose = sent.length;
  h.theme.setPreference('dark'); assert.equal(sent.length, afterClose); assert.equal(sessions.size, 0);
});

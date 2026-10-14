import test from 'node:test';
import assert from 'node:assert/strict';
import { createOverlayFocus, createActionConfirmation } from '../public/overlay-focus.js';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';

test('opening the sidebar focuses its non-input container instead of summoning the mobile keyboard', () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(source, /\$\('sidebar'\)\.tabIndex=-1/);
  assert.match(source, /const sidebarFocus=createOverlayFocus\(\{document,panel:\$\('sidebar'\),initialFocus:\$\('sidebar'\)/);
  assert.doesNotMatch(source, /initialFocus:\$\('threadSearch'\)/);
});

function harness(mobile = true) {
  const document = { activeElement: null };
  const element = () => ({ inert: false, isConnected: true, tabIndex: 0,
    focus() { document.activeElement = this; }, getClientRects: () => [{}] });
  const trigger = element(), first = element(), last = element(), body = element(), background = element();
  const attrs = {}, listeners = {};
  const panel = { setAttribute: (key, value) => { attrs[key] = value; }, getAttribute: key => attrs[key],
    removeAttribute: key => { delete attrs[key]; }, addEventListener: (key, listener) => { listeners[key] = listener; },
    querySelectorAll: () => [first, { ...element(), disabled: true }, { ...element(), getClientRects: () => [] }, last,
      { ...element(), parentElement: { tagName: 'DETAILS', open: false, querySelector: () => ({ contains: () => false }) } }] };
  const media = { matches: mobile, addEventListener: (_, listener) => { media.change = listener; } };
  const focus = createOverlayFocus({ document, panel, background: [background], initialFocus: body, media });
  const tab = shiftKey => { let prevented = false; listeners.keydown({ key: 'Tab', shiftKey, preventDefault() { prevented = true; } }); return prevented; };
  return { document, focus, media, background, trigger, first, last, body, attrs, tab };
}
test('mobile drawer skips collapsed content, contains Tab/Shift+Tab, and restores opener', () => {
  const h = harness(); h.focus.open(h.trigger);
  assert.equal(h.background.inert, true); assert.equal(h.attrs.role, 'dialog');
  assert.equal(h.document.activeElement, h.body);
  assert.equal(h.tab(false), true); assert.equal(h.document.activeElement, h.first);
  assert.equal(h.tab(true), true); assert.equal(h.document.activeElement, h.last);
  assert.equal(h.tab(false), true); assert.equal(h.document.activeElement, h.first);
  h.focus.close(); assert.equal(h.background.inert, false); assert.equal(h.document.activeElement, h.trigger);
});
test('desktop is nonmodal; resizing an open drawer reapplies isolation without losing initial inert state', () => {
  const h = harness(false); h.background.inert = true; h.focus.open(h.trigger);
  assert.equal(h.attrs['aria-modal'], 'false'); assert.equal(h.tab(false), false);
  h.media.matches = true; h.media.change(); assert.equal(h.attrs.role, 'dialog');
  h.media.matches = false; h.media.change(); assert.equal(h.background.inert, true);
  h.focus.close({ restoreFocus: false }); assert.equal(h.document.activeElement, h.body);
  assert.equal(h.background.inert, true);
});
test('reopening an active drawer does not replace its return target', () => {
  const h = harness(); h.focus.open(h.trigger); h.focus.open(h.last); h.focus.close();
  assert.equal(h.document.activeElement, h.trigger);
});
test('confirmation initially focuses Continue, declines duplicate opens, and resolves only explicit choice', async () => {
  const document = { activeElement: null }, attrs = {}, events = {};
  const control = () => ({ isConnected: true, focus() { document.activeElement = this; } });
  const cancel = control(), confirm = control(), opener = control(); opener.focus();
  const panel = { classList: { add() {}, remove() {} }, setAttribute: (key, value) => { attrs[key] = value; },
    addEventListener: (key, handler) => { events[key] = handler; } };
  const ask = createActionConfirmation({ document, panel, cancel, confirm });
  const first = ask(); assert.equal(document.activeElement, cancel); assert.equal(await ask(), false);
  cancel.onclick(); assert.equal(await first, false); assert.equal(document.activeElement, opener);
  const second = ask(); confirm.onclick(); assert.equal(await second, true);
  const third = ask(); events.keydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); assert.equal(await third, false);
});

test('UI fixture requires explicit opt-in and cannot expose production APIs or arbitrary files', async t => {
  const file = new URL('../scripts/ui-fixture.mjs', import.meta.url);
  const refused = spawnSync(process.execPath, [file.pathname], { env: { ...process.env, CWEB_UI_FIXTURE: '' }, encoding: 'utf8' });
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /Test-only/);
  const child = spawn(process.execPath, [file.pathname], { env: { ...process.env, CWEB_UI_FIXTURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const [line] = await once(child.stdout, 'data');
  const origin = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]; assert.ok(origin);
  const page = await (await fetch(origin)).text();
  assert.match(page, /src="\/ui-fixture.js"/); assert.doesNotMatch(page, /src="\/app.js"/);
  assert.match(await (await fetch(origin + '/ui-fixture.js')).text(), /no live agents/);
  assert.equal((await fetch(origin + '/overlay-focus.js')).status, 200);
  assert.equal((await fetch(origin + '/api/rpc', { method: 'POST' })).status, 404);
  assert.equal((await fetch(origin + '/src/server.mjs')).status, 404);
});

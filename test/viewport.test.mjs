import test from 'node:test';
import assert from 'node:assert/strict';
import { installViewportSizing } from '../public/viewport.js';

function fixture({ height = 844, visible = 740, top = 0, mobile = true } = {}) {
  const win = new EventTarget(), media = new EventTarget(), viewport = new EventTarget();
  const values = new Map(), frames = new Map(), attributes = new Set();
  let next = 0;
  Object.assign(media, { matches: mobile });
  Object.assign(viewport, { height: visible, offsetTop: top, scale: 1 });
  Object.assign(win, {
    innerHeight: height, visualViewport: viewport, matchMedia: () => media,
    requestAnimationFrame: fn => { frames.set(++next, fn); return next; },
    cancelAnimationFrame: id => frames.delete(id),
  });
  const root = { removeAttribute: name => attributes.delete(name),
    toggleAttribute: (name, enabled) => enabled ? attributes.add(name) : attributes.delete(name), style: {
    setProperty: (key, value) => values.set(key, value),
    removeProperty: key => values.delete(key),
  } };
  return { win, viewport, media, root, values, frames, attributes,
    flush() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(fn => fn()); } };
}

test('mobile app fits the visible viewport rather than the larger layout viewport', () => {
  const f = fixture({ top: 24 });
  installViewportSizing(f.win, f.root);
  assert.equal(f.values.get('--cweb-viewport-height'), '740px');
  assert.equal(f.values.get('--cweb-viewport-top'), '24px');
});

test('keyboard resize and scroll are coalesced and restore the full height on close', () => {
  const f = fixture();
  installViewportSizing(f.win, f.root);
  Object.assign(f.viewport, { height: 400, offsetTop: 80 });
  f.viewport.dispatchEvent(new Event('resize'));
  f.viewport.dispatchEvent(new Event('scroll'));
  assert.equal(f.frames.size, 1);
  f.flush();
  assert.equal(f.values.get('--cweb-viewport-height'), '400px');
  assert.equal(f.values.get('--cweb-viewport-top'), '80px');
  assert.ok(f.attributes.has('data-compact-viewport'));
  Object.assign(f.viewport, { height: 844, offsetTop: 0 });
  f.viewport.dispatchEvent(new Event('resize')); f.flush();
  assert.equal(f.values.get('--cweb-viewport-height'), '844px');
  assert.equal(f.values.get('--cweb-viewport-top'), '0px');
  assert.equal(f.attributes.has('data-compact-viewport'), false);
});

test('history restoration recalculates sizing and desktop has no mobile overrides', () => {
  const f = fixture();
  installViewportSizing(f.win, f.root);
  f.viewport.height = 800;
  f.win.dispatchEvent(new Event('pageshow')); f.flush();
  assert.equal(f.values.get('--cweb-viewport-height'), '800px');
  f.media.matches = false;
  f.media.dispatchEvent(new Event('change')); f.flush();
  assert.equal(f.values.size, 0);
});

test('pinch zoom is not forced back to the unzoomed layout', () => {
  const f = fixture();
  installViewportSizing(f.win, f.root);
  Object.assign(f.viewport, { scale: 2, height: 370 });
  f.viewport.dispatchEvent(new Event('resize')); f.flush();
  assert.equal(f.values.get('--cweb-viewport-height'), '740px');
});

test('fallback sizing is bounded by the window and cleanup removes listeners', () => {
  const f = fixture({ visible: 900 });
  f.win.visualViewport = null;
  const stop = installViewportSizing(f.win, f.root);
  assert.equal(f.values.get('--cweb-viewport-height'), '844px');
  f.win.dispatchEvent(new Event('resize'));
  stop();
  assert.equal(f.frames.size, 0);
  assert.equal(f.values.size, 0);
  f.win.dispatchEvent(new Event('resize'));
  assert.equal(f.frames.size, 0);
});

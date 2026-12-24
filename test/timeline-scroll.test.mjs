import test from 'node:test';
import assert from 'node:assert/strict';

import { createTimelineScrollController } from '../public/timeline-scroll.js';

function createFakeTimeline({ scrollHeight = 2000, clientHeight = 600, scrollTop = 1400 } = {}) {
  const listeners = new Map();
  let _scrollTop = scrollTop;
  const el = {
    scrollHeight,
    clientHeight,
    get scrollTop() {
      return _scrollTop;
    },
    set scrollTop(v) {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      _scrollTop = Math.max(0, Math.min(Number(v) || 0, maxTop));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
  };
  return el;
}

function createFakeClock() {
  let t = 1000;
  let nextId = 1;
  const queue = new Map();
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
    raf: (fn) => {
      const id = nextId++;
      queue.set(id, fn);
      return id;
    },
    cancelRaf: (id) => {
      queue.delete(id);
    },
    flushRaf: () => {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, fn] of entries) fn();
    },
    pendingCount: () => queue.size,
  };
}

test('touch drag upward right after sending message cancels follow-up rAF and prevents bounce-back during streaming', () => {
  const el = createFakeTimeline({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
  const clock = createFakeClock();
  let autoEnabled = true;
  const ctrl = createTimelineScrollController(el, {
    nearThreshold: 100,
    isAutoScrollEnabled: () => autoEnabled,
    raf: clock.raf,
    cancelRaf: clock.cancelRaf,
    now: clock.now,
  });

  // 1. User sends a message at the bottom -> optimisticUser appends 80px and snaps immediately.
  el.scrollHeight = 2080;
  ctrl.scrollToBottom({ force: true, immediate: true });
  assert.equal(el.scrollTop, 1480);
  assert.equal(clock.pendingCount(), 1, 'schedules one cancellable post-layout rAF');

  // 2. User immediately puts thumb on timeline and drags downward (+8px => scrolling UP).
  el.emit('touchstart', { touches: [{ clientY: 500 }] });
  assert.equal(clock.pendingCount(), 0, 'touchstart immediately cancels queued rAF');
  assert.equal(ctrl.isTouching(), true);

  el.emit('touchmove', { touches: [{ clientY: 508 }] });
  assert.equal(ctrl.isDetached(), true, 'tiny upward drag detaches before hitting 100px threshold');
  assert.equal(ctrl.canAutoFollow(), false);

  // User scrolls only 35px away from bottom (still inside the old 100px dead-zone trap!).
  clock.advance(120);
  el.scrollTop = 1445;
  el.emit('scroll');
  el.emit('touchend');

  // 3. Rapid SSE streaming deltas arrive and grow scrollHeight.
  for (let i = 0; i < 10; i++) {
    el.scrollHeight += 40;
    const scheduled = ctrl.scrollToBottom({ force: false });
    assert.equal(scheduled, false);
    clock.flushRaf();
  }
  assert.equal(el.scrollTop, 1445, 'viewport stays locked where user dragged — zero bounce-back');
  assert.equal(ctrl.shouldShowJumpBottom(), true, 'jump-to-bottom button becomes available');

  ctrl.destroy();
});

test('autoScrollEnabled=false blocks auto-follow even when user is at the very bottom', () => {
  const el = createFakeTimeline({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
  const clock = createFakeClock();
  let autoEnabled = false;
  const ctrl = createTimelineScrollController(el, {
    isAutoScrollEnabled: () => autoEnabled,
    raf: clock.raf,
    cancelRaf: clock.cancelRaf,
    now: clock.now,
  });

  el.scrollHeight = 2120;
  assert.equal(ctrl.scrollToBottom({ force: false }), false);
  clock.flushRaf();
  assert.equal(el.scrollTop, 1400, 'never scrolls when auto-scroll is off');

  ctrl.destroy();
});

test('pinned user keeps auto-following even when a large (>100px) response block appends, and tap without drag keeps auto-follow', () => {
  const el = createFakeTimeline({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
  const clock = createFakeClock();
  const ctrl = createTimelineScrollController(el, {
    isAutoScrollEnabled: () => true,
    raf: clock.raf,
    cancelRaf: clock.cancelRaf,
    now: clock.now,
  });

  // Accidental tap (e.g. clicking Copy) does not detach.
  el.emit('touchstart', { touches: [{ clientY: 500 }] });
  el.emit('touchend');
  assert.equal(ctrl.isDetached(), false);

  // Large 400px block appends while pinned -> still follows to bottom.
  el.scrollHeight = 2400;
  assert.equal(ctrl.scrollToBottom({ force: false }), true);
  clock.flushRaf();
  assert.equal(el.scrollTop, 1800);

  ctrl.destroy();
});

test('wheel up detaches immediately and scrolling back down to bottom re-attaches auto-follow', () => {
  const el = createFakeTimeline({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 });
  const clock = createFakeClock();
  const ctrl = createTimelineScrollController(el, {
    isAutoScrollEnabled: () => true,
    raf: clock.raf,
    cancelRaf: clock.cancelRaf,
    now: clock.now,
  });

  el.emit('wheel', { deltaY: -40 });
  assert.equal(ctrl.isDetached(), true);
  clock.advance(120);
  el.scrollTop = 1320;
  el.emit('scroll');

  el.scrollHeight = 2100;
  assert.equal(ctrl.scrollToBottom({ force: false }), false);
  assert.equal(el.scrollTop, 1320);

  // User scrolls back down to bottom -> re-attaches cleanly.
  clock.advance(120);
  el.scrollTop = 1495;
  el.emit('scroll');
  assert.equal(ctrl.isDetached(), false);

  el.scrollHeight = 2200;
  assert.equal(ctrl.scrollToBottom({ force: false }), true);
  clock.flushRaf();
  assert.equal(el.scrollTop, 1600);

  ctrl.destroy();
});

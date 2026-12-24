import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import { PushService } from '../src/push-service.mjs';
import { PushStore } from '../src/push-store.mjs';
import { createColabPushWatcher } from '../src/colab-push-watcher.mjs';

function makeValidSub() {
  const dh = createECDH('prime256v1');
  dh.generateKeys();
  return {
    endpoint: 'https://fcm.googleapis.com/fcm/send/colab-test-device',
    keys: {
      p256dh: dh.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  };
}

test('colab push watcher delivers ready push once on booting->running, failure push on exhaustion, and stays quiet on manual stop or idle', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-colab-push-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  let clock = 1_796_700_000_000;
  const store = new PushStore(dir, { now: () => clock });
  store.subscribe(makeValidSub());
  const sentPayloads = [];
  const pushService = new PushService({
    directory: dir,
    origin: 'https://cweb.example',
    store,
    send: async (_sub, payload) => { sentPayloads.push(payload); },
    log: () => {},
  });
  t.after(() => pushService.close());

  let statusResponse = { state: 'running', ready: true, mode: 'flash', gpuName: 'A100 80GB', bootStartedAt: 1796699900 };
  const changedEvents = [];
  const watcher = createColabPushWatcher({
    googleMonitor: {
      status: () => ({ configured: true }),
      request: async () => ({ ok: true, json: async () => statusResponse }),
    },
    pushService,
    onStatusChanged: (ev) => changedEvents.push(ev),
    pollIntervalMs: 60_000,
  });
  t.after(() => watcher.close());

  // 1) Already running without a preceding booting transition -> no spurious push.
  await watcher.pollOnce();
  clock += 3_000;
  await pushService.work();
  assert.equal(sentPayloads.length, 0);
  assert.equal(watcher.isWatching(), false);

  // 2) Start queuing -> booting -> running -> single ready push + SSE broadcast.
  watcher.notePowerAction('flash', { ok: true, state: 'booting', mode: 'flash', bootStartedAt: 1796700010 });
  assert.equal(watcher.isWatching(), true);
  statusResponse = { state: 'booting', ready: false, mode: 'flash', gpuName: 'A100 80GB', bootStartedAt: 1796700010 };
  await watcher.pollOnce();
  assert.equal(watcher.isWatching(), true);

  statusResponse = { state: 'running', ready: true, mode: 'flash', gpuName: 'A100 80GB', bootStartedAt: 1796700010 };
  await watcher.pollOnce();
  assert.equal(watcher.isWatching(), false);
  assert.equal(changedEvents.length, 1);

  clock += 3_000;
  await pushService.work();
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].title, 'Google Colab · A100 80GB 已就绪');
  assert.match(sentPayloads[0].body, /抢卡成功并已就绪/);
  assert.equal(sentPayloads[0].url, '/?notificationThread=colab%3Ausage');

  // Re-observing the same running boot must never duplicate.
  watcher.observeStatus(statusResponse);
  clock += 3_000;
  await pushService.work();
  assert.equal(sentPayloads.length, 1);

  // 3) Booting -> stopped with lastError -> failure push.
  watcher.notePowerAction('flash', { ok: true, state: 'booting', mode: 'flash', bootStartedAt: 1796700500 });
  statusResponse = {
    state: 'stopped',
    ready: false,
    mode: null,
    lastError: 'Google Colab 当前缺卡 (503)，已连续蹲卡 12 轮',
    lastErrorCode: 'COLAB_CAPACITY_503',
  };
  await watcher.pollOnce();
  assert.equal(watcher.isWatching(), false);
  clock += 3_000;
  await pushService.work();
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1].title, 'Google Colab · Qwen3 4B Q5_K_M 蹲卡结束');
  assert.match(sentPayloads[1].body, /未抢到可用显卡/);

  // 4) Manual stop cancels watcher with zero push.
  watcher.notePowerAction('flash', { ok: true, state: 'booting', mode: 'flash', bootStartedAt: 1796700900 });
  assert.equal(watcher.isWatching(), true);
  watcher.notePowerAction('stop', { ok: true, state: 'stopped' });
  assert.equal(watcher.isWatching(), false);
  clock += 3_000;
  await pushService.work();
  assert.equal(sentPayloads.length, 2);
});

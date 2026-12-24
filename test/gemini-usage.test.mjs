import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createGeminiBridgeHandler } from '../src/gemini-bridge.mjs';
import { createGeminiUsageService, parseGeminiUsageText } from '../src/gemini-usage.mjs';

test('parseGeminiUsageText parses Chinese and English Gemini Web /usage pages accurately', () => {
  const zhText = `
Google 账号：Alice Example (owner@example.com)
Ultra
用量限额
ULTRA
方案的用量限额决定你在一段时间内可享受的 Gemini 用量。
刚刚更新
当前用量
info
已使用 13%
重置时间：7:48
每周限额
重置时间：12月9日12:48
已使用 38%
用量限额是 AI Pro 的 20 倍
用量设置
额外用量
已关闭
`;
  const zh = parseGeminiUsageText(zhText);
  assert.ok(zh);
  assert.equal(zh.planTier, 'ULTRA');
  assert.equal(zh.accountEmail, 'owner@example.com');
  assert.equal(zh.currentUsedPercent, 13);
  assert.equal(zh.currentRemainingPercent, 87);
  assert.equal(zh.currentResetText, '重置时间：7:48');
  assert.equal(zh.weeklyUsedPercent, 38);
  assert.equal(zh.weeklyRemainingPercent, 62);
  assert.equal(zh.weeklyResetText, '重置时间：12月9日12:48');
  assert.equal(zh.extraUsageEnabled, false);
  assert.equal(zh.extraUsageText, '已关闭');

  const enText = `
Google Account (user@example.com)
PRO
Usage limits
Current usage
24% used
Resets at 3:15 PM
Weekly limit
45% used
Resets Dec 14, 9:00 AM
Extra usage
On
`;
  const en = parseGeminiUsageText(enText);
  assert.ok(en);
  assert.equal(en.planTier, 'PRO');
  assert.equal(en.accountEmail, 'user@example.com');
  assert.equal(en.currentUsedPercent, 24);
  assert.equal(en.currentRemainingPercent, 76);
  assert.equal(en.currentResetText, 'Resets at 3:15 PM');
  assert.equal(en.weeklyUsedPercent, 45);
  assert.equal(en.weeklyRemainingPercent, 55);
  assert.equal(en.weeklyResetText, 'Resets Dec 14, 9:00 AM');
  assert.equal(en.extraUsageEnabled, true);
});

test('createGeminiUsageService keeps getCachedStatus strictly zero-wake, persists refreshLive, and yields on login', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-gemini-usage-'));
  try {
    let wakeCalls = 0;
    let cdpCalls = 0;
    let tempPageClosed = false;
    let browserDisconnected = false;

    const mockFetch = async (url, opts = {}) => {
      if (String(url).endsWith('/internal/wake')) wakeCalls += 1;
      return {
        ok: true,
        json: async () => ({ running: false }),
      };
    };

    const makeMockChromium = ({ url = 'https://gemini.google.com/usage', bodyText = '' }) => async () => ({
      connectOverCDP: async () => {
        cdpCalls += 1;
        return {
          contexts: () => [{
            pages: () => [],
            newPage: async () => ({
              goto: async () => {},
              url: () => url,
              evaluate: async (fn) => {
                const src = String(fn);
                if (src.includes('hasCaptchaFrame')) {
                  return { bodyText, hasCaptchaFrame: false, hasSignInBtn: false, hasAccountBadge: true };
                }
                return bodyText;
              },
              close: async () => { tempPageClosed = true; },
            }),
          }],
          close: async () => { browserDisconnected = true; },
        };
      },
    });

    const svc = createGeminiUsageService({
      config: {
        geminiStateDir: dir,
        cloudBrowserUrl: 'https://browser.example.com',
        cloudBrowserAdminUrl: 'http://127.0.0.1:18926',
        cloudBrowserAdminToken: 'tok',
      },
      fetchImpl: mockFetch,
      playwrightLoader: makeMockChromium({
        bodyText: 'ULTRA\nowner@example.com\n当前用量\n已使用 13%\n重置时间：7:48\n每周限额\n已使用 38%\n重置时间：12月9日12:48\n额外用量\n已关闭',
      }),
    });

    // 1. Strictly zero-wake GET status
    const cached0 = await svc.getCachedStatus();
    assert.equal(cached0.ok, true);
    assert.equal(cached0.cachedOnly, true);
    assert.equal(cached0.cloudBrowser.idleSleepMode, '0MB_sleeping');
    assert.equal(wakeCalls, 0);
    assert.equal(cdpCalls, 0);

    // 2. Explicit live refresh wakes, parses, saves cache, closes temp tab & disconnects CDP
    const live = await svc.refreshLive();
    assert.equal(live.ok, true);
    assert.equal(live.usage.planTier, 'ULTRA');
    assert.equal(live.usage.currentRemainingPercent, 87);
    assert.equal(live.usage.weeklyRemainingPercent, 62);
    assert.equal(wakeCalls, 1);
    assert.equal(cdpCalls, 1);
    assert.equal(tempPageClosed, true);
    assert.equal(browserDisconnected, true);

    // 3. Cached status now returns saved values with ZERO wake/CDP
    const cached1 = await svc.getCachedStatus();
    assert.equal(cached1.usage.currentRemainingPercent, 87);
    assert.equal(cached1.usage.weeklyRemainingPercent, 62);
    assert.equal(cdpCalls, 1);

    // 4. Login redirect triggers compliant human takeover without overwriting cache
    const svcAuth = createGeminiUsageService({
      config: {
        geminiStateDir: dir,
        cloudBrowserUrl: 'https://browser.example.com',
        cloudBrowserAdminUrl: 'http://127.0.0.1:18926',
        cloudBrowserAdminToken: 'tok',
      },
      fetchImpl: mockFetch,
      playwrightLoader: makeMockChromium({ url: 'https://accounts.google.com/v3/signin', bodyText: 'Sign in' }),
    });
    const gated = await svcAuth.refreshLive();
    assert.equal(gated.ok, false);
    assert.equal(gated.needsHumanTakeover, true);
    assert.equal(gated.usage.currentRemainingPercent, 87);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('geminiBridgeHandler exposes zero-wake getCachedUsage for billing-overview', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-gemini-bridge-'));
  try {
    fs.writeFileSync(path.join(dir, 'usage-cache.json'), JSON.stringify({
      planTier: 'ULTRA',
      accountEmail: 'owner@example.com',
      currentUsedPercent: 0,
      currentRemainingPercent: 100,
      currentResetText: '重置时间：12:48',
      weeklyUsedPercent: 38,
      weeklyRemainingPercent: 62,
      weeklyResetText: '重置时间：12月9日12:48',
      extraUsageEnabled: false,
      extraUsageText: '已关闭',
      updatedAt: '2026-12-08T23:58:57.530Z',
    }));
    const bridge = createGeminiBridgeHandler({
      config: { geminiStateDir: dir },
      json: () => {},
      readJson: async () => ({}),
      requireAuth: () => true,
      requireOrigin: () => true,
      secureHeaders: () => ({}),
      companionsHub: { gemini: { enabled: true, request: async () => ({ status: 200, data: {} }), subscribe: () => () => {} } },
    });
    const snap = await bridge.getCachedUsage();
    assert.equal(snap.ok, true);
    assert.equal(snap.cachedOnly, true);
    assert.equal(snap.usage.planTier, 'ULTRA');
    assert.equal(snap.usage.currentRemainingPercent, 100);
    assert.equal(snap.usage.weeklyRemainingPercent, 62);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

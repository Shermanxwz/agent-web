// Zero-wake cached monitor & on-demand read-only reader for Google Gemini Web (https://gemini.google.com/usage).
// - GET  /api/gemini/usage         -> strictly zero-wake / zero-CDP (reads local cache + Cloud Browser /internal/status)
// - POST /api/gemini/usage/refresh -> explicit on-demand read-only check in a temporary tab (closes tab & disconnects CDP cleanly)
// - POST /api/gemini/usage/open    -> wakes Cloud Browser and focuses https://gemini.google.com/usage

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';
const GOOGLE_AUTH_RE = /^https:\/\/(?:accounts\.google\.com|myaccount\.google\.com|consent\.google\.com)/i;
const CAPTCHA_TEXT_RE = /(?:verify you are human|confirm you'?re not a robot|i'?m not a robot|unusual traffic|complete the captcha|security check required|人机身份验证|请完成安全验证|请证明您不是机器人)/i;

function clampPct(n) {
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function extractPercentFromLines(lines) {
  for (const line of lines) {
    let m = line.match(/(?:已使用|used)\s*(\d+(?:\.\d+)?)\s*%/i);
    if (m) return { used: clampPct(Number(m[1])), remaining: clampPct(100 - Number(m[1])) };
    m = line.match(/(\d+(?:\.\d+)?)\s*%\s*(?:used|已使用)/i);
    if (m) return { used: clampPct(Number(m[1])), remaining: clampPct(100 - Number(m[1])) };
    m = line.match(/(?:剩余|remaining|left)\s*(\d+(?:\.\d+)?)\s*%/i);
    if (m) return { used: clampPct(100 - Number(m[1])), remaining: clampPct(Number(m[1])) };
    m = line.match(/(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left|剩余)/i);
    if (m) return { used: clampPct(100 - Number(m[1])), remaining: clampPct(Number(m[1])) };
  }
  return { used: null, remaining: null };
}

function extractResetFromLines(lines) {
  for (const line of lines) {
    if (/(?:重置时间|resets?|renews?|刷新时间)/i.test(line)) {
      return line.trim();
    }
  }
  return '';
}

export function parseGeminiUsageText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  let planTier = '';
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (['ULTRA', 'PRO', 'PLUS', 'FREE', 'AI ULTRA', 'AI PRO', 'GOOGLE AI ULTRA', 'GOOGLE AI PRO'].includes(upper)) {
      planTier = upper.replace(/^(?:GOOGLE\s+)?AI\s+/, '');
      break;
    }
  }

  const emailMatch = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const accountEmail = emailMatch ? emailMatch[0] : '';

  const curIdx = lines.findIndex((l) => /^(?:当前用量|current usage|current limit|session usage|5-?hour)/i.test(l));
  const weekIdx = lines.findIndex((l) => /^(?:每周限额|weekly limit|weekly usage|weekly quota)/i.test(l));
  const extraIdx = lines.findIndex((l) => /^(?:额外用量|extra usage|additional usage)/i.test(l));

  const endCur = [weekIdx, extraIdx].filter((i) => i > curIdx).sort((a, b) => a - b)[0] ?? (curIdx >= 0 ? curIdx + 8 : -1);
  const curBlock = curIdx >= 0 ? lines.slice(curIdx, Math.min(lines.length, endCur)) : [];

  const endWeek = [extraIdx].filter((i) => i > weekIdx).sort((a, b) => a - b)[0] ?? (weekIdx >= 0 ? weekIdx + 8 : -1);
  const weekBlock = weekIdx >= 0 ? lines.slice(weekIdx, Math.min(lines.length, endWeek)) : [];

  const extraBlock = extraIdx >= 0 ? lines.slice(extraIdx, Math.min(lines.length, extraIdx + 5)) : [];

  const curPct = extractPercentFromLines(curBlock);
  const curReset = extractResetFromLines(curBlock);

  const weekPct = extractPercentFromLines(weekBlock);
  const weekReset = extractResetFromLines(weekBlock);

  let extraUsageEnabled = null;
  let extraUsageText = '';
  if (extraBlock.length > 0) {
    const joined = extraBlock.join(' ');
    if (/(?:已关闭|off|disabled|未开启)/i.test(joined)) {
      extraUsageEnabled = false;
      extraUsageText = extraBlock.find((l) => /(?:已关闭|off|disabled|未开启)/i.test(l)) || '已关闭';
    } else if (/(?:已开启|on|enabled|active)/i.test(joined)) {
      extraUsageEnabled = true;
      extraUsageText = extraBlock.find((l) => /(?:已开启|on|enabled|active)/i.test(l)) || '已开启';
    }
  }

  if (curPct.used === null && weekPct.used === null && !planTier) {
    return null;
  }

  return {
    planTier,
    accountEmail,
    currentUsedPercent: curPct.used,
    currentRemainingPercent: curPct.remaining,
    currentResetText: curReset,
    weeklyUsedPercent: weekPct.used,
    weeklyRemainingPercent: weekPct.remaining,
    weeklyResetText: weekReset,
    extraUsageEnabled,
    extraUsageText,
    updatedAt: new Date().toISOString(),
    source: 'live_gemini_usage_page',
  };
}

function sanitizePublicUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s.replace(/\/+$/, '');
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createGeminiUsageService({
  config = {},
  fetchImpl = globalThis.fetch,
  playwrightLoader = null,
} = {}) {
  const stateDir = String(
    config.geminiStateDir
      || path.join(os.homedir(), '.config', 'codex-app-server-web', 'gemini-companion')
  ).trim();
  const cacheFile = path.join(stateDir, 'usage-cache.json');
  const cloudBrowserUrl = sanitizePublicUrl(config.cloudBrowserUrl);
  const adminUrl = sanitizePublicUrl(config.cloudBrowserAdminUrl);
  const adminToken = String(config.cloudBrowserAdminToken || '').trim();
  const cdpUrl = sanitizePublicUrl(config.cloudBrowserCdpUrl || process.env.CWEB_CLOUD_BROWSER_CDP_URL || 'http://127.0.0.1:19222');

  let inflightRefresh = null;

  function loadCache() {
    try {
      const raw = fs.readFileSync(cacheFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveCache(usage) {
    if (!usage || typeof usage !== 'object') return;
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${cacheFile}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(usage, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, cacheFile);
    } catch {
      // Cache persistence is best-effort.
    }
  }

  async function callAdmin(method, pathname, timeoutMs = 4_000) {
    if (!adminUrl || !adminToken) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${adminUrl}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function formatCloudBrowser(adminStatus) {
    const running = typeof adminStatus?.running === 'boolean' ? adminStatus.running : null;
    return {
      running,
      url: cloudBrowserUrl,
      idleSleepMode: running === false ? '0MB_sleeping' : (running === true ? 'active' : ''),
    };
  }

  async function getCachedStatus() {
    const [adminStatus, cached] = await Promise.all([
      callAdmin('GET', '/internal/status', 3_000),
      Promise.resolve(loadCache()),
    ]);
    return {
      ok: true,
      available: Boolean(cdpUrl || cached),
      cachedOnly: true,
      usageUrl: GEMINI_USAGE_URL,
      cloudBrowser: formatCloudBrowser(adminStatus),
      usage: cached,
    };
  }

  async function loadChromium() {
    if (typeof playwrightLoader === 'function') {
      return await playwrightLoader();
    }
    const mod = await import('playwright-core');
    return mod.chromium;
  }

  async function ensureBrowserAwake() {
    const st = await callAdmin('GET', '/internal/status', 3_000);
    if (st && st.running === false) {
      await callAdmin('POST', '/internal/wake', 35_000);
    }
  }

  async function detectHumanTakeover(page) {
    const url = page.url();
    if (GOOGLE_AUTH_RE.test(url)) {
      return {
        needed: true,
        reason: 'google_login_required',
        message: 'Gemini 网页版需要登录或账号验证。请打开云端浏览器完成登录后再刷新实时额度。',
      };
    }
    const probe = await page.evaluate(() => {
      const bodyText = (document.body?.innerText || '').slice(0, 3000);
      const hasCaptchaFrame = [...document.querySelectorAll('iframe')].some((f) => {
        const src = String(f.src || '').toLowerCase();
        if (!/(?:recaptcha|turnstile|hcaptcha|challenge)/.test(src)) return false;
        if (src.includes('/anchor') && !src.includes('/bframe')) return false;
        const r = f.getBoundingClientRect();
        const cs = getComputedStyle(f);
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
        return r.width > 120 && r.height > 120;
      });
      const hasSignInBtn = [...document.querySelectorAll('a, button')].some((el) =>
        /^(sign in|登录|使用 google 账号登录|continue with google)$/i.test((el.innerText || '').trim())
      );
      const hasAccountBadge = Boolean(
        document.querySelector('a[aria-label*="Google 账号"], a[aria-label*="Google Account"], button[aria-label*="Google 账号"], button[aria-label*="Google Account"]')
      );
      return { bodyText, hasCaptchaFrame, hasSignInBtn, hasAccountBadge };
    }).catch(() => ({ bodyText: '', hasCaptchaFrame: false, hasSignInBtn: false, hasAccountBadge: false }));

    if (probe.hasCaptchaFrame || CAPTCHA_TEXT_RE.test(probe.bodyText)) {
      return {
        needed: true,
        reason: 'captcha_or_verification',
        message: '检测到人机校验。按合规原则不会自动绕过，请打开云端浏览器手动完成后再刷新。',
      };
    }
    if (probe.hasSignInBtn && !probe.hasAccountBadge) {
      return {
        needed: true,
        reason: 'gemini_sign_in_required',
        message: '云端浏览器中 Gemini 网页版尚未登录。请打开云端浏览器完成登录后再刷新。',
      };
    }
    return { needed: false };
  }

  async function runRefreshLive() {
    const cached = loadCache();
    let browser = null;
    let tempPage = null;
    try {
      await ensureBrowserAwake();
      const chromium = await loadChromium();
      browser = await chromium.connectOverCDP(cdpUrl, { timeout: 40_000 });
      const ctx = browser.contexts()[0] || (await browser.newContext());
      tempPage = await ctx.newPage();
      await tempPage.goto(GEMINI_USAGE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });

      const deadline = Date.now() + 16_000;
      let parsed = null;
      while (Date.now() < deadline) {
        const gate = await detectHumanTakeover(tempPage);
        if (gate.needed) {
          const adminStatus = await callAdmin('GET', '/internal/status', 3_000);
          return {
            ok: false,
            available: true,
            cachedOnly: false,
            needsHumanTakeover: true,
            reason: gate.reason,
            message: gate.message,
            usageUrl: GEMINI_USAGE_URL,
            cloudBrowser: formatCloudBrowser(adminStatus),
            usage: cached,
          };
        }
        const rawText = await tempPage.evaluate(() => {
          const acct = document.querySelector('a[aria-label*="Google 账号"], a[aria-label*="Google Account"], button[aria-label*="Google 账号"], button[aria-label*="Google Account"]');
          const aria = acct?.getAttribute('aria-label') || '';
          return `${aria}\n${document.body?.innerText || ''}`;
        }).catch(() => '');
        parsed = parseGeminiUsageText(rawText);
        if (parsed && (parsed.currentRemainingPercent !== null || parsed.weeklyRemainingPercent !== null)) {
          break;
        }
        await sleepMs(600);
      }

      const adminStatus = await callAdmin('GET', '/internal/status', 3_000);
      if (!parsed) {
        return {
          ok: false,
          available: true,
          cachedOnly: false,
          error: 'GEMINI_USAGE_PARSE_FAILED',
          message: '未能从 Gemini 用量限额页读取到百分比数据，请稍后重试或在云端浏览器确认页面状态。',
          usageUrl: GEMINI_USAGE_URL,
          cloudBrowser: formatCloudBrowser(adminStatus),
          usage: cached,
        };
      }

      saveCache(parsed);
      return {
        ok: true,
        available: true,
        cachedOnly: false,
        usageUrl: GEMINI_USAGE_URL,
        cloudBrowser: formatCloudBrowser(adminStatus),
        usage: parsed,
      };
    } catch (err) {
      const adminStatus = await callAdmin('GET', '/internal/status', 3_000);
      return {
        ok: false,
        available: false,
        cachedOnly: true,
        error: 'GEMINI_USAGE_REFRESH_FAILED',
        message: err?.message || '连接云端浏览器读取 Gemini 额度失败。',
        usageUrl: GEMINI_USAGE_URL,
        cloudBrowser: formatCloudBrowser(adminStatus),
        usage: cached,
      };
    } finally {
      if (tempPage) {
        await tempPage.close().catch(() => {});
      }
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  }

  async function refreshLive() {
    if (!inflightRefresh) {
      inflightRefresh = runRefreshLive().finally(() => {
        inflightRefresh = null;
      });
    }
    return inflightRefresh;
  }

  async function openUsagePage() {
    let browser = null;
    try {
      await ensureBrowserAwake();
      const chromium = await loadChromium();
      browser = await chromium.connectOverCDP(cdpUrl, { timeout: 40_000 });
      const ctx = browser.contexts()[0] || (await browser.newContext());
      let page = ctx.pages().find((p) => /^https:\/\/gemini\.google\.com\/usage(?:\/|\?|$)/i.test(p.url()));
      if (!page) {
        page = await ctx.newPage();
        await page.goto(GEMINI_USAGE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      }
      await page.bringToFront().catch(() => {});
      return {
        ok: true,
        url: page.url(),
        cloudBrowserUrl,
      };
    } catch (err) {
      return {
        ok: false,
        error: 'GEMINI_USAGE_OPEN_FAILED',
        message: err?.message || '未能打开云端浏览器中的 Gemini 用量页。',
        cloudBrowserUrl,
      };
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  }

  return {
    getCachedStatus,
    refreshLive,
    openUsagePage,
    cacheFile,
  };
}

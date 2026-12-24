import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function makeFixtureState() {
  const now = Date.now();
  const nowS = Math.floor(now / 1000);
  return {
    powerActions: [],
    colab: {
      success: true,
      provider: 'Google Colab',
      plan: 'Colab Pro+ · AI Ultra',
      email: 'alice@example.com',
      balance: 699.63,
      totalUnits: 1000,
      usedUnits: 300.37,
      usedPercent: 30,
      remainingPercent: 70,
      nextRefillAt: nowS + 103373,
      expiresAt: nowS + 5287373,
      state: 'stopped',
      mode: null,
      gpuName: null,
      burnRate: 0,
      contextTargets: { daily:65536, max:262144, flash:262144, muse:1048576 },
      dailyHoursLeft: 416.4,
      maxHoursLeft: 78.8,
      flashHoursLeft: 69.6,
      h100HoursLeft: 59.3,
      serverNow: nowS,
      _lastUpdated: new Date(now).toISOString(),
    },
    gcloud: {
      success: true,
      provider: 'Google Cloud',
      source: 'official_gcp_api_bigquery',
      currency: 'USD',
      billingAccountId: '01AA21-AB5F61-8EA881',
      billingDisplayName: '我的帳單帳戶',
      billingOpen: true,
      accountName: 'instance-20261106-114858 (us-west1-a · e2-micro) / hk-ultra-edge (asia-east2-c · e2-micro)',
      grossCost: 63.29,
      creditsApplied: 63.29,
      netCost: 0,
      todayGrossCost: 2.15,
      todayCreditsApplied: 2.15,
      todayNetCost: 0,
      totalGrossCost: 98.4,
      totalCreditsApplied: 95.2,
      totalNetCost: 3.2,
      invoiceMonth: '2026-12',
      bqDataset: 'billing_export',
      bqTable: 'example-project.billing_export.gcp_billing_export_v1_000000_000000_000000',
      bqReady: true,
      bqHasData: true,
      bqRowCount: 42,
      bqMonthRowCount: 18,
      bqLastUsageAt: new Date(now - 1800_000).toISOString(),
      bqServices: [
        { service: 'Vertex AI', gross: 50.0, credits: 50.0, net: 0 },
        { service: 'Compute Engine', gross: 13.29, credits: 13.29, net: 0 },
      ],
      bqCredits: [
        { name: 'Welcome credit', amount: 58.18 },
        { name: 'FreeTrial:Credit-01AA21-AB5F61-8EA881', amount: 4.7 },
        { name: '100% discount for Network Intelligence Center Topology and Performance Dashboard until billing comes into effect on October 1, 2023 (billing activated only if you have subscribed to the Network Topology and Performance Dashboard SKU)', amount: 0.15 },
        { name: '100% discount for Network Intelligence Center Network Analyzer until billing comes into effect on October 1, 2023 (billing activated only if you have subscribed to the Network Analyzer SKU)', amount: 0.15 },
        { name: '100% discount for Network Intelligence Center Internet to Google Cloud Performance until billing comes into effect on October 1, 2023 (billing activated only if you have subscribed to the Internet to Google Cloud Performance SKU)', amount: 0.11 },
      ],
      activeVms: 2,
      credits: [],
      _lastUpdated: new Date(now).toISOString(),
    },
    deepseek: {
      configured: true,
      success: true,
      is_available: true,
      stale: false,
      balance_infos: [
        { currency: 'CNY', total_balance: '19.13', granted_balance: '0.00', topped_up_balance: '19.13' },
      ],
      _lastUpdated: new Date(now).toISOString(),
    },
    usage: {
      at: now,
      stale: false,
      windows: [
        { key: 'primary', usedPercent: 0, windowDurationMins: 300, resetsAt: now + 18000_000 },
        { key: 'secondary', usedPercent: 6, windowDurationMins: 10080, resetsAt: now + 578881_000 },
      ],
    },
    platforms: {
      at: now,
      agy: {
        engine: 'agy',
        label: 'Google Antigravity',
        installed: true,
        authenticated: true,
        email: 'alice@example.com',
        at: now,
        stale: false,
        credits: { remainingCredits: 0, upgradeUrl: 'https://antigravity.google/g1-upgrade' },
        windows: [
          { key: 'primary', group: 'gemini', groupLabel: 'Gemini', groupDescription: 'Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen', usedPercent: 10.2, remainingPercent: 89.8, windowDurationMins: 300, resetsAt: now + 15166_000 },
          { key: 'secondary', group: 'gemini', groupLabel: 'Gemini', groupDescription: 'Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen', usedPercent: 37.2, remainingPercent: 62.8, windowDurationMins: 10080, resetsAt: now + 459307_000 },
          { key: 'claude-primary', group: 'claude', groupLabel: 'Claude', groupDescription: 'Claude Opus / Sonnet / GPT', usedPercent: 100, remainingPercent: 0, windowDurationMins: 300, resetsAt: now + 15166_000, disabled: true, disabledReason: '受周限已暂停' },
          { key: 'claude-secondary', group: 'claude', groupLabel: 'Claude', groupDescription: 'Claude Opus / Sonnet / GPT', usedPercent: 100, remainingPercent: 0, windowDurationMins: 10080, resetsAt: now + 220000_000 },
        ],
      },
      muse: {
        engine: 'muse',
        label: 'Meta Muse',
        installed: true,
        authenticated: true,
        accountLabel: 'shermanxwz',
        accountExpiresAt: nowS + 27 * 86400,
        plan: 'Free plan',
        weeklyReset: 'Dec 7',
        extraLeft: '31B tokens left',
        extraExpires: 'never',
        at: now,
        stale: false,
        windows: [{ key: 'primary', usedPercent: 16, remainingPercent: 84, windowDurationMins: 10080, resetsAt: null }],
      },
    },
  };
}

test('Usage & Billing hub integrates all API Monitor channels, Colab GPU power controls, sub-tabs, and side-by-side sidebar companions', { timeout: 60000 }, async () => {
  const state = makeFixtureState();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/billing-overview') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        at: Date.now(),
        usage: state.usage,
        platforms: state.platforms,
        colab: state.colab,
        gcloud: state.gcloud,
        deepseek: state.deepseek,
      }));
      return;
    }
    if (url.pathname === '/api/usage') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ usage: state.usage, platforms: state.platforms }));
      return;
    }
    if (url.pathname === '/api/colab-usage') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.colab));
      return;
    }
    if (url.pathname === '/api/colab-power' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const { action, gpu } = JSON.parse(Buffer.concat(chunks).toString());
      state.powerActions.push(action);
      if (action === 'stop') {
        state.colab = { ...state.colab, state: 'stopped', mode: null, gpuName: null, burnRate: 0, bootStage: null };
      } else {
        const gpuMap = { daily: ['L4 24GB', 1.68], max: ['A100 40GB', 5.4], flash: [gpu === 'A100' ? 'A100 80GB' : 'G4 96GB', gpu === 'A100' ? 13.1 : 10.05] };
        const [gpuName, burnRate] = gpuMap[action] || ['L4 24GB', 1.68];
        state.colab = { ...state.colab, state: 'running', mode: action, gpuName, burnRate, ctxSize: action === 'daily' ? 49152 : 131072, autoStopInSeconds: 880 };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...state.colab }));
      return;
    }
    if (url.pathname === '/api/session') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ authenticated: true, requireAuth: false, version: '0.4.0' }));
      return;
    }
    if (url.pathname === '/api/meta') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ready',
        version: '0.4.0',
        workspace: '/root',
        codexEnabled: true,
        schema: { codexVersion: '0.118.0', clientRequests: 42, schemaDigest: 'abcdef1234567890' },
        protocolSupport: { threadItemTypes: 12, nativeServerRequests: 4 },
      }));
      return;
    }
    if (url.pathname === '/api/methods') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        requests: [
          { method: 'account/read' },
          { method: 'account/rateLimits/read' },
          { method: 'account/usage/read' },
          { method: 'thread/list' },
          { method: 'model/list' },
          { method: 'config/read' },
        ],
        serverRequests: [],
        notifications: [],
        serverNotifications: [],
      }));
      return;
    }
    if (url.pathname === '/api/rpc' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const method = body.method;
      let result = {};
      if (method === 'account/read') {
        result = { account: { email: 'user@example.com', planType: 'plus', type: 'chatgpt' } };
      } else if (method === 'account/rateLimits/read') {
        result = {
          rateLimits: {
            limitId: 'codex',
            planType: 'plus',
            primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 18000 },
            secondary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 578881 },
            credits: { balance: '0', hasCredits: false, unlimited: false },
          },
        };
      } else if (method === 'account/usage/read') {
        result = {
          summary: { lifetimeTokens: 34464864043, peakDailyTokens: 3041523522, currentStreakDays: 18 },
          dailyUsageBuckets: [
            { startDate: '2026-11-30', tokens: 60104033 },
            { startDate: '2026-12-01', tokens: 2349279759 },
            { startDate: '2026-12-02', tokens: 3041523522 },
            { startDate: '2026-12-03', tokens: 482910112 },
          ],
        };
      } else if (method === 'config/read') {
        result = { config: {} };
      } else if (method === 'thread/list') {
        result = { data: [] };
      } else if (method === 'model/list') {
        result = { data: [] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result }));
      return;
    }
    if (url.pathname === '/api/bootstrap') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        version: '0.4.0',
        workspace: '/root',
        codexEnabled: true,
        protocol: {
          clientRequests: ['account/read', 'account/rateLimits/read', 'account/usage/read', 'thread/list', 'model/list'],
          serverRequests: [],
          notifications: [],
        },
        control: { webWriteEnabled: true, autonomousMode: false },
        threads: [],
        models: [],
        collections: [],
      }));
      return;
    }
    if (url.pathname === '/api/control') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ control: { webWriteEnabled: true, autonomousMode: false } }));
      return;
    }
    if (url.pathname === '/api/collections') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ collections: [] }));
      return;
    }
    if (url.pathname === '/api/schedules') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ schedules: [] }));
      return;
    }
    if (url.pathname === '/api/external-auth') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, usage: state.platforms, auth: {} }));
      return;
    }
    if (url.pathname === '/api/custom-providers') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ providers: [] }));
      return;
    }
    if (url.pathname === '/api/model-settings' || url.pathname === '/api/context-settings' || url.pathname === '/api/cloud-browser/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/muse/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ enabled: true, account_ok: true, label: 'J.A.R.V.I.S', active_run: null }));
      return;
    }
    if (url.pathname === '/api/dots/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ enabled: true, label: 'Dots', active_run: null, subscriber_count: 2 }));
      return;
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': ok\n\n');
      return;
    }
    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const safePath = path.join(publicRoot, rel.replace(/^\/+/, ''));
    if (!safePath.startsWith(publicRoot)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const content = await fs.readFile(safePath);
      const ext = path.extname(safePath);
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
      res.end(content);
    } catch {
      res.writeHead(404).end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CWEB_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const visualOut = process.env.CWEB_VISUAL_OUT || '';

  try {
    await page.addInitScript(() => {
      localStorage.setItem('cweb_lang', 'zh');
      localStorage.setItem('cweb_theme', 'dark');
    });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(450);

    // 1. Verify #colabCapsule is completely removed from the composer
    assert.equal(await page.locator('#colabCapsule').count(), 0, '#colabCapsule must be removed from chat composer');

    // 2. Verify side-by-side Muse & Dots sidebar companions
    await page.evaluate(() => {
      const j = document.getElementById('openJarvis');
      const d = document.getElementById('openDots');
      if (j) j.hidden = false;
      if (d) d.hidden = false;
      const js = document.getElementById('jarvisNavSub');
      if (js) js.textContent = 'Meta';
      const ds = document.getElementById('dotsNavSub');
      if (ds) ds.textContent = 'OpenAI';
      document.getElementById('jarvisNavDot')?.classList.add('ready');
      document.getElementById('dotsNavDot')?.classList.add('is-online');
    });
    const jBox = await page.locator('#openJarvis').boundingBox();
    const dBox = await page.locator('#openDots').boundingBox();
    assert.ok(jBox && dBox, 'both companion cards are visible');
    assert.ok(Math.abs(jBox.y - dBox.y) < 3, `companion cards sit side-by-side on the same row (y: ${jBox.y} vs ${dBox.y})`);
    assert.ok(dBox.x > jBox.x + 50, 'Dots sits to the right of Muse');
    assert.ok(jBox.height <= 60, `compact dual companion row stays <= 60px tall (got ${jBox.height})`);

    if (visualOut) {
      await fs.mkdir(visualOut, { recursive: true });
      await page.screenshot({ path: path.join(visualOut, 'sidebar-companions-desktop.png'), clip: { x: 0, y: 0, width: 320, height: 340 } });
    }

    // 3. Open Usage & Billing modal via official cweb:open-usage event
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('cweb:open-usage'));
    });

    await page.locator('#ubColabCard').waitFor({ state: 'visible' });
    await page.locator('#ubGcloudCard').waitFor({ state: 'visible' });
    await page.locator('#ubDeepSeekCard').waitFor({ state: 'visible' });
    await page.locator('#ubMuseCard').waitFor({ state: 'visible' });
    await page.locator('#ubCodexCard').waitFor({ state: 'visible' });
    await page.locator('#ubAgyGeminiCard').waitFor({ state: 'visible' });
    await page.locator('#ubAgyClaudeCard').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ubGeminiAppCard').count(), 0, 'retired Gemini App scraper card is completely removed');

    // Expand collapsible GCP service & credit ledgers before asserting itemized rows
    const gcToggles = page.locator('#ubGcloudCard .ub-ledger-toggle');
    for (let i = 0; i < await gcToggles.count(); i += 1) {
      await gcToggles.nth(i).click();
    }

    const overviewText = await page.locator('#ubPanelOverview').innerText();
    assert.match(overviewText, /699\.63/);
    assert.match(overviewText, /\$63\.29/);
    assert.match(overviewText, /\$2\.15/);
    assert.match(overviewText, /\$95\.20/);
    assert.match(overviewText, /Vertex AI/);
    assert.match(overviewText, /Compute Engine/);
    assert.match(overviewText, /¥19\.13/);
    assert.match(overviewText, /31B tokens left/);
    assert.match(overviewText, /Welcome credit/);
    assert.match(overviewText, /BigQuery/);

    // Verify empty BigQuery table state shows "待首条入账" instead of misleading $0.00
    const origGcloud = state.gcloud;
    state.gcloud = {
      ...origGcloud,
      bqHasData: false,
      bqRowCount: 0,
      bqMonthRowCount: 0,
      grossCost: null,
      creditsApplied: null,
      netCost: null,
      todayGrossCost: null,
      totalCreditsApplied: null,
      bqServices: [],
      bqCredits: [],
    };
    await page.locator('#refreshAccountUsage').click();
    await page.waitForFunction(() => document.getElementById('ubGcloudCard')?.textContent?.includes('待首条入账'));
    const emptyGcText = await page.locator('#ubGcloudCard').innerText();
    assert.match(emptyGcText, /BigQuery 账单表已就绪/);
    assert.doesNotMatch(emptyGcText, /本月净应付/);
    state.gcloud = origGcloud;
    await page.locator('#refreshAccountUsage').click();
    await page.waitForFunction(() => document.getElementById('ubGcloudCard')?.textContent?.includes('Vertex AI'));

    // Helper: strict geometric containment check so no card, ledger row, label, or chip can burst outside its container
    const assertZeroVisualOverflow = async (label) => {
      const violations = await page.evaluate(() => {
        const modal = document.querySelector('#accountUsageModal .modal-card');
        if (!modal) return ['missing modal-card'];
        const mRect = modal.getBoundingClientRect();
        const issues = [];
        if (modal.scrollWidth > modal.clientWidth + 1) {
          issues.push(`modal-card scrollWidth ${modal.scrollWidth} > clientWidth ${modal.clientWidth}`);
        }
        const body = document.getElementById('accountUsageBody');
        if (body && body.scrollWidth > body.clientWidth + 1) {
          issues.push(`body scrollWidth ${body.scrollWidth} > clientWidth ${body.clientWidth}`);
        }
        for (const card of modal.querySelectorAll('.ub-card')) {
          const cRect = card.getBoundingClientRect();
          if (cRect.width === 0) continue;
          if (cRect.right > mRect.right + 1) {
            issues.push(`card #${card.id} right ${cRect.right.toFixed(1)} > modal right ${mRect.right.toFixed(1)}`);
          }
          if (card.scrollWidth > card.clientWidth + 1) {
            issues.push(`card #${card.id} scrollWidth ${card.scrollWidth} > clientWidth ${card.clientWidth}`);
          }
          for (const el of card.querySelectorAll('.ub-ledger-list, .ub-ledger-row, .ub-ledger-left, .ub-ledger-name, .ub-ledger-meta, .ub-ledger-right, .ub-chip, .ub-mini-stat, .ub-card-foot, .ub-pill, .ub-colab-model-btn, .ub-colab-model-name, .ub-colab-model-sub, .ub-colab-gpu-btn, .ub-colab-cta')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0) continue;
            if (r.right > cRect.right + 1) {
              issues.push(`${el.className} right ${r.right.toFixed(1)} > card #${card.id} right ${cRect.right.toFixed(1)} ("${(el.textContent || '').slice(0, 40)}")`);
            }
            if ((el.classList.contains('ub-pill') || el.classList.contains('ub-colab-cta') || el.classList.contains('ub-colab-model-name') || el.classList.contains('ub-colab-gpu-btn')) && el.scrollWidth > el.clientWidth + 1) {
              issues.push(`control clipped: ${el.className} ${el.scrollWidth} > ${el.clientWidth} ("${(el.textContent || '').trim()}")`);
            }
          }
        }
        return issues;
      });
      assert.deepEqual(violations, [], `${label}: zero geometric overflow`);
    };

    // Desktop zero horizontal overflow
    await assertZeroVisualOverflow('desktop overview');
    if (visualOut) {
      await page.screenshot({ path: path.join(visualOut, 'ub-desktop-dark-overview.png') });
      await page.locator('#accountUsageBody').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(100);
      await page.screenshot({ path: path.join(visualOut, 'ub-desktop-dark-overview-lower.png') });
      await page.locator('#accountUsageBody').evaluate((el) => { el.scrollTop = 0; });
    }

    // 4. Test integrated Colab GPU 3-step controls (model -> compatible GPU pills -> start -> stop)
    // Default Qwen4 35B only shows full-blooded GPUs (never L4) and hides Stop while dormant
    assert.equal(await page.locator('#ubColabBtnStop').count(), 0);
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="L4"]').count(), 0);
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="G4"]').count(), 1);

    // Select Max (27B Q8 Full) -> strictly A100 40G only (no G4/H100/AUTO)
    await page.locator('#ubColabModelMax').click();
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="A100_STD"]').count(), 1);
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="G4"]').count(), 0);
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="AUTO"]').count(), 0);

    // Select Daily (L4 Eco) -> strictly L4 only (no A100 40G or redundant Auto pill), then click Primary CTA to start
    await page.locator('#ubColabModelDaily').click();
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="L4"]').count(), 1);
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="A100"]').count(), 0);
    assert.equal(await page.locator('.ub-colab-gpu-btn[data-colab-gpu="AUTO"]').count(), 0);
    await page.locator('#ubColabPrimaryAction').click();
    await page.waitForFunction(() => document.getElementById('ubColabStateBadge')?.textContent?.includes('运行中'));
    assert.deepEqual(state.powerActions, ['daily']);
    assert.match(await page.locator('#ubColabStatusLine').textContent(), /48K/);
    assert.doesNotMatch(await page.locator('#ubColabCard').textContent(), /64K/);
    assert.equal(await page.locator('#ubColabBtnStop').isDisabled(), false);

    await page.locator('#ubColabBtnStop').click();
    await page.waitForFunction(() => document.getElementById('ubColabStateBadge')?.textContent?.includes('休眠'));
    assert.deepEqual(state.powerActions, ['daily', 'stop']);
    assert.equal(await page.locator('#ubColabBtnStop').count(), 0);

    // Pin A100 on Qwen4 35B (flash mode) -> verify sidebar meter displays actual A100, never hardcoded G4
    await page.locator('#ubColabModelFlash').click();
    await page.locator('.ub-colab-gpu-btn[data-colab-gpu="A100"]').click();
    await page.locator('#ubColabPrimaryAction').click();
    await page.waitForFunction(() => document.getElementById('ubColabStateBadge')?.textContent?.includes('A100'));
    await page.waitForFunction(() => (document.getElementById('sidebarUsage')?.textContent || '').includes('A100'));
    assert.match(await page.locator('#ubColabStatusLine').textContent(), /128K/);
    assert.doesNotMatch(await page.locator('#ubColabCard').textContent(), /256K|48K/);
    const sidebarColabText = await page.locator('#sidebarUsage').innerText();
    assert.match(sidebarColabText, /A100/);
    assert.doesNotMatch(sidebarColabText, /Colab\s*·\s*🟢G4/);
    await page.locator('#ubColabBtnStop').click();
    await page.waitForFunction(() => document.getElementById('ubColabStateBadge')?.textContent?.includes('休眠'));

    // 5. Test switching to Codex Account & Usage sub-tab via card shortcut button
    await page.locator('#ubCodexCard .ub-ghost-link').click();
    await page.locator('#ubPanelCodex:not(.hidden)').waitFor();
    await page.locator('#codexTokenUsageSection').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#ubTabCodex').getAttribute('aria-selected'), 'true');
    const codexTabText = await page.locator('#ubPanelCodex').innerText();
    assert.match(codexTabText, /344\.6 亿/);
    assert.match(codexTabText, /30\.42 亿/);
    assert.match(codexTabText, /18 天/);
    if (visualOut) {
      await page.screenshot({ path: path.join(visualOut, 'ub-desktop-dark-codex.png') });
    }

    // 7. Light theme desktop screenshot
    await page.locator('#ubTabOverview').click();
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForTimeout(100);
    if (visualOut) {
      await page.screenshot({ path: path.join(visualOut, 'ub-desktop-light-overview.png') });
    }

    // 8. Mobile 390x844 & narrow 360x800 dark layout + GCP ledger focus + sidebar dual companions
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await assertZeroVisualOverflow('mobile 390px overview');
    if (visualOut) {
      await page.screenshot({ path: path.join(visualOut, 'ub-mobile-dark-overview.png') });
      await page.locator('#ubGcloudCard').scrollIntoViewIfNeeded();
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(visualOut, 'ub-mobile-dark-gcloud.png') });
      await page.locator('#ubGcloudCard .ub-card-foot').scrollIntoViewIfNeeded();
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(visualOut, 'ub-mobile-dark-gcloud-ledger.png') });
    }
    await page.setViewportSize({ width: 360, height: 800 });
    await page.waitForTimeout(120);
    await assertZeroVisualOverflow('mobile 360px narrow overview');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(100);
    if (visualOut) {
      await page.locator('#ubTabCodex').click();
      await page.waitForTimeout(100);
      await page.screenshot({ path: path.join(visualOut, 'ub-mobile-dark-codex.png') });
      await page.locator('#accountUsageModal').evaluate((m) => m.classList.add('hidden'));
      await page.evaluate(() => document.getElementById('app')?.classList.add('sidebar-open'));
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(visualOut, 'sidebar-companions-mobile.png') });
    }

    assert.deepEqual(pageErrors, [], 'no uncaught page errors');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const PUBLIC_DIR = path.resolve(new URL('../../public', import.meta.url).pathname);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const MOCK_MODELS = [
  {
    id: 'gpt-6-astra',
    model: 'gpt-6-astra',
    displayName: 'GPT-6.2',
    isDefault: true,
    inputModalities: ['text', 'image'],
    contextWindow: 1000000,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
  },
  {
    id: 'gpt-5.4',
    model: 'gpt-5.4',
    displayName: 'GPT-5.4',
    inputModalities: ['text', 'image'],
    contextWindow: 400000,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
  },
  {
    id: 'agy/gemini-4-neon',
    model: 'agy/gemini-4-neon',
    displayName: 'Gemini 4 Neon (Antigravity)',
    inputModalities: ['text', 'image'],
    contextWindow: 1000000,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
  },
  {
    id: 'dsh/deepseek-flash',
    model: 'dsh/deepseek-flash',
    displayName: 'DeepSeek Flash (Harness)',
    inputModalities: ['text', 'image'],
    contextWindow: 204800,
    defaultReasoningEffort: null,
    supportedReasoningEfforts: [],
  },
  {
    id: 'custom/gateway/deepseek-v4',
    model: 'custom/gateway/deepseek-v4',
    displayName: 'DeepSeek V4 (Harness)',
    inputModalities: ['text'],
    contextWindow: 131072,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map((e) => ({ reasoningEffort: e })),
  },
];

function startFixtureServer() {
  const sseClients = new Set();
  const rpcCalls = [];
  const modelSettingsStore = { scopes: {}, threads: {} };
  const thread = {
    id: 'thr_voice_1',
    name: 'Realtime Voice Sandbox',
    cwd: '/home/tester/project',
    model: 'gpt-6-astra',
    status: { type: 'idle' },
    updatedAt: Date.now(),
    turns: [
      {
        id: 'turn_init_1',
        status: 'completed',
        startedAt: 1795523077,
        completedAt: 1795523079,
        items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '准备测试 Codex 官方实时语音通话。' }] },
          { id: 'a1', type: 'agentMessage', text: '已就绪，点击输入框右侧的波形图标即可发起 WebRTC 语音通话。' },
        ],
      },
      {
        id: 'turn_delegated_2',
        status: 'completed',
        startedAt: 1795523200,
        completedAt: 1795523245,
        items: [
          {
            id: 'u_del_1',
            type: 'userMessage',
            content: [{
              type: 'text',
              text: `<realtime_delegation>
  <input>你有没有我BB的记忆啊</input>
  <transcript_delta>assistant: 我哋一路用廣東話傾緊 MemoryBridge，我搵到一條 10 月 30 號嘅紀錄。
user: 刚才聊的啥来着
user: 你有没有我BB的记忆啊</transcript_delta>
</realtime_delegation>`,
            }],
          },
          {
            id: 'a_del_1',
            type: 'agentMessage',
            text: '有呀，搵返喇。MemoryBridge 記低咗你 BB 當時係一歲三個月，即係十五個月大。',
          },
        ],
      },
    ],
  };

  const realtimeEntries = [
    { position: 1, item: { id: 'rt_s1_start', realtimeSessionId: 'rt_hist_1', observedAtMs: 1795522979260, type: 'realtimeSessionStarted' } },
    { position: 2, item: { id: 'rt_s1_f1', realtimeSessionId: 'rt_hist_1', observedAtMs: 1795522984447, type: 'frame', channels: { voice_transcript: { role: 'user', text: ' 喂，係咪喺度啊？' } } } },
    { position: 3, item: { id: 'rt_s1_f2', realtimeSessionId: 'rt_hist_1', observedAtMs: 1795522985019, type: 'frame', channels: { voice_transcript: { role: 'assistant', text: '係喺度呀，你想傾咩或者要我幫你做啲咩呀？' } } } },
    { position: 4, item: { id: 'rt_s1_end', realtimeSessionId: 'rt_hist_1', observedAtMs: 1795523020667, type: 'realtimeSessionClosed', outcome: 'ended' } },
  ];
  let liveSessionCounter = 0;

  function broadcastSse(eventObj) {
    const frame = `data: ${JSON.stringify(eventObj)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { /* ignore */ }
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };

    if (url.pathname === '/api/session') return json(200, { authRequired: false, authenticated: true });
    if (url.pathname === '/api/meta') {
      return json(200, {
        status: 'ready',
        workspace: '/home/tester/project',
        accessProfile: 'full',
        autonomousMode: true,
        webWriteEnabled: true,
        capabilities: { experimentalApi: true, fileUploads: { enabled: true } },
        schema: { codexVersion: '0.171.0', clientRequests: 40, experimental: true, schemaDigest: 'voice-e2e-test' },
      });
    }
    if (url.pathname === '/api/methods') {
      const names = [
        'model/list', 'config/read', 'thread/list', 'thread/read', 'thread/turns/list',
        'thread/loaded/list', 'thread/resume', 'thread/start', 'thread/settings/update',
        'turn/start', 'turn/interrupt', 'account/read', 'account/rateLimits/read',
        'thread/realtime/listVoices', 'thread/realtime/start', 'thread/realtime/stop', 'thread/realtime/list',
      ];
      return json(200, {
        requests: names.map((method) => ({ method, allowed: true, paramsSchema: { properties: { model: {}, effort: {}, threadId: {} } } })),
        notifications: [],
        serverRequests: [],
        serverNotifications: [],
      });
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      sseClients.add(res);
      res.write(`data: ${JSON.stringify({ type: 'connected', payload: { pendingServerRequests: [], activePlans: [] } })}\n\n`);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (url.pathname === '/api/control') return json(200, { webWriteEnabled: true, autonomousMode: true });
    if (url.pathname === '/api/model-settings') {
      if (req.method === 'PUT') {
        const body = await readBody();
        if (body.threadId) modelSettingsStore.threads[body.threadId] = body;
        else modelSettingsStore.scopes[body.scopeKey || 'global'] = body;
      }
      return json(200, modelSettingsStore);
    }
    if (url.pathname === '/api/external-auth') return json(200, { codex: { authenticated: true }, agy: { installed: true, authenticated: true }, dsh: { installed: true, authenticated: true } });
    if (url.pathname === '/api/push/status') return json(200, { supported: false, enabled: false });
    if (url.pathname === '/api/conversation-settings') return json(200, { root: '/home/tester/project' });
    if (url.pathname === '/api/usage/all') return json(200, { codex: null, agy: null, colab: null });
    if (url.pathname === '/api/context-settings') return json(200, { mode: 'default', maxTokens: 0 });
    if (url.pathname === '/api/collections') return json(200, { collections: [] });
    if (url.pathname === '/api/schedules') return json(200, { schedules: [] });
    if (url.pathname === '/api/sandbox-sessions') return json(200, { sessions: [] });
    if (url.pathname === '/api/custom-providers') return json(200, { providers: [] });
    if (url.pathname === '/api/external-usage') return json(200, { providers: {} });
    if (url.pathname === '/api/colab/status') return json(200, { status: 'stopped', mode: null, balance: null });
    if (url.pathname === '/api/task-notifications') return json(200, { supported: false, enabled: false });

    if (url.pathname === '/api/rpc' && req.method === 'POST') {
      const body = await readBody();
      const { method, params = {} } = body;
      rpcCalls.push({ method, params });

      if (method === 'model/list') return json(200, { result: { data: MOCK_MODELS } });
      if (method === 'config/read') return json(200, { result: { config: { model: 'gpt-6-astra', model_reasoning_effort: 'high' } } });
      if (method === 'thread/list') return json(200, { result: { data: [thread] } });
      if (method === 'thread/loaded/list') return json(200, { result: { data: [thread.id] } });
      if (method === 'thread/read') return json(200, { result: { thread } });
      if (method === 'thread/turns/list') return json(200, { result: { data: thread.turns } });
      if (method === 'thread/resume') return json(200, { result: { thread } });
      if (method === 'account/read') return json(200, { result: { account: { type: 'chatgpt', email: 'pro@example.com', planType: 'pro' } } });
      if (method === 'account/rateLimits/read') return json(200, { result: { rateLimits: { planType: 'pro' } } });
      if (method === 'thread/realtime/listVoices') {
        return json(200, {
          result: {
            voices: {
              v1: ['cove', 'breeze', 'juniper'],
              v2: ['marin', 'cedar'],
              v3: ['marin', 'cove', 'juniper', 'breeze', 'sol', 'ember'],
              defaultV1: 'cove',
              defaultV2: 'marin',
            },
          },
        });
      }
      if (method === 'thread/realtime/list') {
        return json(200, {
          result: {
            coverage: 'ready',
            data: realtimeEntries,
            nextCursor: null,
            projectedThroughItemIndex: realtimeEntries.length,
            snapshotEnd: realtimeEntries.length,
          },
        });
      }
      if (method === 'thread/realtime/start') {
        const tid = String(params.threadId || thread.id);
        liveSessionCounter += 1;
        const sid = `rt_${liveSessionCounter}`;
        setTimeout(() => {
          broadcastSse({
            type: 'notification',
            payload: {
              method: 'thread/realtime/started',
              params: { threadId: tid, realtimeSessionId: sid, version: params.version || 'v3' },
            },
          });
          broadcastSse({
            type: 'notification',
            payload: {
              method: 'thread/realtime/sdp',
              params: {
                threadId: tid,
                sdp: 'v=0\r\no=- 42 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n',
              },
            },
          });
        }, 30);
        return json(200, { result: {} });
      }
      if (method === 'thread/realtime/stop') {
        const tid = String(params.threadId || thread.id);
        const sid = `rt_${liveSessionCounter}`;
        if (!realtimeEntries.some((row) => row.item?.realtimeSessionId === sid)) {
          const basePos = realtimeEntries.length + 10;
          realtimeEntries.push(
            { position: basePos, item: { id: `${sid}_start`, realtimeSessionId: sid, observedAtMs: 1795523300000, type: 'realtimeSessionStarted' } },
            { position: basePos + 1, item: { id: `${sid}_u1`, realtimeSessionId: sid, observedAtMs: 1795523304000, type: 'frame', channels: { voice_transcript: { role: 'user', text: '帮我检查一下当前仓库的测试状态' } } } },
            { position: basePos + 2, item: { id: `${sid}_a1`, realtimeSessionId: sid, observedAtMs: 1795523308000, type: 'frame', channels: { voice_transcript: { role: 'assistant', text: '好的，我来实时帮你查看并汇报结果。' } } } },
            { position: basePos + 3, item: { id: `${sid}_end`, realtimeSessionId: sid, observedAtMs: 1795523318000, type: 'realtimeSessionClosed', outcome: 'ended' } },
          );
        }
        setTimeout(() => {
          broadcastSse({
            type: 'notification',
            payload: { method: 'thread/realtime/closed', params: { threadId: tid, reason: 'user' } },
          });
        }, 15);
        return json(200, { result: {} });
      }
      return json(200, { result: {} });
    }
    if (url.pathname.startsWith('/api/')) return json(200, {});

    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const ext = path.extname(full);
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(full).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, rpcCalls, broadcastSse, thread });
    });
  });
}

const MOCK_WEBRTC_SCRIPT = () => {
  window.__voiceMockStats = {
    getUserMediaCalls: 0,
    stoppedTracks: 0,
    remoteDescriptions: [],
    createdPeerConnections: 0,
    closedPeerConnections: 0,
    lastMicTrack: null,
  };

  class MockTrack {
    constructor(kind) {
      this.kind = kind;
      this.enabled = true;
      this.readyState = 'live';
    }
    stop() {
      if (this.readyState !== 'ended') {
        this.readyState = 'ended';
        window.__voiceMockStats.stoppedTracks += 1;
      }
    }
  }

  class MockMediaStream {
    constructor(tracks) {
      this._tracks = tracks;
    }
    getTracks() { return this._tracks; }
    getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
  }

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      async getUserMedia() {
        window.__voiceMockStats.getUserMediaCalls += 1;
        const track = new MockTrack('audio');
        window.__voiceMockStats.lastMicTrack = track;
        return new MockMediaStream([track]);
      },
    },
  });

  class MockDataChannel {
    constructor(label) {
      this.label = label;
      this.readyState = 'open';
      this.onmessage = null;
    }
    close() { this.readyState = 'closed'; }
  }

  class MockPeerConnection {
    constructor() {
      window.__voiceMockStats.createdPeerConnections += 1;
      this.iceGatheringState = 'complete';
      this.connectionState = 'new';
      this.localDescription = null;
      this.remoteDescription = null;
      this.ontrack = null;
      this.onconnectionstatechange = null;
      this.dataChannels = [];
    }
    addTrack() {}
    createDataChannel(label) {
      const dc = new MockDataChannel(label);
      this.dataChannels.push(dc);
      return dc;
    }
    async createOffer() {
      return {
        type: 'offer',
        sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
      };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      window.__voiceMockStats.remoteDescriptions.push(desc);
      this.connectionState = 'connected';
      if (typeof this.onconnectionstatechange === 'function') this.onconnectionstatechange();
    }
    close() {
      if (this.connectionState !== 'closed') {
        this.connectionState = 'closed';
        window.__voiceMockStats.closedPeerConnections += 1;
      }
    }
    addEventListener() {}
    removeEventListener() {}
  }

  window.RTCPeerConnection = MockPeerConnection;
  window.AudioContext = undefined;
  window.webkitAudioContext = undefined;
};

test('Codex Realtime WebRTC Voice UI: model gating, WebRTC handshake, captions, mute, voice switch, and responsive layout', async (t) => {
  const executablePath = process.env.CWEB_CHROMIUM_PATH || undefined;
  const fixture = await startFixtureServer();
  const screenshotDir = process.env.CWEB_VOICE_SCREENSHOT_DIR || '';
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  t.after(async () => {
    await browser.close();
    fixture.server.closeAllConnections?.();
    fixture.server.close();
  });

  const consoleErrors = [];
  const pageErrors = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.addInitScript(MOCK_WEBRTC_SCRIPT);
  await page.addInitScript((tid) => {
    try { localStorage.setItem('cweb_last_thread', tid); } catch {}
  }, fixture.thread.id);

  await page.goto(fixture.url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#voiceCallButton:not(.hidden)', { timeout: 10_000 });
  await page.waitForSelector('#timeline:not(.hidden)', { timeout: 10_000 });

  // 0. Prettified <realtime_delegation> user bubble & persisted voice archive card in chronological order.
  await page.waitForSelector('.message.user.is-voice-delegation', { timeout: 10_000 });
  await page.waitForSelector('.voice-session-card[data-voice-session-id="rt_hist_1"]', { timeout: 10_000 });

  const initialTimelineCheck = await page.evaluate(() => {
    const timeline = document.getElementById('timeline');
    const order = [...timeline.children]
      .filter((el) => el.classList.contains('turn-block') || el.classList.contains('voice-session-card'))
      .map((el) => el.dataset.voiceSessionId || el.dataset.turnId);
    const delBubble = document.querySelector('.message.user.is-voice-delegation');
    const delInput = delBubble?.querySelector('.voice-delegation-input')?.textContent?.trim();
    const delRawTagLeak = delBubble?.textContent?.includes('<realtime_delegation>') || delBubble?.textContent?.includes('<transcript_delta>');
    const delCtxDetails = delBubble?.querySelector('.voice-delegation-context');
    const histCard = document.querySelector('.voice-session-card[data-voice-session-id="rt_hist_1"]');
    return {
      order,
      delInput,
      delRawTagLeak,
      delCtxOpenByDefault: Boolean(delCtxDetails?.open),
      delCtxRowCount: delCtxDetails?.querySelectorAll('.voice-transcript-row').length || 0,
      histOpenByDefault: Boolean(histCard?.open),
      histPreview: histCard?.querySelector('.voice-session-preview')?.textContent?.trim() || '',
    };
  });
  assert.deepEqual(initialTimelineCheck.order, ['rt_hist_1', 'turn_init_1', 'turn_delegated_2']);
  assert.equal(initialTimelineCheck.delInput, '你有没有我BB的记忆啊');
  assert.equal(initialTimelineCheck.delRawTagLeak, false);
  assert.equal(initialTimelineCheck.delCtxOpenByDefault, false);
  assert.equal(initialTimelineCheck.delCtxRowCount, 3);
  assert.equal(initialTimelineCheck.histOpenByDefault, false);
  assert.match(initialTimelineCheck.histPreview, /喂，係咪喺度啊/);

  // Expand both cards to verify clean disclosure rendering.
  await page.click('.voice-session-card[data-voice-session-id="rt_hist_1"] > summary');
  await page.click('.message.user.is-voice-delegation .voice-delegation-context > summary');
  assert.equal(await page.locator('.voice-session-card[data-voice-session-id="rt_hist_1"][open]').count(), 1);
  assert.equal(await page.locator('.message.user.is-voice-delegation .voice-delegation-context[open]').count(), 1);

  if (screenshotDir) {
    await page.evaluate(() => { window.cwebTheme?.setPreference?.('dark'); });
    await page.waitForTimeout(240);
    await page.screenshot({ path: path.join(screenshotDir, 'desktop-dark-voice-archive.png') });
    await page.evaluate(() => { window.cwebTheme?.setPreference?.('light'); });
    await page.waitForTimeout(240);
    await page.screenshot({ path: path.join(screenshotDir, 'desktop-light-voice-archive.png') });
    await page.evaluate(() => { window.cwebTheme?.setPreference?.('dark'); });
    await page.waitForTimeout(200);
  }
  // Collapse back before starting live call.
  await page.click('.voice-session-card[data-voice-session-id="rt_hist_1"] > summary');
  await page.click('.message.user.is-voice-delegation .voice-delegation-context > summary');

  // 1. Model eligibility gating: hidden on AGY / DSH / Custom, visible on Codex.
  for (const model of ['agy/gemini-4-neon', 'dsh/deepseek-flash', 'custom/gateway/deepseek-v4']) {
    await page.selectOption('#modelSelect', model);
    await page.waitForFunction(() => document.getElementById('voiceCallButton')?.classList.contains('hidden'));
  }
  await page.selectOption('#modelSelect', 'gpt-6-astra');
  await page.waitForFunction(() => !document.getElementById('voiceCallButton')?.classList.contains('hidden'));

  // A route change during setup should cancel the call before microphone access.
  assert.equal(await page.evaluate(async () => {
    const setup = window.__cwebRealtimeVoice.start();
    document.getElementById('modelSelect').value = 'agy/gemini-4-neon';
    window.dispatchEvent(new CustomEvent('cweb:models-rendered'));
    await setup;
    return window.__cwebRealtimeVoice.getState().status;
  }), 'idle');
  assert.equal(await page.evaluate(() => window.__voiceMockStats.getUserMediaCalls), 0);
  await page.selectOption('#modelSelect', 'gpt-6-astra');

  // 2. Start WebRTC voice call on active Codex thread.
  await page.click('#voiceCallButton');
  await page.waitForSelector('#voiceDock[data-status="connected"]', { timeout: 10_000 });

  const startCall = fixture.rpcCalls.find((c) => c.method === 'thread/realtime/start');
  assert.ok(startCall, 'Expected thread/realtime/start RPC');
  assert.equal(startCall.params.threadId, fixture.thread.id);
  assert.equal(startCall.params.outputModality, 'audio');
  assert.equal(startCall.params.version, 'v3');
  assert.equal(startCall.params.voice, 'cove');
  assert.equal(startCall.params.transport?.type, 'webrtc');
  assert.match(startCall.params.transport?.sdp || '', /^v=0/);

  const statsAfterStart = await page.evaluate(() => ({
    getUserMediaCalls: window.__voiceMockStats.getUserMediaCalls,
    remoteAnswerCount: window.__voiceMockStats.remoteDescriptions.length,
    remoteAnswerType: window.__voiceMockStats.remoteDescriptions[0]?.type,
  }));
  assert.equal(statsAfterStart.getUserMediaCalls, 1);
  assert.equal(statsAfterStart.remoteAnswerCount, 1);
  assert.equal(statsAfterStart.remoteAnswerType, 'answer');

  // Leaving the Codex model hides the composer entry, while an established
  // call can still be muted or ended in its own dock.
  await page.selectOption('#modelSelect', 'agy/gemini-4-neon');
  assert.equal(await page.isVisible('#voiceCallButton'), false);
  assert.equal(await page.isVisible('#voiceHangupButton'), true);
  assert.equal(await page.isEnabled('#voiceMuteButton'), true);
  assert.equal(await page.isDisabled('#voiceSelect'), true);
  await page.selectOption('#modelSelect', 'gpt-6-astra');
  assert.equal(await page.isEnabled('#voiceSelect'), true);

  // 3. Push live SSE captions and verify rendering + zero timeline protocol noise.
  fixture.broadcastSse({
    type: 'notification',
    payload: { method: 'thread/realtime/transcript/delta', params: { threadId: fixture.thread.id, role: 'user', delta: '帮我检查一下当前仓库的测试状态' } },
  });
  fixture.broadcastSse({
    type: 'notification',
    payload: { method: 'thread/realtime/transcript/done', params: { threadId: fixture.thread.id, role: 'user', text: '帮我检查一下当前仓库的测试状态' } },
  });
  fixture.broadcastSse({
    type: 'notification',
    payload: { method: 'thread/realtime/transcript/delta', params: { threadId: fixture.thread.id, role: 'assistant', delta: '好的，我来实时帮你查看并汇报结果。' } },
  });
  fixture.broadcastSse({
    type: 'notification',
    payload: { method: 'thread/realtime/transcript/done', params: { threadId: fixture.thread.id, role: 'assistant', text: '好的，我来实时帮你查看并汇报结果。' } },
  });

  await page.waitForFunction(() => document.querySelectorAll('#voiceCaptions .voice-caption-row').length === 2);
  const captionTexts = await page.locator('#voiceCaptions .voice-caption-text').allTextContents();
  assert.deepEqual(captionTexts, [
    '帮我检查一下当前仓库的测试状态',
    '好的，我来实时帮你查看并汇报结果。',
  ]);
  const protocolWorkNoise = await page.locator('#timeline .protocol-event-meta').count();
  assert.equal(protocolWorkNoise, 0, 'Realtime notifications must not pollute timeline work groups');

  if (screenshotDir) {
    await page.evaluate(() => { window.cwebTheme?.setPreference?.('dark'); });
    await page.waitForTimeout(260);
    await page.screenshot({ path: path.join(screenshotDir, 'desktop-dark-voice-live.png') });
    await page.evaluate(() => { window.cwebTheme?.setPreference?.('light'); });
    await page.waitForTimeout(260);
    await page.screenshot({ path: path.join(screenshotDir, 'desktop-light-voice-live.png') });
    await page.evaluate(() => { window.cwebTheme?.setPreference?.('dark'); });
    await page.waitForTimeout(260);
  }

  // 4. Mute & unmute toggles mic track.enabled cleanly.
  await page.click('#voiceMuteButton');
  assert.equal(await page.getAttribute('#voiceMuteButton', 'aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => window.__voiceMockStats.lastMicTrack.enabled), false);

  await page.click('#voiceMuteButton');
  assert.equal(await page.getAttribute('#voiceMuteButton', 'aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => window.__voiceMockStats.lastMicTrack.enabled), true);

  // 5. Switch voice mid-call -> cleanly stops & restarts with new voice persisted.
  await page.selectOption('#voiceSelect', 'juniper');
  await page.waitForFunction(() => window.__cwebRealtimeVoice?.getState?.().voice === 'juniper' && window.__cwebRealtimeVoice?.getState?.().status === 'connected', { timeout: 10_000 });
  const startCalls = fixture.rpcCalls.filter((c) => c.method === 'thread/realtime/start');
  assert.equal(startCalls.length, 2);
  assert.equal(startCalls[1].params.voice, 'juniper');
  assert.equal(await page.evaluate(() => localStorage.getItem('cweb_realtime_voice_v1')), 'juniper');

  // 6. Responsive mobile checks (390px and 320px): zero horizontal overflow & >=44px touch targets.
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(80);
    const metrics = await page.evaluate(() => {
      const box = (id) => {
        const el = document.getElementById(id);
        const r = el?.getBoundingClientRect();
        return r ? { width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right) } : null;
      };
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        callBtn: box('voiceCallButton'),
        voiceSelect: box('voiceSelect'),
        muteBtn: box('voiceMuteButton'),
        hangupBtn: box('voiceHangupButton'),
      };
    });
    assert.ok(metrics.scrollWidth <= metrics.innerWidth, `Horizontal overflow at ${width}px: ${metrics.scrollWidth} > ${metrics.innerWidth}`);
    assert.ok(metrics.callBtn.height >= 44 && metrics.callBtn.width >= 44, `voiceCallButton too small at ${width}px: ${JSON.stringify(metrics.callBtn)}`);
    assert.ok(metrics.voiceSelect.height >= 44, `voiceSelect too small at ${width}px`);
    assert.ok(metrics.muteBtn.height >= 44, `voiceMuteButton too small at ${width}px`);
    assert.ok(metrics.hangupBtn.height >= 44, `voiceHangupButton too small at ${width}px`);

    if (screenshotDir) {
      await page.screenshot({ path: path.join(screenshotDir, `mobile-${width}-dark-voice-live.png`) });
    }
  }

  // 7. Hang up -> stops mic track, closes peer connection, notifies server, hides dock,
  // and immediately mounts the finished call's transcript archive card in #timeline.
  await page.click('#voiceHangupButton');
  await page.waitForFunction(() => document.getElementById('voiceDock')?.classList.contains('hidden'));
  await page.waitForSelector('.voice-session-card[data-voice-session-id="rt_2"]', { timeout: 10_000 });

  const afterHangupOrder = await page.evaluate(() => {
    const timeline = document.getElementById('timeline');
    return [...timeline.children]
      .filter((el) => el.classList.contains('turn-block') || el.classList.contains('voice-session-card'))
      .map((el) => el.dataset.voiceSessionId || el.dataset.turnId);
  });
  assert.deepEqual(afterHangupOrder, ['rt_hist_1', 'turn_init_1', 'turn_delegated_2', 'rt_1', 'rt_2']);

  // Expand the newly archived card on mobile 320px and verify zero horizontal overflow.
  await page.click('.voice-session-card[data-voice-session-id="rt_2"] > summary');
  await page.click('.message.user.is-voice-delegation .voice-delegation-context > summary');
  await page.waitForTimeout(100);
  const mobileArchiveMetrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    mobileArchiveMetrics.scrollWidth <= mobileArchiveMetrics.innerWidth,
    `Archive card horizontal overflow at 320px: ${mobileArchiveMetrics.scrollWidth} > ${mobileArchiveMetrics.innerWidth}`,
  );
  if (screenshotDir) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(screenshotDir, 'mobile-390-dark-voice-archive.png') });
  }

  const stopCalls = fixture.rpcCalls.filter((c) => c.method === 'thread/realtime/stop');
  assert.ok(stopCalls.length >= 2, 'Expected stop RPC for voice switch + final hang-up');
  const finalStats = await page.evaluate(() => ({
    stoppedTracks: window.__voiceMockStats.stoppedTracks,
    closedPeerConnections: window.__voiceMockStats.closedPeerConnections,
    createdPeerConnections: window.__voiceMockStats.createdPeerConnections,
  }));
  assert.equal(finalStats.stoppedTracks, finalStats.createdPeerConnections);
  assert.equal(finalStats.closedPeerConnections, finalStats.createdPeerConnections);

  assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoogleMonitor, READ_SCOPE, POWER_SCOPE } from '../src/google-monitor.mjs';
import { sanitizedCodexEnv } from '../src/codex-client.mjs';

test('createGoogleMonitor uses scoped OAuth, retries GET once on 401, never replays POST power, and strips CWEB_ vars', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-gm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sf = path.join(dir, 'secret');
  fs.writeFileSync(sf, 'secret-val\n', { mode: 0o600 });
  const env = {
    PATH: '/usr/bin', HOME: '/root',
    CWEB_GOOGLE_MONITOR_BASE_URL: 'http://127.0.0.1:18770',
    CWEB_GOOGLE_MONITOR_TOKEN_URL: 'http://127.0.0.1:18080/realms/test/token',
    CWEB_GOOGLE_MONITOR_CLIENT_ID: 'api-monitor-google-status-power',
    CWEB_GOOGLE_MONITOR_CLIENT_SECRET_FILE: sf,
    CWEB_GOOGLE_MONITOR_RESOURCE: 'https://api.example/google-ultra/monitor',
    CWEB_GOOGLE_MONITOR_SCOPE: `${READ_SCOPE} ${POWER_SCOPE}`,
  };
  assert.equal(sanitizedCodexEnv(env).CWEB_GOOGLE_MONITOR_CLIENT_SECRET_FILE, undefined);
  let tok = 0, stCalls = 0, pwrCalls = 0, rejectOnce = false, rejectPwr = false, readinessUrl = '';
  const gm = createGoogleMonitor({
    env,
    fetchImpl: async (url) => {
      if (url === env.CWEB_GOOGLE_MONITOR_TOKEN_URL) return new Response(JSON.stringify({ access_token: `t${++tok}`, token_type: 'Bearer', expires_in: 300, scope: env.CWEB_GOOGLE_MONITOR_SCOPE }), { status: 200 });
      if (new URL(url).pathname === '/colab-monitor/status') {
        if (new URL(url).searchParams.has('readiness')) readinessUrl = url;
        stCalls++;
        if (rejectOnce) { rejectOnce = false; return new Response('{}', { status: 401 }); }
        return new Response(JSON.stringify({ success: true, state: 'booting', mode: 'flash', bootStartedAt: 1000.5, serverNow: 1024.5, bootElapsedSeconds: 24, balance: 925.96 }), { status: 200 });
      }
      pwrCalls++;
      return new Response(JSON.stringify({ ok: !rejectPwr, state: 'booting', mode: 'flash', bootStartedAt: 1000.5, serverNow: 1000.5 }), { status: rejectPwr ? 401 : 200 });
    },
  });
  assert.equal((await (await gm.request('/colab-monitor/status')).json()).bootStartedAt, 1000.5);
  rejectOnce = true;
  assert.equal((await gm.request('/colab-monitor/status')).status, 200);
  assert.equal(tok, 2); assert.equal(stCalls, 3);
  assert.equal((await gm.request('/colab-monitor/power', { method: 'POST', body: '{"action":"flash"}' })).status, 200);
  rejectPwr = true;
  await assert.rejects(() => gm.request('/colab-monitor/power', { method: 'POST', body: '{"action":"flash"}' }), /authorization rejected/);
  assert.equal(pwrCalls, 2);
  await gm.request('/colab-monitor/status', { readinessOnly: true });
  assert.equal(new URL(readinessUrl).search, '?readiness=1');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listCodexMcpServers, mcpDisabledConfigArgs, readCodexMcpServers } from '../src/mcp-servers.mjs';

function fakeCli(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-mcp-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fake-codex');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

const LIST = `cat <<'JSON'
[{"name":"alpha","enabled":true,"auth_status":"unsupported","transport":{"type":"stdio","command":"SECRET-CMD","args":["--token","SECRET-ARG"],"env":{"K":"SECRET-ENV"}}},{"name":"beta","enabled":true,"transport":{"type":"streamable_http","url":"https://SECRET-URL.example/mcp","bearer_token_env_var":"SECRET_ENV_NAME","http_headers":{"Authorization":"SECRET-HEADER"}}},{"name":"alpha","transport":{"type":"stdio"}}]
JSON`;

test('MCP listing returns only name, kind and transport type', async (t) => {
  const codexBin = fakeCli(t, LIST);
  const servers = await listCodexMcpServers({ codexBin, codexHome: os.tmpdir() });
  assert.deepEqual(servers, [
    { name: 'alpha', kind: 'config', transport: { type: 'stdio' } },
    { name: 'beta', kind: 'config', transport: { type: 'streamable_http' } },
  ]);
  const serialized = JSON.stringify(servers);
  for (const secret of ['SECRET-CMD', 'SECRET-ARG', 'SECRET-ENV', 'SECRET-URL', 'SECRET-HEADER', 'SECRET_ENV_NAME']) {
    assert.equal(serialized.includes(secret), false, `${secret} must not leave the listing`);
  }
});

test('MCP listing reads the source Codex home through the configured executable', async (t) => {
  const codexBin = fakeCli(t, 'printf \'[{"name":"%s","transport":{"type":"stdio"}}]\' "$CODEX_HOME"');
  const home = path.join(os.tmpdir(), 'cweb-mcp-home-check');
  const servers = await listCodexMcpServers({ codexBin, codexHome: home });
  assert.deepEqual(servers.map((server) => server.name), [home]);
});

test('MCP listing fails closed on errors, malformed output and timeouts without echoing output', async (t) => {
  const failing = fakeCli(t, 'echo "SECRET-STDERR" >&2; echo "SECRET-STDOUT"; exit 3');
  await assert.rejects(listCodexMcpServers({ codexBin: failing, codexHome: os.tmpdir() }), (error) => {
    assert.equal(error.code, 'MCP_SERVERS_UNAVAILABLE');
    assert.equal(error.message.includes('SECRET'), false);
    return true;
  });
  const malformed = fakeCli(t, 'echo "{\\"servers\\": 1}"');
  await assert.rejects(listCodexMcpServers({ codexBin: malformed, codexHome: os.tmpdir() }), { code: 'MCP_SERVERS_UNAVAILABLE' });
  const slow = fakeCli(t, 'sleep 5; echo "[]"');
  await assert.rejects(listCodexMcpServers({ codexBin: slow, codexHome: os.tmpdir(), timeoutMs: 200 }), { code: 'MCP_SERVERS_UNAVAILABLE' });
});

test('disabled MCP arguments cover every unchosen server, quote unusual names and come as flat -c pairs', () => {
  assert.deepEqual(mcpDisabledConfigArgs(['alpha', 'beta', 'gamma'], ['beta']), [
    '-c', 'mcp_servers.alpha.enabled=false',
    '-c', 'mcp_servers.gamma.enabled=false',
  ]);
  assert.deepEqual(mcpDisabledConfigArgs(['a.b', 'c d'], []), [
    '-c', 'mcp_servers."a.b".enabled=false',
    '-c', 'mcp_servers."c d".enabled=false',
  ]);
  assert.deepEqual(mcpDisabledConfigArgs(['alpha'], ['alpha', 'stale-name']), []);
});

test('the runtime reads every configured name and the display list keeps every selectable name', async (t) => {
  const longName = 'L'.repeat(150);
  const names = [longName, ...Array.from({ length: 299 }, (_, index) => `srv-${index}`)];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-mcp-full-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listing = path.join(dir, 'listing.json');
  fs.writeFileSync(listing, JSON.stringify(names.map((name) => ({ name, transport: { type: 'stdio', args: ['x'.repeat(4096)] } }))));
  const codexBin = fakeCli(t, `cat ${JSON.stringify(listing)}`);
  const all = await readCodexMcpServers({ codexBin, codexHome: os.tmpdir() });
  assert.equal(all.length, 300);
  assert.equal(all[0].name, longName);
  const disabled = mcpDisabledConfigArgs(all.map((server) => server.name), ['srv-0']).filter((arg) => arg !== '-c');
  assert.equal(disabled.includes(`mcp_servers.${longName}.enabled=false`), true);
  assert.equal(disabled.includes('mcp_servers.srv-298.enabled=false'), true);
  assert.equal(disabled.length, 299);
  const display = await listCodexMcpServers({ codexBin, codexHome: os.tmpdir() });
  assert.equal(display.some((server) => server.name === longName), false);
  assert.deepEqual(display.map(s => s.name), names.slice(1));
});

test('an entry without a usable name fails the whole listing instead of being skipped', async (t) => {
  const codexBin = fakeCli(t, 'echo \'[{"name":"ok"},{"transport":{"type":"stdio"}}]\'');
  await assert.rejects(readCodexMcpServers({ codexBin, codexHome: os.tmpdir() }), { code: 'MCP_SERVERS_UNAVAILABLE' });
});

test('allocation editor can distinguish process, loopback and network addresses without exposing endpoints', async t => {
  const servers = [{name:'process',transport:{type:'stdio'}},
    {name:'local',transport:{type:'streamable_http',url:'http://127.0.0.1:7777/private'}},
    {name:'network',transport:{type:'streamable_http',url:Object.assign(new URL('https://example.org/path'), { username: 'user', password: 'secret' }).href}},
    {name:'legacy',enabled:false,transport:{type:'http'}}];
  const codexBin = fakeCli(t, "cat <<'JSON'\n" + JSON.stringify(servers) + '\nJSON');
  const result = await listCodexMcpServers({ codexBin, codexHome: os.tmpdir(), describeConnection:true });
  assert.deepEqual(result.map(row=>row.connection), ['process','loopback','network','unknown']);
  assert.equal(result[3].enabled, false);
  assert.doesNotMatch(JSON.stringify(result), /7777|private|secret|example.org/);
});

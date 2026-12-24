// Optional Linux infrastructure tests; never connect to a real development host.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let root = path.dirname(fileURLToPath(import.meta.url));
while (!fs.existsSync(path.join(root, 'package.json')) && path.dirname(root) !== root) root = path.dirname(root);
const probe = process.platform === 'linux'
  ? spawnSync('python3', ['-B', '-c', 'import os, signal; assert hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")'], { encoding: 'utf8', timeout: 5000 })
  : null;
const skip = probe?.status === 0 ? false : 'Optional watchdog tests require Linux and Python 3.9+ with pidfd support';

test('shared development-link watchdog configuration and recovery safety', { skip, timeout: 20000 }, () => {
  const result = spawnSync('python3', ['-B', path.join(root, 'test/deploy/test_development_tunnel_watchdog.py')], {
    cwd: root, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran \d+ tests[\s\S]*\nOK\b/);
});

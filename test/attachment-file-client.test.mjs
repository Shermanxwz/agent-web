import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAttachmentViaStdio } from '../src/attachment-file-client.mjs';

test('the stdio upload helper writes only the file and closes its own process', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-file-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'codex');
  const record = path.join(dir, 'calls.jsonl');
  const pidFile = path.join(dir, 'pid');
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs=require('node:fs'),readline=require('node:readline');
if(Object.keys(process.env).some(key=>key.startsWith('CWEB_')))process.exit(8);
fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
readline.createInterface({input:process.stdin}).on('line',line=>{
 const message=JSON.parse(line);fs.appendFileSync(${JSON.stringify(record)},JSON.stringify({method:message.method})+'\\n');
 if(message.method==='initialize')process.stdout.write(JSON.stringify({id:message.id,result:{}})+'\\n');
 else if(message.method==='initialized'){}
 else if(message.method==='fs/writeFile'){fs.writeFileSync(message.params.path,Buffer.from(message.params.dataBase64,'base64'));process.stdout.write(JSON.stringify({id:message.id,result:{}})+'\\n');}
 else process.exit(9);
});
`, { mode: 0o755 });
  const destination = path.join(dir, 'image.png');
  const bytes = Buffer.alloc(5 * 1024 * 1024, 97);
  await writeAttachmentViaStdio({ codexBin: file, workspace: dir, experimental: false, rpcTimeoutMs: 5000,
    maxStdinBufferBytes: 96 * 1024 * 1024, maxJsonlLineBytes: 128 * 1024 * 1024 },
  { path: destination, dataBase64: bytes.toString('base64') }, null, { ...process.env, CWEB_TEST_SECRET: 'not-for-codex' });
  assert.deepEqual(fs.readFileSync(destination), bytes);
  const methods = fs.readFileSync(record, 'utf8').trim().split('\n').map((line) => JSON.parse(line).method);
  assert.deepEqual(methods, ['initialize', 'initialized', 'fs/writeFile']);
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), (error) => error.code === 'ESRCH');
});

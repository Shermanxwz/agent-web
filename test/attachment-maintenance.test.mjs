import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ATTACHMENT_RETENTION_MS,
  attachmentFilePath,
  pruneAttachmentStaging,
  pruneAttachmentWorkspaces,
  rememberAttachmentWorkspace,
} from '../src/attachment-maintenance.mjs';

test('attachment cleanup removes only owned files older than seven days', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-attachments-'));
  const root = path.join(workspace, '.cweb-uploads');
  const oldBatch = path.join(root, 'upload-oldbatch');
  const freshBatch = path.join(root, 'upload-freshbatch');
  fs.mkdirSync(oldBatch, { recursive: true });
  fs.mkdirSync(freshBatch, { recursive: true });
  const oldFile = path.join(oldBatch, 'file-oldfile1-expired.txt');
  const freshFile = path.join(freshBatch, 'file-fresh01-kept.txt');
  const unrelated = path.join(oldBatch, 'operator-file.txt');
  fs.writeFileSync(oldFile, 'expired');
  fs.writeFileSync(freshFile, 'kept');
  fs.writeFileSync(unrelated, 'keep');
  const now = Date.now();
  const old = new Date(now - ATTACHMENT_RETENTION_MS - 1_000);
  fs.utimesSync(oldFile, old, old);

  const result = pruneAttachmentWorkspaces([workspace], { now });
  assert.ok(result.removed.includes(oldFile));
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(freshFile), true);
  assert.equal(fs.existsSync(unrelated), true);
  assert.equal(fs.existsSync(oldBatch), true);
  assert.equal(fs.existsSync(freshBatch), true);
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('attachment cleanup removes an empty owned batch and stale staging files', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-attachments-empty-'));
  const root = path.join(workspace, '.cweb-uploads', 'upload-emptybat');
  fs.mkdirSync(root, { recursive: true });
  const stateDir = path.join(workspace, 'state');
  const staging = path.join(stateDir, 'attachment-staging');
  fs.mkdirSync(staging, { recursive: true });
  const staged = path.join(staging, 'upload-emptybat-file-oldfile1.tmp');
  fs.writeFileSync(staged, 'temporary');
  const now = Date.now();
  const old = new Date(now - ATTACHMENT_RETENTION_MS - 1_000);
  fs.utimesSync(staged, old, old);

  const result = pruneAttachmentWorkspaces([workspace], { now });
  assert.ok(result.removed.includes(root));
  assert.equal(fs.existsSync(root), false);
  const stagingRemoved = pruneAttachmentStaging(stateDir, { now, maxAgeMs: ATTACHMENT_RETENTION_MS });
  assert.deepEqual(stagingRemoved, [staged]);
  assert.equal(fs.existsSync(staged), false);
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('attachment paths stay inside the project-owned upload directory', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-attachments-path-'));
  const target = attachmentFilePath(workspace, 'upload-batch123', 'file-file1234', '../escape.txt');
  assert.equal(path.dirname(target), path.join(workspace, '.cweb-uploads', 'upload-batch123'));
  assert.match(path.basename(target), /^file-file1234-.*escape\.txt$/);
  const stateDir = path.join(workspace, 'state');
  rememberAttachmentWorkspace(stateDir, workspace);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'attachment-workspaces.json'), 'utf8')), [workspace]);
  fs.rmSync(workspace, { recursive: true, force: true });
});

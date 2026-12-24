import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uploadRef } from '../public/conversation-file-refs.js';
import {
  ATTACHMENT_RETENTION_MS,
  attachmentFilePath,
  attachmentStagingDirectory,
  pruneAttachmentStaging,
  pruneAttachmentWorkspaces,
  pruneTrackedAttachmentArtifacts,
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

test('localized attachment names fit a single component, render and expire', t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-attachment-names-'));
  t.after(() => fs.rmSync(workspace, {recursive:true, force:true}));
  const batch = 'upload-files1234';
  const id = 'file-00000000-0000-4000-8000-000000000104';
  const dir = path.join(workspace,'.cweb-uploads',batch);
  fs.mkdirSync(dir,{recursive:true});
  for (const name of ['广告／周报.pdf','图'.repeat(70)+'.pdf','🌏'.repeat(60)+'.pdf']) {
    const file = attachmentFilePath(workspace,batch,id,name);
    assert.equal(path.dirname(file),dir);
    assert.ok(Buffer.byteLength(path.basename(file)) <= 255);
    assert.match(uploadRef(file).name,/^[^�]+\.pdf$/);
    fs.writeFileSync(file,'fixture');
  }
  assert.equal(pruneAttachmentWorkspaces([workspace],{now:Date.now()+ATTACHMENT_RETENTION_MS+1000}).removed.length,4);
  assert.equal(fs.existsSync(dir),false);
});

test('attachment cleanup skips hardlinked files and forbidden mounts', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-attachments-safe-'));
  const safeWorkspace = path.join(base, 'safe-ws');
  const badRoot = path.join(base, 'forbidden-mount');
  const safeBatch = path.join(safeWorkspace, '.cweb-uploads', 'upload-batchsafe');
  const badBatch = path.join(badRoot, '.cweb-uploads', 'upload-batchbad1');
  const badState = path.join(badRoot, 'state');
  const badStaging = path.join(badState, 'attachment-staging');
  fs.mkdirSync(safeBatch, { recursive: true });
  fs.mkdirSync(badBatch, { recursive: true });
  fs.mkdirSync(badStaging, { recursive: true });

  const hardFile = path.join(safeBatch, 'file-hardlink1-keep.txt');
  const externalRef = path.join(base, 'external-ref.txt');
  fs.writeFileSync(hardFile, 'shared');
  fs.linkSync(hardFile, externalRef);
  const badFile = path.join(badBatch, 'file-badfile1-mount.txt');
  fs.writeFileSync(badFile, 'mount-data');
  const badStaged = path.join(badStaging, 'upload-badstage.tmp');
  fs.writeFileSync(badStaged, 'staged');

  const now = Date.now();
  const expired = new Date(now - ATTACHMENT_RETENTION_MS - 1_000);
  fs.utimesSync(hardFile, expired, expired);
  fs.utimesSync(badFile, expired, expired);
  fs.utimesSync(badStaged, expired, expired);

  const wsRes = pruneAttachmentWorkspaces([safeWorkspace, badRoot], { now, forbiddenMounts: [badRoot] });
  assert.deepEqual(wsRes.removed, []);
  assert.equal(fs.existsSync(hardFile), true);
  assert.equal(fs.existsSync(badFile), true);

  const trackedRes = pruneTrackedAttachmentArtifacts(badState, { fallbackWorkspaces: [badRoot], now, forbiddenMounts: [badRoot] });
  assert.deepEqual(trackedRes.removed, []);
  assert.deepEqual(trackedRes.stagingRemoved, []);
  assert.equal(fs.existsSync(badStaged), true);
  fs.rmSync(base, { recursive: true, force: true });
});

test('attachment workspace registry evicts confirmed deleted local workspaces while keeping live and fallback ones', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-attachments-evict-'));
  const liveWs = path.join(base, 'conversation-live');
  const deadWs = path.join(base, 'conversation-deleted');
  const deadSandbox = path.join(base, '.sandbox', 'sandbox-deleted');
  const fallbackDead = path.join(base, 'fallback-keep-registered');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(liveWs, { recursive: true });
  fs.mkdirSync(deadWs, { recursive: true });
  fs.mkdirSync(deadSandbox, { recursive: true });
  fs.mkdirSync(fallbackDead, { recursive: true });

  rememberAttachmentWorkspace(stateDir, liveWs);
  rememberAttachmentWorkspace(stateDir, deadWs);
  rememberAttachmentWorkspace(stateDir, deadSandbox);
  rememberAttachmentWorkspace(stateDir, fallbackDead);

  fs.rmSync(deadWs, { recursive: true, force: true });
  fs.rmSync(deadSandbox, { recursive: true, force: true });
  fs.rmSync(fallbackDead, { recursive: true, force: true });

  const res = pruneTrackedAttachmentArtifacts(stateDir, { fallbackWorkspaces: [fallbackDead] });
  assert.deepEqual(res.workspacesEvicted.sort(), [deadSandbox, deadWs].sort());
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'attachment-workspaces.json'), 'utf8'));
  assert.deepEqual(saved.sort(), [fallbackDead, liveWs].sort());
  fs.rmSync(base, { recursive: true, force: true });
});

test('isolated staging cleanup never touches old project originals', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-collection-attachments-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const colRoot = path.join(base, 'collection-alpha');
  const colGateway = path.join(colRoot, '.gateway');
  const colProject = path.join(colRoot, 'projects', 'demo');
  const colOriginal = attachmentFilePath(colProject, 'upload-colbatch1', 'file-colfile1', 'spec.pdf');
  const stagingDir = attachmentStagingDirectory(colGateway);
  const staleTmp = path.join(stagingDir, 'upload-stale001.tmp');
  const freshTmp = path.join(stagingDir, 'upload-fresh001.tmp');

  fs.mkdirSync(path.dirname(colOriginal), { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.writeFileSync(colOriginal, 'collection-retained-original');
  fs.writeFileSync(staleTmp, 'stale-staging-bytes');
  fs.writeFileSync(freshTmp, 'fresh-staging-bytes');

  const now = Date.now();
  const veryOld = new Date(now - (30 * 24 * 60 * 60 * 1000));
  const staleStagingTime = new Date(now - (48 * 60 * 60 * 1000));
  fs.utimesSync(colOriginal, veryOld, veryOld);
  fs.utimesSync(staleTmp, staleStagingTime, staleStagingTime);

  const stagingRemoved = pruneAttachmentStaging(colGateway, { now });
  assert.deepEqual(stagingRemoved, [staleTmp]);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);
  assert.equal(fs.existsSync(colOriginal), true);
  assert.equal(fs.readFileSync(colOriginal, 'utf8'), 'collection-retained-original');
});

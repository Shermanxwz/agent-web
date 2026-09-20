import fs from 'node:fs';
import path from 'node:path';

export const ATTACHMENT_DIRECTORY = '.cweb-uploads';
export const ATTACHMENT_RETENTION_DAYS = 7;
export const ATTACHMENT_RETENTION_MS = ATTACHMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const ATTACHMENT_STAGING_DIRECTORY = 'attachment-staging';
export const ATTACHMENT_WORKSPACES_FILE = 'attachment-workspaces.json';

const WORKSPACE_LIMIT = 256;
const WORKSPACE_NAME = /^\/|^[A-Za-z]:[\\/]/;
const BATCH_ID = /^upload-[A-Za-z0-9_-]{8,128}$/;
const FILE_ID = /^file-[A-Za-z0-9_-]{8,128}$/;
const OWNED_FILE = /^file-[A-Za-z0-9_-]{8,128}-.+$/;

function asAbsoluteWorkspace(value) {
  const workspace = path.resolve(String(value || ''));
  if (!WORKSPACE_NAME.test(String(value || '')) || !path.isAbsolute(workspace)) {
    throw new Error('Attachment workspace must be an absolute path');
  }
  return workspace;
}

function safeId(value, pattern, label) {
  const id = String(value || '');
  if (!pattern.test(id)) throw new Error(`Invalid attachment ${label}`);
  return id;
}

export function attachmentRoot(workspace) {
  return path.join(asAbsoluteWorkspace(workspace), ATTACHMENT_DIRECTORY);
}

export function attachmentBatchPath(workspace, batchId) {
  return path.join(attachmentRoot(workspace), safeId(batchId, BATCH_ID, 'batch id'));
}

export function safeAttachmentName(name) {
  const raw = String(name || '').replace(/[\\/]/g, '_');
  const base = path.basename(raw) || 'attachment';
  return base
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .trim()
    .slice(0, 180) || 'attachment';
}

export function attachmentFilePath(workspace, batchId, fileId, name) {
  const id = safeId(fileId, FILE_ID, 'file id');
  return path.join(attachmentBatchPath(workspace, batchId), `${id}-${safeAttachmentName(name)}`);
}

function workspaceFile(stateDir) {
  return path.join(path.resolve(stateDir), ATTACHMENT_WORKSPACES_FILE);
}

export function loadAttachmentWorkspaces(stateDir) {
  try {
    const value = JSON.parse(fs.readFileSync(workspaceFile(stateDir), 'utf8'));
    if (!Array.isArray(value)) return [];
    return [...new Set(value
      .filter((item) => typeof item === 'string' && path.isAbsolute(item))
      .map((item) => path.resolve(item)))].slice(-WORKSPACE_LIMIT);
  } catch {
    return [];
  }
}

export function rememberAttachmentWorkspace(stateDir, workspace) {
  const root = path.resolve(stateDir);
  const next = [...new Set([...loadAttachmentWorkspaces(root), asAbsoluteWorkspace(workspace)])].slice(-WORKSPACE_LIMIT);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = path.join(root, `${ATTACHMENT_WORKSPACES_FILE}.tmp-${process.pid}`);
  fs.writeFileSync(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, workspaceFile(root));
  try { fs.chmodSync(workspaceFile(root), 0o600); } catch { /* best effort on non-POSIX filesystems */ }
  return next;
}

function isOwnedBatch(name) {
  return BATCH_ID.test(name);
}

function isOwnedFile(name) {
  return OWNED_FILE.test(name);
}

function safeDirectoryStat(target) {
  try {
    const stat = fs.lstatSync(target);
    return stat.isDirectory() && !stat.isSymbolicLink() ? stat : null;
  } catch {
    return null;
  }
}

export function pruneAttachmentWorkspaces(workspaces, { now = Date.now(), maxAgeMs = ATTACHMENT_RETENTION_MS } = {}) {
  const removed = [];
  for (const rawWorkspace of [...new Set((workspaces || []).filter(Boolean).map((item) => path.resolve(String(item))))]) {
    const root = path.join(rawWorkspace, ATTACHMENT_DIRECTORY);
    if (!safeDirectoryStat(root)) continue;
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!isOwnedBatch(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const batch = path.join(root, entry.name);
      let files;
      try { files = fs.readdirSync(batch, { withFileTypes: true }); } catch { continue; }
      for (const file of files) {
        if (!isOwnedFile(file.name) || file.isDirectory()) continue;
        const target = path.join(batch, file.name);
        let stat;
        try { stat = fs.lstatSync(target); } catch { continue; }
        if (now - stat.mtimeMs < maxAgeMs) continue;
        fs.rmSync(target, { recursive: false, force: true });
        removed.push(target);
      }
      try {
        if (fs.readdirSync(batch).length === 0) {
          fs.rmSync(batch, { recursive: true, force: true });
          removed.push(batch);
        }
      } catch { /* another cleanup or an operator may have removed it */ }
    }
  }
  return { workspaces: [...new Set((workspaces || []).filter(Boolean).map((item) => path.resolve(String(item))))], removed };
}

export function attachmentStagingDirectory(stateDir) {
  return path.join(path.resolve(stateDir), ATTACHMENT_STAGING_DIRECTORY);
}

export function pruneAttachmentStaging(stateDir, { now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const root = attachmentStagingDirectory(stateDir);
  if (!safeDirectoryStat(root)) return [];
  const removed = [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return removed; }
  for (const entry of entries) {
    if (!/^upload-[A-Za-z0-9_-]+\.tmp$/.test(entry.name)) continue;
    const target = path.join(root, entry.name);
    let stat;
    try { stat = fs.lstatSync(target); } catch { continue; }
    if (now - stat.mtimeMs < maxAgeMs) continue;
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(target);
  }
  return removed;
}

export function pruneTrackedAttachmentArtifacts(stateDir, { fallbackWorkspaces = [], now = Date.now() } = {}) {
  const workspaces = [...new Set([...loadAttachmentWorkspaces(stateDir), ...fallbackWorkspaces
    .filter(Boolean).map((item) => path.resolve(String(item)))])].slice(-WORKSPACE_LIMIT);
  const attachments = pruneAttachmentWorkspaces(workspaces, { now });
  const staging = pruneAttachmentStaging(stateDir, { now });
  return { ...attachments, stagingRemoved: staging };
}

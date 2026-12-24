import { isSafeLocalPath, loadForbiddenMounts } from './lifecycle-maintenance.mjs';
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

export function safeAttachmentName(name, maxBytes = 255) {
  const base = String(name || '').normalize('NFKC')
    .replace(/[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_')
    .trim() || 'attachment';
  // NAME_MAX includes the file ID. Keep the extension and whole code points.
  const suffix = path.extname(base);
  const ext = Buffer.byteLength(suffix) <= 32 ? suffix : '';
  let stem = '', remaining = maxBytes - Buffer.byteLength(ext);
  for (const char of base.slice(0, base.length - ext.length)) {
    remaining -= Buffer.byteLength(char);
    if (remaining < 0 || stem.length + char.length + ext.length > 180) break;
    stem += char;
  }
  return stem + ext;
}

export function attachmentFilePath(workspace, batchId, fileId, name) {
  const id = safeId(fileId, FILE_ID, 'file id');
  return path.join(attachmentBatchPath(workspace, batchId), `${id}-${safeAttachmentName(name, 255 - id.length - 1)}`);
}

function workspaceFile(stateDir) {
  return path.join(path.resolve(stateDir), ATTACHMENT_WORKSPACES_FILE);
}

export function loadAttachmentWorkspaces(stateDir) {
  try {
    const st = fs.lstatSync(workspaceFile(stateDir));
    if (st.isSymbolicLink() || !st.isFile() || st.size > 4 * 1024 * 1024) throw new Error('Unsafe or oversized attachment registry');
    const value = JSON.parse(fs.readFileSync(workspaceFile(stateDir), 'utf8'));
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !path.isAbsolute(item))) throw new Error('Invalid attachment registry');
    return [...new Set(value
      .filter((item) => typeof item === 'string' && path.isAbsolute(item))
      .map((item) => path.resolve(item)))];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function forgetAttachmentWorkspace(stateDir, workspace) {
  const current = loadAttachmentWorkspaces(stateDir);
  const next = current.filter(dir => dir !== path.resolve(workspace));
  if (next.length !== current.length) writeAttachmentWorkspaces(stateDir, next);
}

export function rememberAttachmentWorkspace(stateDir, workspace) {
  const root = path.resolve(stateDir);
  const next = [...new Set([...loadAttachmentWorkspaces(root), asAbsoluteWorkspace(workspace)])];
  writeAttachmentWorkspaces(root, next);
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
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function pruneAttachmentWorkspaces(workspaces, { now = Date.now(), maxAgeMs = ATTACHMENT_RETENTION_MS, forbiddenMounts = null } = {}) {
  const removed = [];
  const badMounts = forbiddenMounts !== null ? forbiddenMounts : loadForbiddenMounts();
  for (const rawWorkspace of [...new Set((workspaces || []).filter(Boolean).map((item) => path.resolve(String(item))))]) {
    if (!isSafeLocalPath(rawWorkspace, badMounts)) continue;
    const root = path.join(rawWorkspace, ATTACHMENT_DIRECTORY);
    if (!isSafeLocalPath(root, badMounts) || !safeDirectoryStat(root)) continue;
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (!isOwnedBatch(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const batch = path.join(root, entry.name);
      if (!isSafeLocalPath(batch, badMounts)) continue;
      let files;
      try { files = fs.readdirSync(batch, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const file of files) {
        if (!isOwnedFile(file.name) || file.isDirectory() || file.isSymbolicLink()) continue;
        const target = path.join(batch, file.name);
        if (!isSafeLocalPath(target, badMounts)) continue;
        let stat;
        try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
        if (now - stat.mtimeMs < maxAgeMs) continue;
        fs.rmSync(target, { recursive: false, force: true });
        removed.push(target);
      }
      try {
        if (fs.readdirSync(batch).length === 0) {
          fs.rmdirSync(batch);
          removed.push(batch);
        }
      } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
    }
  }
  return { workspaces: [...new Set((workspaces || []).filter(Boolean).map((item) => path.resolve(String(item))))], removed };
}

export function attachmentStagingDirectory(stateDir) {
  return path.join(path.resolve(stateDir), ATTACHMENT_STAGING_DIRECTORY);
}

export function pruneAttachmentStaging(stateDir, { now = Date.now(), maxAgeMs = 24 * 60 * 60 * 1000, forbiddenMounts = null } = {}) {
  const badMounts = forbiddenMounts !== null ? forbiddenMounts : loadForbiddenMounts();
  const root = attachmentStagingDirectory(stateDir);
  if (!isSafeLocalPath(stateDir, badMounts) || !isSafeLocalPath(root, badMounts) || !safeDirectoryStat(root)) return [];
  const removed = [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return removed; throw error; }
  for (const entry of entries) {
    if (!/^upload-[A-Za-z0-9_-]+\.tmp$/.test(entry.name) || entry.isSymbolicLink()) continue;
    const target = path.join(root, entry.name);
    if (!isSafeLocalPath(target, badMounts)) continue;
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
    if (now - stat.mtimeMs < maxAgeMs) continue;
    fs.rmSync(target, { force: true });
    removed.push(target);
  }
  return removed;
}

function isConfirmedDeletedLocalWorkspace(workspace, badMounts) {
  if (!isSafeLocalPath(workspace, badMounts)) return false;
  try {
    fs.lstatSync(workspace);
    return false;
  } catch (error) {
    if (error.code !== 'ENOENT') return false;
  }
  const fsRoot = path.parse(workspace).root;
  let anc = path.dirname(workspace);
  while (anc && anc !== fsRoot) {
    try {
      const st = fs.lstatSync(anc);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return isSafeLocalPath(anc, badMounts);
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
      const next = path.dirname(anc);
      if (next === anc) break;
      anc = next;
    }
  }
  return false;
}

function writeAttachmentWorkspaces(stateDir, list) {
  const root = path.resolve(stateDir);
  if (Buffer.byteLength(JSON.stringify(list)) > 4 * 1024 * 1024) throw new Error('Attachment workspace registry budget reached');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = path.join(root, `${ATTACHMENT_WORKSPACES_FILE}.tmp-${process.pid}`);
  fs.writeFileSync(temporary, `${JSON.stringify(list)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, workspaceFile(root));
  try { fs.chmodSync(workspaceFile(root), 0o600); } catch { /* best effort on non-POSIX filesystems */ }
}

export function pruneTrackedAttachmentArtifacts(stateDir, { fallbackWorkspaces = [], now = Date.now(), forbiddenMounts = null } = {}) {
  const badMounts = forbiddenMounts !== null ? forbiddenMounts : loadForbiddenMounts();
  if (!isSafeLocalPath(stateDir, badMounts)) return { workspaces: [], workspacesEvicted: [], removed: [], stagingRemoved: [], deferred: 'unsafe_state_path' };
  const registered = loadAttachmentWorkspaces(stateDir);
  const normalizedFallbacks = [...new Set((fallbackWorkspaces || []).filter(Boolean).map((item) => path.resolve(String(item))))];
  const fallbackSet = new Set(normalizedFallbacks);
  const workspacesEvicted = [];
  const keptRegistered = [];
  for (const ws of registered) {
    if (!fallbackSet.has(ws) && isConfirmedDeletedLocalWorkspace(ws, badMounts)) {
      workspacesEvicted.push(ws);
    } else {
      keptRegistered.push(ws);
    }
  }
  if (workspacesEvicted.length > 0) {
    writeAttachmentWorkspaces(stateDir, keptRegistered);
  }
  const workspaces = [...new Set([...keptRegistered, ...normalizedFallbacks.filter((ws) => !isConfirmedDeletedLocalWorkspace(ws, badMounts))])];
  // Bound each sweep without forgetting old registered workspaces. Persist the
  // cursor only after a successful batch so failures are retried after restart.
  const cursorFile = path.join(stateDir, 'attachment-maintenance-cursor.json');
  let offset = 0;
  try {
    if (!isSafeLocalPath(cursorFile, badMounts)) throw new Error('Unsafe attachment maintenance cursor');
    offset = JSON.parse(fs.readFileSync(cursorFile, 'utf8')).offset;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid attachment maintenance cursor');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const selected = workspaces.length ? Array.from({length: Math.min(WORKSPACE_LIMIT, workspaces.length)}, (_, i) => workspaces[(offset + i) % workspaces.length]) : [];
  const attachments = pruneAttachmentWorkspaces(selected, { now, forbiddenMounts: badMounts });
  const staging = pruneAttachmentStaging(stateDir, { now, forbiddenMounts: badMounts });
  if (workspaces.length) {
    fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
    const tmp = `${cursorFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({offset: (offset + selected.length) % workspaces.length}), {mode: 0o600});
    fs.renameSync(tmp, cursorFile);
  } else if (workspacesEvicted.length > 0 && isSafeLocalPath(cursorFile, badMounts)) {
    try { fs.rmSync(cursorFile, { force: true }); } catch { /* ignore */ }
  }
  return { ...attachments, workspacesEvicted, stagingRemoved: staging };
}

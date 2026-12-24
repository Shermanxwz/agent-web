import fs from 'node:fs/promises';
import path from 'node:path';
import { isSafeLocalPath, loadForbiddenMounts } from '../lifecycle-maintenance.mjs';
import { SAFE_MEDIA_NAME, collectHoldQueueMediaNames } from './constants.mjs';

function mediaReferences(state) {
  const names = collectHoldQueueMediaNames(state.holdQueue);
  for (const msg of state.messages || []) {
    for (const attachment of msg.attachments || []) {
      if (attachment?.stored_name) names.add(attachment.stored_name);
    }
  }
  return names;
}

// Read metadata only, for direct children of the two store-owned directories.
// The host receipt must never contain file names, paths or raw I/O errors.
export async function pruneCompanionFiles(store, { now, mediaRetentionMs, staleTmpMs, dryRun }) {
  const result = { mediaRemoved: 0, staleTmpRemoved: 0, bytesSaved: 0, fileErrors: 0 };
  const mounts = loadForbiddenMounts();
  const references = mediaReferences(store.state);
  const candidates = [];
  const onError = error => {
    // Another cleanup or an atomic save can win the race. Nothing was reclaimed here.
    if (error?.code !== 'ENOENT') result.fileErrors++;
  };

  async function scan(dir, media) {
    if (!isSafeLocalPath(dir, mounts)) { result.fileErrors++; return; }
    try {
      const root = await fs.lstat(dir);
      if (!root.isDirectory()) { result.fileErrors++; return; }
      const cutoff = now - (media ? mediaRetentionMs : staleTmpMs);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        if (media ? !SAFE_MEDIA_NAME.test(ent.name) || references.has(ent.name)
          : !ent.name.startsWith('state.json.tmp.')) continue;
        const file = path.join(dir, ent.name);
        if (mounts.mountPoints.includes(file)) continue;
        try {
          const st = await fs.lstat(file);
          if (st.dev === root.dev && st.isFile() && st.nlink === 1 && st.mtimeMs < cutoff) {
            candidates.push({ file, media, st });
          }
        } catch (error) { onError(error); }
      }
    } catch (error) { onError(error); }
  }
  await scan(store.mediaDir, true);
  await scan(store.stateDir, false);
  if (!candidates.length) return result;

  // A queued attachment or replacement may have arrived while scanning.
  const live = mediaReferences(store.state);
  const currentMounts = dryRun ? mounts : loadForbiddenMounts();
  for (const { file, media, st } of candidates) {
    if (media && live.has(path.basename(file))) continue;
    if (!dryRun) {
      if (!isSafeLocalPath(file, currentMounts)) { result.fileErrors++; continue; }
      try {
        const current = await fs.lstat(file);
        if (!current.isFile() || current.nlink !== 1 || current.dev !== st.dev ||
            current.ino !== st.ino || current.ctimeMs !== st.ctimeMs ||
            current.mtimeMs !== st.mtimeMs || current.size !== st.size) continue;
        await fs.unlink(file);
      } catch (error) { onError(error); continue; }
    }
    if (media) result.mediaRemoved++;
    else result.staleTmpRemoved++;
    result.bytesSaved += st.size;
  }
  return result;
}

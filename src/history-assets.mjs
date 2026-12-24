import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const ASSET_NAME = /^[a-f0-9]{64}\.(png|jpeg|webp|gif|bmp)$/;
const LOCAL_REFERENCE = /^local-[a-f0-9]{64}\.json$/;
function rasterMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 2 && bytes.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
  return null;
}

async function atomicWrite(file, bytes) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}

async function registeredReference(root, reference) {
  try {
    const file = path.join(root, reference), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 4096) return null;
    const { name, version } = JSON.parse(await fs.readFile(file, 'utf8'));
    return version === 1 && ASSET_NAME.test(name) ? name : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function assetExists(root, name) {
  try { return (await fs.lstat(path.join(root, name))).isFile(); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; }
}

// Data URLs have a disposable presentation cache; registered local images have
// a separate durable archive because their upload paths may expire. Neither
// changes the native rollout or ledger. Callers authenticate and select the
// scope; local paths resolve only through registered hashes, never by reading
// an arbitrary path in history. Native RPC clients keep the original payload.
export class HistoryAssets {
  constructor(root, { maxBytes = 128 * 1024 * 1024, retentionMs = 7 * 86400_000 } = {}) {
    this.root = root; this.maxBytes = maxBytes; this.retentionMs = retentionMs;
    this.registeredRoot = path.join(root, 'registered');
    this.pending = new Map(); this.lastPruned = 0;
  }
  async store(url, { allowSmall = false } = {}) {
    const match = /^data:image\/(png|jpeg|jpg|webp|gif|bmp);base64,([a-z0-9+/=\r\n]+)$/i.exec(url);
    if (!match || (!allowSmall && url.length < 2048) || url.length > 16 * 1024 * 1024) return null;
    const extension = match[1].toLowerCase().replace('jpg', 'jpeg');
    const name = `${createHash('sha256').update(url).digest('hex')}.${extension}`;
    if (!this.pending.has(name)) {
      const pending = (async () => {
        await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
        try { await fs.writeFile(path.join(this.root, name), Buffer.from(match[2], 'base64'), { flag: 'wx', mode: 0o600 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; const now = new Date(); await fs.utimes(path.join(this.root, name), now, now); }
      })();
      this.pending.set(name, pending);
      pending.finally(() => this.pending.delete(name)).catch(() => {});
    }
    await this.pending.get(name);
    return name;
  }
  localReference(filePath) {
    if (typeof filePath !== 'string' || !filePath || filePath.length > 32768) return null;
    return `local-${createHash('sha256').update(filePath).digest('hex')}.json`;
  }
  async registerLocalImage(filePath, bytes) {
    const reference = this.localReference(filePath);
    if (!reference || !Buffer.isBuffer(bytes) || bytes.length > 12 * 1024 * 1024) return null;
    const mime = rasterMime(bytes);
    if (!mime) return null;
    const url = `data:${mime};base64,${bytes.toString('base64')}`;
    const name = `${createHash('sha256').update(url).digest('hex')}.${mime.slice(6)}`;
    // Fail closed to the caller's data-URL fallback on ENOSPC/write failure.
    // Never evict a previous registration to make room for a new image.
    await this.persistLocalImage(reference, name, bytes);
    return name;
  }
  // Serialize registration and reference collection. A new registration of
  // identical bytes must not land between the last-reference check and unlink.
  #registrationTail = Promise.resolve();
  #updateRegistrations(fn) {
    const operation = this.#registrationTail.then(fn);
    this.#registrationTail = operation.catch(() => {});
    return operation;
  }
  persistLocalImage(reference, name, bytes) {
    return this.#updateRegistrations(async () => {
      await fs.mkdir(this.registeredRoot, { recursive: true, mode: 0o700 });
      await atomicWrite(path.join(this.registeredRoot, name), bytes);
      await atomicWrite(path.join(this.registeredRoot, reference), JSON.stringify({ version: 1, name }));
    });
  }
  async promoteLocalImage(reference, name) {
    const durable = await registeredReference(this.registeredRoot, reference);
    if (durable && await assetExists(this.registeredRoot, durable)) {
      await fs.unlink(path.join(this.root, reference)).catch(() => {});
      return true; // An older cache reference must not replace a newer upload.
    }
    if (!await assetExists(this.root, name)) return false;
    const bytes = await fs.readFile(path.join(this.root, name));
    await this.persistLocalImage(reference, name, bytes);
    await fs.unlink(path.join(this.root, reference)).catch(() => {});
    return true;
  }
  // A usage query must not promote or rewrite an old cached registration.
  async storageFiles(filePath) {
    const ref = this.localReference(filePath), result = [];
    if (ref) for (const root of [this.registeredRoot, this.root]) {
      const name = await registeredReference(root, ref);
      if (name) result.push(path.join(root, ref), path.join(root, name));
    }
    return result;
  }
  async registeredLocalImage(filePath) {
    return this.#registeredName(this.localReference(filePath));
  }
  async #registeredName(reference) {
    if (!reference || !LOCAL_REFERENCE.test(reference)) return null;
    try {
      const durable = await registeredReference(this.registeredRoot, reference);
      if (durable && await assetExists(this.registeredRoot, durable)) return durable;
      // Migrate the previous cache-backed registrations while their bytes still
      // exist. A failed promotion leaves the old registration readable and pinned.
      const legacy = await registeredReference(this.root, reference);
      if (!legacy || !await assetExists(this.root, legacy)) return null;
      try { await this.promoteLocalImage(reference, legacy); } catch { /* Preserve the legacy copy on archive failure. */ }
      return legacy;
    } catch { return null; }
  }
  async present(result, scope = '') {
    // Inspect only history items, not arbitrary strings or tool results.
    const item = async value => {
      if (value?.item?.type === 'userMessage') return { ...value, item: await item(value.item) };
      if (value?.type !== 'userMessage' || !Array.isArray(value.content)) return value;
      const content = await Promise.all(value.content.map(async part => {
        if (part?.type === 'localImage') {
          const name = await this.registeredLocalImage(part.path);
          if (!name) return part;
          const { path: _path, ...rest } = part;
          return { ...rest, type: 'image', url: `/api/history-assets/${name}${scope}` };
        }
        if (!['image', 'input_image'].includes(part?.type)) return part;
        const key = typeof part.url === 'string' ? 'url' : typeof part.image_url === 'string' ? 'image_url' : null;
        if (!key) return part;
        try {
          const name = await this.store(part[key]);
          return name ? { ...part, [key]: `/api/history-assets/${name}${scope}` } : part;
        } catch { return part; } // Cache failure must never hide native history.
      }));
      return { ...value, content };
    };
    const turn = async value => {
      const output = Array.isArray(value?.items) ? { ...value, items: await Promise.all(value.items.map(item)) } : { ...value };
      if (Array.isArray(value?.cwebSubmittedInputs)) output.cwebSubmittedInputs = await Promise.all(value.cwebSubmittedInputs.map(async receipt => ({
        ...receipt, input: (await item({ type: 'userMessage', content: receipt.input })).content,
      })));
      return output;
    };
    let output = result;
    if (Array.isArray(result?.data)) output = { ...result, data: await Promise.all(result.data.map(value => value?.items ? turn(value) : item(value))) };
    if (Array.isArray(result?.thread?.turns)) output = { ...output, thread: { ...result.thread, turns: await Promise.all(result.thread.turns.map(turn)) } };
    await this.prune();
    return output;
  }
  async read(name) {
    // Live localImage events precede history presentation. Only resolve a
    // previously registered digest in this scope, never a client file path.
    if (name?.startsWith('local-')) name = await this.#registeredName(name + '.json');
    if (!ASSET_NAME.test(name)) return null;
    for (const root of [this.registeredRoot, this.root]) {
      try {
        if (await assetExists(root, name)) return { bytes: await fs.readFile(path.join(root, name)), mime: `image/${name.split('.').at(-1)}` };
      } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
    }
    return null;
  }
  async removeLocalImage(filePath) {
    if (!this.localReference(filePath)) return false;
    await this.removeLocalImages([filePath]);
    return true;
  }
  removeLocalImages(paths) {
    const refs = new Set(paths.map(file => this.localReference(file)).filter(Boolean));
    return this.#updateRegistrations(async () => {
      const targets = new Set();
      for (const ref of refs) {
        const name = await registeredReference(this.registeredRoot, ref) || await registeredReference(this.root, ref);
        if (name) targets.add(name);
      }
      if (targets.size) {
        // Scan once per batch. A read failure must not be treated as evidence
        // that a shared image has no other references.
        const names = await fs.readdir(this.registeredRoot).catch(error => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        for (const name of names) {
          if (!targets.size) break;
          if (!LOCAL_REFERENCE.test(name) || refs.has(name)) continue;
          targets.delete(await registeredReference(this.registeredRoot, name));
        }
      }
      const remove = async file => {
        try { await fs.unlink(file); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
      // Keep references until their targets have been released, so that a
      // failed or interrupted sweep can safely retry the entire batch.
      for (const name of targets) await remove(path.join(this.registeredRoot,name));
      for (const ref of refs) {
        await remove(path.join(this.root,ref));
        await remove(path.join(this.registeredRoot,ref));
      }
    });
  }
  async pruneOrphanRegistered({
    referencedPathHashes,
    referencedAssetNames,
    minAgeMs = 14 * 86400_000,
    now = Date.now(),
    dryRun = false,
  } = {}) {
    if (!(referencedPathHashes instanceof Set) || !(referencedAssetNames instanceof Set)) {
      throw new Error('Orphan registered asset pruning requires explicit reference sets');
    }
    const report = { refsRemoved: 0, assetsRemoved: 0, bytesSaved: 0 };
    let entries;
    try { entries = await fs.readdir(this.registeredRoot, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return report; throw error; }

    const retainedTargets = new Set(referencedAssetNames);
    const assetEntries = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const full = path.join(this.registeredRoot, ent.name);
      let st;
      try { st = await fs.lstat(full); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
      const refMatch = /^local-([a-f0-9]{64})\.json$/.exec(ent.name);
      if (refMatch) {
        const hash = refMatch[1];
        const targetName = await registeredReference(this.registeredRoot, ent.name).catch(() => null);
        const ageMs = now - st.mtimeMs;
        const referenced = referencedPathHashes.has(hash) || (targetName && referencedAssetNames.has(targetName));
        if (!referenced && ageMs >= minAgeMs) {
          if (!dryRun) await fs.unlink(full).catch(() => {});
          report.refsRemoved += 1;
          report.bytesSaved += st.size;
        } else if (targetName) {
          retainedTargets.add(targetName);
        }
        continue;
      }
      if (ASSET_NAME.test(ent.name)) {
        assetEntries.push({ name: ent.name, full, size: st.size, mtimeMs: st.mtimeMs });
      }
    }

    for (const asset of assetEntries) {
      if (retainedTargets.has(asset.name)) continue;
      if (now - asset.mtimeMs < minAgeMs) continue;
      if (this.pending.has(asset.name)) continue;
      if (!dryRun) await fs.unlink(asset.full).catch(() => {});
      report.assetsRemoved += 1;
      report.bytesSaved += asset.size;
    }
    return report;
  }

  async prune(now = Date.now()) {
    if (now - this.lastPruned < 60_000) return;
    this.lastPruned = now;
    try {
      const names = await fs.readdir(this.root);
      const protectedAssets = new Set();
      // Promote legacy path references before ordinary TTL/capacity pruning.
      // Durable files live in a subdirectory and are never part of this budget.
      for (const reference of names.filter(name => LOCAL_REFERENCE.test(name))) {
        const name = await registeredReference(this.root, reference);
        if (!name) continue;
        try { await this.promoteLocalImage(reference, name); }
        catch { protectedAssets.add(name); }
      }
      const entries = (await Promise.all(names.filter(name => ASSET_NAME.test(name)).map(async name => {
        const stat = await fs.lstat(path.join(this.root, name));
        return stat.isFile() ? { name, size: stat.size, at: stat.mtimeMs } : null;
      }))).filter(Boolean).sort((a, b) => b.at - a.at);
      let bytes = 0;
      for (const entry of entries) {
        if (protectedAssets.has(entry.name)) continue;
        bytes += entry.size;
        if ((now - entry.at > this.retentionMs || bytes > this.maxBytes) && !this.pending.has(entry.name)) await fs.unlink(path.join(this.root, entry.name));
      }
    } catch { /* Optional cache maintenance must not fail a history read. */ }
  }
}

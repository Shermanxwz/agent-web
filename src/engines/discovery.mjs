// Live per-engine runtime discovery and binary/config fingerprint tracking.
// Ensures official CLI updates (new models, reasoning efforts, plugins) propagate
// automatically on the updated engine without touching any other engine.

import fs from 'node:fs';
import path from 'node:path';

export function readJsonSafeSync(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function computePathFingerprintSync(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  try {
    const resolved = path.resolve(targetPath);
    const real = fs.realpathSync(resolved);
    const stat = fs.statSync(real, { bigint: true });
    return `${resolved}|${real}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeNs}|${stat.ctimeNs}`;
  } catch {
    return '';
  }
}

/**
 * Per-engine fingerprint tracker: detects binary/config changes for a single
 * engine and triggers targeted cache invalidation strictly for that engine.
 */
export class EngineFingerprintTracker {
  constructor() {
    this.fingerprints = new Map();
  }

  computeCombined(paths = []) {
    return paths.map((p) => computePathFingerprintSync(p)).filter(Boolean).join(';;');
  }

  check(engineId, paths = [], onChanged = null) {
    const key = String(engineId || '').trim();
    if (!key) return { changed: false, fingerprint: '' };
    const current = this.computeCombined(paths);
    const previous = this.fingerprints.get(key);
    if (previous === undefined) {
      this.fingerprints.set(key, current);
      return { changed: false, fingerprint: current, initialized: true };
    }
    if (previous !== current) {
      this.fingerprints.set(key, current);
      if (typeof onChanged === 'function') {
        onChanged({ engineId: key, previous, current });
      }
      return { changed: true, previous, fingerprint: current };
    }
    return { changed: false, fingerprint: current };
  }

  get(engineId) {
    return this.fingerprints.get(String(engineId || '').trim()) || '';
  }

  reset(engineId) {
    if (engineId) this.fingerprints.delete(String(engineId).trim());
    else this.fingerprints.clear();
  }
}

/**
 * Inspect installed DeepSeek Harness (@deepseek-ai/dsh) package on disk to
 * discover bundled plugins and MCP client availability.
 */
export function inspectInstalledDshRuntimeSync(dshBin, dshHome) {
  let dshPkgDir = '';
  try {
    let cur = path.dirname(fs.realpathSync(dshBin));
    for (let i = 0; i < 6; i += 1) {
      const pkg = readJsonSafeSync(path.join(cur, 'package.json'));
      if (pkg?.name === '@deepseek-ai/dsh') {
        dshPkgDir = cur;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {}

  const mcpClientPkgPath = dshPkgDir ? path.join(dshPkgDir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client', 'package.json') : '';
  const mcpClientPkg = mcpClientPkgPath ? readJsonSafeSync(mcpClientPkgPath) : null;

  const plugins = [];
  const seenPlugins = new Set();
  const addPlugin = (pkg, pkgPath) => {
    const pkgName = String(pkg?.name || '').trim();
    if (!pkgName || seenPlugins.has(pkgName)) return;
    seenPlugins.add(pkgName);
    const version = String(pkg?.version || '').trim();
    const desc = String(pkg?.description || pkgName).trim();
    plugins.push({
      name: `Plugin: ${pkgName}`,
      description: desc,
      technical: `${version ? `${pkgName}@${version}` : pkgName} · ${pkgPath}`,
    });
  };

  const sdkProfilePkgPath = path.join(dshHome, 'profiles', 'sdk', 'package.json');
  const sdkPkg = readJsonSafeSync(sdkProfilePkgPath);
  const bundleNames = Array.isArray(sdkPkg?.dsh?.profile?.bundles) && sdkPkg.dsh.profile.bundles.length
    ? sdkPkg.dsh.profile.bundles
    : (dshPkgDir ? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] : []);
  const pluginDepPattern = /^@deepseek-ai\/dsh-(?:tool-|plan-mode$|goal$|subagent$|schedule$|mcp-resources$|workflow-ptc$|compaction-basic$)/;

  for (const rawBundleName of bundleNames) {
    const bundleName = String(rawBundleName || '').trim();
    if (!bundleName) continue;
    const candidates = [];
    const depSpec = typeof sdkPkg?.dependencies?.[bundleName] === 'string' ? sdkPkg.dependencies[bundleName].trim() : '';
    if (depSpec.startsWith('link:') || depSpec.startsWith('file:')) {
      candidates.push(path.resolve(path.dirname(sdkProfilePkgPath), depSpec.replace(/^(?:link|file):/, '')));
    }
    candidates.push(path.join(dshHome, 'profiles', 'sdk', 'node_modules', bundleName));
    if (dshPkgDir) candidates.push(path.join(dshPkgDir, 'node_modules', bundleName));

    let bundlePkgPath = '';
    let bundlePkg = null;
    for (const dir of candidates) {
      const candidatePath = path.join(dir, 'package.json');
      const parsed = readJsonSafeSync(candidatePath);
      if (parsed) {
        bundlePkgPath = candidatePath;
        bundlePkg = parsed;
        break;
      }
    }
    if (!bundlePkg) continue;
    if (bundleName !== '@deepseek-ai/dsh-base' && bundleName !== '@deepseek-ai/dsh-sdk-app') {
      addPlugin(bundlePkg, bundlePkgPath);
    }
    if (dshPkgDir) {
      for (const depName of Object.keys(bundlePkg.dependencies || {})) {
        if (!pluginDepPattern.test(depName)) continue;
        const depPkgPath = path.join(dshPkgDir, 'node_modules', depName, 'package.json');
        const depPkg = readJsonSafeSync(depPkgPath);
        if (depPkg) addPlugin(depPkg, depPkgPath);
      }
    }
  }

  return { dshPkgDir, mcpClientPkg, plugins };
}

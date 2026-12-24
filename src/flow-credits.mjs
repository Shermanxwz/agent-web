// Zero-wake bridge for Google Flow MCP credits, live settings, project sync,
// and authenticated temporary preview/download delivery of Flow Studio outputs
// (auto-destroys downloaded local copies after a short grace window).
// GET  /api/flow/credits          -> proxies GET  <flowMcpUrl>/status (strictly zero-wake / zero-CDP)
// POST /api/flow/credits/refresh  -> proxies POST <flowMcpUrl>/credits/refresh (explicit user live refresh)
// POST /api/flow/credits/open     -> proxies POST <flowMcpUrl>/open (wake + focus pinned project tab)
// POST /api/flow/credits/settings -> proxies POST <flowMcpUrl>/settings (apply real options straight into Flow)
// POST /api/flow/credits/projects -> proxies POST <flowMcpUrl>/projects/sync (sync/switch real Flow projects)
// GET  /api/flow/outputs/:name    -> streams Flow output inline or as download (?download=1 auto-deletes after 60s)

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import os from 'node:os';

const DEFAULT_FLOW_OUTPUTS_DIR = path.join(os.homedir(), '.local', 'share', 'google-flow-mcp', 'outputs');
export function resolveFlowOutputsDir(directory) {
  return path.resolve(String(directory || process.env.FLOW_OUTPUTS_DIR || DEFAULT_FLOW_OUTPUTS_DIR).trim());
}

const DEFAULT_BURN_AFTER_DOWNLOAD_MS = 60_000;
const FLOW_OUTPUT_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
});

function sanitizeBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s.replace(/\/+$/, '');
}

function resolveContainedOutputFile(outputsDir, rawName) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(rawName || ''));
  } catch {
    return { ok: false, status: 400, error: 'INVALID_FILENAME' };
  }
  if (
    !decoded
    || decoded.length > 200
    || decoded.startsWith('.')
    || /[/\\\0\r\n]/.test(decoded)
    || path.basename(decoded) !== decoded
  ) {
    return { ok: false, status: 400, error: 'INVALID_FILENAME' };
  }
  const ext = path.extname(decoded).toLowerCase();
  const mime = FLOW_OUTPUT_MIME_BY_EXT[ext];
  if (!mime) {
    return { ok: false, status: 415, error: 'UNSUPPORTED_MEDIA_TYPE' };
  }
  let realRoot = '';
  let realFile = '';
  try {
    realRoot = fs.realpathSync(outputsDir);
    realFile = fs.realpathSync(path.join(realRoot, decoded));
  } catch {
    return { ok: false, status: 404, error: 'FLOW_OUTPUT_NOT_FOUND' };
  }
  const rel = path.relative(realRoot, realFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, status: 404, error: 'FLOW_OUTPUT_NOT_FOUND' };
  }
  let stat;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return { ok: false, status: 404, error: 'FLOW_OUTPUT_NOT_FOUND' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 404, error: 'FLOW_OUTPUT_NOT_FOUND' };
  }
  return { ok: true, fileName: decoded, realRoot, realFile, mime, size: stat.size };
}

function buildContentDisposition(fileName, isDownload) {
  const asciiName = String(fileName || 'download')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_') || 'download';
  const encoded = encodeURIComponent(fileName);
  return `${isDownload ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encoded}`;
}

export function createFlowCreditsHandler({
  config,
  json,
  readJson,
  requireAuth,
  requireOrigin,
  secureHeaders = (extra = {}) => extra,
  fetchImpl = globalThis.fetch,
  outputsDir = '',
  burnAfterDownloadMs = DEFAULT_BURN_AFTER_DOWNLOAD_MS,
}) {
  const baseUrl = sanitizeBaseUrl(config?.flowMcpUrl);
  const resolvedOutputsDir = resolveFlowOutputsDir(outputsDir || config?.flowOutputsDir);
  const burnDelayMs = Math.max(0, Number(burnAfterDownloadMs) || 0);
  const burnTimers = new Map();

  function scheduleBurnAfterDownload(realRoot, realFile) {
    if (!realFile || burnTimers.has(realFile)) return;
    const removeNow = async () => {
      burnTimers.delete(realFile);
      try {
        const currentRoot = fs.realpathSync(realRoot);
        const currentFile = fs.realpathSync(realFile);
        const rel = path.relative(currentRoot, currentFile);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
        await fsp.unlink(currentFile);
      } catch {
        // Already deleted or moved.
      }
    };
    const timer = setTimeout(() => { void removeNow(); }, burnDelayMs);
    timer.unref?.();
    burnTimers.set(realFile, timer);
  }

  function clearBurnTimers() {
    for (const timer of burnTimers.values()) clearTimeout(timer);
    burnTimers.clear();
  }

  function handleFlowOutputRequest(req, res, url, rawName) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }
    const resolved = resolveContainedOutputFile(resolvedOutputsDir, rawName);
    if (!resolved.ok) {
      return json(res, resolved.status, { ok: false, error: resolved.error });
    }
    const { fileName, realRoot, realFile, mime, size } = resolved;
    const dlParam = String(url.searchParams.get('download') || '').trim().toLowerCase();
    const isDownload = dlParam === '1' || dlParam === 'true';
    const shouldBurn = isDownload && String(url.searchParams.get('burn') || '').trim() !== '0';
    const burnSecs = Math.max(1, Math.round(burnDelayMs / 1000));
    const baseHeaders = {
      'Content-Type': mime,
      'Content-Disposition': buildContentDisposition(fileName, isDownload),
      'Accept-Ranges': 'bytes',
      'Cache-Control': isDownload ? 'no-store' : 'private, max-age=120',
      'X-Content-Type-Options': 'nosniff',
      ...(shouldBurn ? { 'X-Flow-Auto-Delete-Seconds': String(burnSecs) } : {}),
    };

    if (req.method === 'HEAD') {
      res.writeHead(200, secureHeaders({ ...baseHeaders, 'Content-Length': String(size) }));
      res.end();
      return;
    }

    const rangeHeader = !isDownload ? String(req.headers?.range || '').trim() : '';
    const rangeMatch = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (rangeMatch && size > 0) {
      let start = rangeMatch[1] ? Number.parseInt(rangeMatch[1], 10) : 0;
      let end = rangeMatch[2] ? Number.parseInt(rangeMatch[2], 10) : size - 1;
      if (!rangeMatch[1] && rangeMatch[2]) {
        const suffix = Number.parseInt(rangeMatch[2], 10);
        start = Math.max(0, size - suffix);
        end = size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
        res.writeHead(416, secureHeaders({ 'Content-Range': `bytes */${size}` }));
        res.end();
        return;
      }
      end = Math.min(size - 1, end);
      const chunkLen = end - start + 1;
      res.writeHead(206, secureHeaders({
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(chunkLen),
      }));
      const stream = fs.createReadStream(realFile, { start, end });
      stream.on('error', () => { if (!res.destroyed) res.destroy(); });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, secureHeaders({ ...baseHeaders, 'Content-Length': String(size) }));
    const stream = fs.createReadStream(realFile);
    let streamEnded = false;
    stream.on('end', () => { streamEnded = true; });
    stream.on('error', () => { if (!res.destroyed) res.destroy(); });
    res.on('close', () => { if (!streamEnded) stream.destroy(); });
    if (shouldBurn) {
      res.on('finish', () => {
        if (streamEnded && !res.destroyed) {
          scheduleBurnAfterDownload(realRoot, realFile);
        }
      });
    }
    stream.pipe(res);
  }

  async function callFlowMcp(method, pathname, { timeoutMs = 4_000, body = null } = {}) {
    if (!baseUrl) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      let payload;
      if (body !== null && method !== 'GET') {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
      const res = await fetchImpl(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function normalizePayload(raw) {
    if (!raw || typeof raw !== 'object') {
      return {
        ok: false,
        available: false,
        error: 'FLOW_MCP_UNAVAILABLE',
      };
    }
    const ac = raw.accountCredits && typeof raw.accountCredits === 'object' ? raw.accountCredits : null;
    const img = raw.imageDefaults && typeof raw.imageDefaults === 'object' ? raw.imageDefaults : null;
    const cb = raw.cloudBrowser && typeof raw.cloudBrowser === 'object' ? raw.cloudBrowser : null;
    const flow = raw.flow && typeof raw.flow === 'object' ? raw.flow : null;
    const projectTitle = String(
      flow?.projectTitle ||
      raw.lastProjectTitle ||
      ''
    ).replace(/^Google Flow\s*-\s*/i, '').trim();
    const knownProjects = Array.isArray(raw.knownProjects)
      ? raw.knownProjects
        .filter((p) => p && typeof p.url === 'string' && /^https:\/\/flow\.google\.com\/project\//i.test(p.url))
        .map((p) => ({
          id: String(p.id || ''),
          name: String(p.name || p.id || '').trim(),
          url: String(p.url).trim(),
        }))
      : [];

    return {
      ok: raw.ok !== false,
      available: true,
      cachedOnly: Boolean(raw.cachedOnly),
      needsHumanTakeover: Boolean(raw.needsHumanTakeover),
      message: raw.message || '',
      credits: typeof ac?.credits === 'number' ? ac.credits : null,
      creditsText: String(ac?.creditsText || ''),
      planTier: String(ac?.planTier || ''),
      accountEmail: String(ac?.accountEmail || ''),
      resetText: String(ac?.resetText || ''),
      updatedAt: ac?.updatedAt || null,
      projectTitle,
      pinnedProjectUrl: String(flow?.url || raw.pinnedProjectUrl || ''),
      knownProjects,
      publicMcpUrl: String(raw.publicUrl || ''),
      cloudBrowser: {
        running: typeof cb?.running === 'boolean' ? cb.running : null,
        url: String(cb?.url || config?.cloudBrowserUrl || ''),
        idleSleepMode: String(cb?.idleSleepMode || (cb?.running === false ? '0MB_sleeping' : '')),
      },
      imageDefaults: img ? {
        model: String(img.model || ''),
        availableModels: Array.isArray(img.availableModels) ? img.availableModels : [],
        aspectRatio: String(img.aspectRatio || ''),
        outputCount: String(img.outputCount || ''),
        resolution: String(img.resolution || ''),
        thinkingLevel: String(img.thinkingLevel || ''),
        creditCostText: String(img.creditCostText || ''),
      } : null,
      applied: raw.settingsResult?.applied || null,
      syncedSurfaces: Array.isArray(raw.settingsResult?.syncedSurfaces) ? raw.settingsResult.syncedSurfaces : null,
    };
  }

  async function flowCreditsApi(req, res, url) {
    if (!requireAuth(req, res)) return;
    const pathname = url.pathname;
    const outputMatch = /^\/api\/flow\/outputs\/([^/]+)$/.exec(pathname);
    if (!baseUrl && !(outputMatch && (outputsDir || config?.flowOutputsDir || process.env.FLOW_OUTPUTS_DIR?.trim()))) {
      return json(res, 404, { ok: false, error: 'FLOW_NOT_CONFIGURED' });
    }
    if (outputMatch) {
      return handleFlowOutputRequest(req, res, url, outputMatch[1]);
    }
    if (pathname === '/api/flow/credits' && req.method === 'GET') {
      const raw = await callFlowMcp('GET', '/status', { timeoutMs: 3_500 });
      return json(res, 200, normalizePayload(raw));
    }
    if (req.method !== 'POST') {
      return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }
    if (!requireOrigin(req, res)) return;

    if (pathname === '/api/flow/credits/refresh') {
      const raw = await callFlowMcp('POST', '/credits/refresh', { timeoutMs: 45_000, body: {} });
      if (!raw) return json(res, 502, { ok: false, available: false, error: 'FLOW_MCP_UNAVAILABLE' });
      return json(res, 200, normalizePayload(raw));
    }
    if (pathname === '/api/flow/credits/open') {
      const raw = await callFlowMcp('POST', '/open', { timeoutMs: 45_000, body: {} });
      if (!raw) return json(res, 502, { ok: false, available: false, error: 'FLOW_MCP_UNAVAILABLE' });
      return json(res, 200, raw);
    }
    if (pathname === '/api/flow/credits/settings') {
      const body = typeof readJson === 'function' ? await readJson(req, config?.bodyLimit || 65_536) : {};
      const payload = {
        project: typeof body?.project === 'string' ? body.project.trim() : '',
        model: typeof body?.model === 'string' ? body.model.trim() : '',
        aspectRatio: typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim() : '',
        outputCount: Number(body?.outputCount) || 0,
        resolution: typeof body?.resolution === 'string' ? body.resolution.trim() : '',
        thinkingLevel: typeof body?.thinkingLevel === 'string' ? body.thinkingLevel.trim() : '',
      };
      const raw = await callFlowMcp('POST', '/settings', { timeoutMs: 55_000, body: payload });
      if (!raw) return json(res, 502, { ok: false, available: false, error: 'FLOW_MCP_UNAVAILABLE' });
      return json(res, 200, normalizePayload(raw));
    }
    if (pathname === '/api/flow/credits/projects') {
      const body = typeof readJson === 'function' ? await readJson(req, config?.bodyLimit || 65_536) : {};
      const payload = { project: typeof body?.project === 'string' ? body.project.trim() : '' };
      const raw = await callFlowMcp('POST', '/projects/sync', { timeoutMs: 45_000, body: payload });
      if (!raw) return json(res, 502, { ok: false, available: false, error: 'FLOW_MCP_UNAVAILABLE' });
      return json(res, 200, normalizePayload(raw));
    }
    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  flowCreditsApi.enabled = Boolean(baseUrl);
  flowCreditsApi._clearBurnTimers = clearBurnTimers;
  return flowCreditsApi;
}

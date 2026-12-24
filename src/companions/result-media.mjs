import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveFlowOutputsDir } from '../flow-credits.mjs';
import { isSafeLocalPath, loadForbiddenMounts } from '../lifecycle-maintenance.mjs';
import { detectRasterImageMime } from './attachments.mjs';
import { MAX_COMPANION_UPLOAD_BYTES, MIME_BY_EXT } from './constants.mjs';
import { companionResultUrl as publicResultUrl, MAX_COMPANION_ATTACHMENTS } from '../../public/companion-content.js';
// Translate a trusted local output to the authenticated route before it
// reaches the browser. The browser never accepts filesystem links.
export function companionResultUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 8192 || /[\x00-\x1f\x7f<>\\]/.test(raw)) return '';
  const outputsDir = resolveFlowOutputsDir();
  if (path.isAbsolute(raw) && !raw.startsWith('/api/flow/outputs/')) {
    const resolved = path.resolve(raw);
    const prefix = outputsDir + path.sep;
    if (!resolved.startsWith(prefix)) return '';
    const rel = resolved.slice(prefix.length);
    if (!rel || rel.includes(path.sep)) return '';
    return publicResultUrl('/api/flow/outputs/' + encodeURIComponent(rel));
  }
  if (!raw.startsWith('file:')) return publicResultUrl(raw);
  const prefix = pathToFileURL(outputsDir + path.sep).href;
  return raw.startsWith(prefix) ? publicResultUrl('/api/flow/outputs/' + raw.slice(prefix.length)) : '';
}

// Prompt text is not a file-read capability. Only accept the current workspace's
// upload batches, explicit raster inputs, and inline files created by this turn.
export function taskUploadPath(file, cwd, mounts) {
  if (!cwd || !path.isAbsolute(file)) return false;
  const rel = path.relative(cwd, file);
  return /^\.cweb-uploads\/upload-[\w-]{8,128}\/file-[\w-]{8,128}-[^/]+$/u.test(rel)
    && isSafeLocalPath(file, mounts);
}

export function taskImagePath(file, cwd, mounts) {
  if (!cwd || !path.resolve(file).startsWith(path.resolve(cwd) + path.sep)) return false;
  return /\.(png|jpe?g|gif|webp)$/i.test(file) && isSafeLocalPath(file, mounts);
}

export async function stageTaskAttachments({ adapter, companion, files, cwd, trustedFiles, stopped }) {
  const inputs = [...new Set(files)];
  if (!inputs.length) return [];
  if (inputs.length > MAX_COMPANION_ATTACHMENTS) throw new Error(`伴侣每轮最多接收 ${MAX_COMPANION_ATTACHMENTS} 个附件，请分批发送。`);
  const mounts = loadForbiddenMounts();
  const attachments = [];
  for (const file of inputs) {
    if (stopped()) break;
    const uploaded = taskUploadPath(file, cwd, mounts);
    if (!uploaded && !(trustedFiles.has(file) && isSafeLocalPath(file, mounts))) {
      throw new Error('伴侣只能接收当前会话上传的附件。');
    }
    const fd = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let buffer;
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_COMPANION_UPLOAD_BYTES) {
        throw new Error(`伴侣附件必须是非空普通文件，单个文件最大 ${MAX_COMPANION_UPLOAD_BYTES / 1024 / 1024} MB。`);
      }
      buffer = await fd.readFile();
    } finally { await fd.close(); }
    const name = path.basename(file).replace(/^file-[0-9a-f-]{36}-/i, '');
    const raster = detectRasterImageMime(buffer);
    if (!uploaded && !raster) throw new Error('伴侣参考图格式无效。');
    const ext = path.extname(name).toLowerCase();
    const mime = raster || MIME_BY_EXT[ext] || 'application/octet-stream';
    if (stopped()) break;
    const response = await adapter.request('/v1/' + companion + '/upload', { method: 'POST', body: { name, mime, buffer } });
    const saved = response?.data?.attachment;
    if (!saved?.stored_name || saved.size !== buffer.length) throw new Error('伴侣附件传递失败，已取消本轮派发。');
    attachments.push({ ...saved, name });
  }
  return attachments;
}

export function taskReply(message) {
  const seen = new Set();
  const lines = [];
  const text = String(message.content || '');
  function collect(entries, media) {
    if (!Array.isArray(entries)) return [];
    const out = [];
    for (const entry of entries) {
      const url = companionResultUrl(entry?.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const kind = media && ['image', 'video'].includes(entry.kind) ? entry.kind : 'file';
      const label = String(entry.alt || entry.caption || entry.title || entry.label
        || (kind === 'image' ? '生成图片' : kind === 'video' ? '生成视频' : '查看文件'))
        .replace(/[\x00-\x1f\[\]\\]/g, ' ').slice(0, 160);
      out.push(media ? { kind, url, alt: label } : { url, title: label, ...(entry.kind === 'takeover' ? { kind: entry.kind } : {}) });
      const href = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
      if (!text.includes('](' + href + ')')) lines.push('[' + label + '](' + href + ')');
    }
    return out;
  }
  const media = collect(message.media, true);
  const links = collect(message.links, false);
  return { contentLength: text.length, text: [text, ...lines].filter(Boolean).join('\n\n'), media, links };
}

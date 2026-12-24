// Only OWeb's upload footer and the dedicated sandbox output directory are
// file references. Ordinary Markdown, shell paths and code stay inert.
export const UPLOAD_LABELS = {
  zh: ['附件已保存到当前工作区（保留 7 天），请读取以下路径：', '附件已保存到当前项目集合，会随集合保留；删除集合时一并清理，请读取以下路径：'],
  en: ['The attachments were saved in the current workspace for 7 days. Read these paths:', 'The attachments are retained with this project collection and removed when the collection is deleted. Read these paths:'],
};

const HEADERS = new Set(Object.values(UPLOAD_LABELS).flat());
const UNSAFE = /[\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;
const UPLOAD = /^(.+)\/\.cweb-uploads\/upload-[\w-]{8,128}\/file-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|\d{13}-[a-z0-9]+|\w{8,128})-([^/]+)$/i;

export function uploadRef(file) {
  if (typeof file !== 'string' || file.length > 4096 || !file.startsWith('/') || UNSAFE.test(file)) return null;
  const match = file.match(UPLOAD);
  if (!match || file.slice(1).split('/').some(part => !part || part === '.' || part === '..')) return null;
  return { path: file, name: match[3], workspace: match[1], source: 'upload' };
}

export function splitUploadFooter(value) {
  const text = String(value || '');
  if (!text.includes('/.cweb-uploads/')) return { text, files: [] };
  const normalized = text.replace(/\r\n?/g, '\n').trimEnd();
  const start = normalized.lastIndexOf('\n\n');
  const offset = start === -1 ? 0 : start + 2;
  const [label, ...lines] = normalized.slice(offset).split('\n');
  if (!HEADERS.has(label) || !lines.length || lines.length > 64) return { text, files: [] };
  const files = lines.map(line => line.startsWith('- ') && uploadRef(line.slice(2)));
  return files.every(Boolean) ? { text: normalized.slice(0, offset).trimEnd(), files } : { text, files: [] };
}

export function deliveryRef(raw) {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  const match = /^(sandbox:|file:\/\/)?\/mnt\/data\/([^?#]+)$/i.exec(raw);
  if (!match || UNSAFE.test(raw) || /%(?:2f|5c)/i.test(raw)) return null;
  let decoded;
  try { decoded = decodeURIComponent(match[2]); } catch { return null; }
  const parts = decoded.split('/');
  if (UNSAFE.test(decoded) || /[?#]|%[a-f\d]{2}/i.test(decoded) || parts.length > 12 ||
      parts.some(p => !p || p.startsWith('.') || p !== p.trim() || p.length > 255)) return null;
  return { source: 'output', path: '/mnt/data/' + decoded, name: parts.at(-1), temporary: match[1]?.toLowerCase() === 'sandbox:' };
}

const INLINE_TYPES = {
  png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', bmp:'image/bmp', avif:'image/avif',
  pdf:'application/pdf', mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime',
  mp3:'audio/mpeg', m4a:'audio/mp4', aac:'audio/aac', ogg:'audio/ogg', wav:'audio/wav', flac:'audio/flac',
};
const TEXT_EXT = /^(?:txt|log|md|markdown|mdx|csv|tsv|json|jsonl|xml|yaml|yml|ini|toml|diff|patch|sql|js|mjs|cjs|ts|tsx|jsx|css|html?|svg|py|go|rs|c|cxx|cpp|h|hpp|java|sh|rb|php|ps1|swift|kt|srt|vtt)$/;

export function fileType(name) {
  const ext = String(name || '').split('.').at(-1).toLowerCase();
  const mime = Object.hasOwn(INLINE_TYPES, ext) ? INLINE_TYPES[ext] : TEXT_EXT.test(ext) ? 'text/plain' : 'application/octet-stream';
  const kind = mime === 'application/pdf' ? 'pdf' : mime === 'application/octet-stream' ? 'file' : mime.split('/')[0];
  return { mime, kind, ext: /^[a-z0-9]{1,7}$/.test(ext) ? ext.toUpperCase() : '' };
}

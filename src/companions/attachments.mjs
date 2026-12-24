import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { SAFE_MEDIA_NAME } from './constants.mjs';

const execFileAsync = promisify(execFile);

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.xml', '.html', '.htm',
  '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.bash',
  '.zsh', '.sql', '.go', '.rs', '.java', '.kt', '.c', '.cc', '.cpp', '.h',
  '.hpp', '.rb', '.php', '.diff', '.patch', '.svg',
]);

const MAX_INLINE_IMAGE_BYTES = 900 * 1024;
const MAX_HARD_IMAGE_BYTES = 3 * 1024 * 1024;

export function detectRasterImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) return 'image/gif';
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return 'image/webp';
  return null;
}

export function looksLikeTextAttachment(name = '', mime = '', buf = Buffer.alloc(0)) {
  const lowerMime = String(mime || '').toLowerCase().split(';')[0].trim();
  const ext = path.extname(String(name || '')).toLowerCase();
  const declaredText = lowerMime.startsWith('text/')
    || lowerMime === 'application/json'
    || lowerMime === 'application/xml'
    || lowerMime === 'application/javascript'
    || lowerMime === 'application/x-yaml'
    || lowerMime === 'application/yaml'
    || TEXT_EXTENSIONS.has(ext);
  if (!declaredText) return false;
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

async function compressImageWithPillow(filePath, { maxBytes = MAX_INLINE_IMAGE_BYTES, maxDim = 1920 } = {}) {
  const script = [
    'import base64, io, sys',
    'from PIL import Image, ImageOps',
    'src, max_bytes, max_dim = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])',
    'img = Image.open(src)',
    'img = ImageOps.exif_transpose(img)',
    'if img.mode not in ("RGB", "L"):',
    '    img = img.convert("RGB")',
    'elif img.mode == "L":',
    '    img = img.convert("RGB")',
    'w, h = img.size',
    'if max(w, h) > max_dim:',
    '    img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)',
    'out = b""',
    'for q in (85, 72, 60, 48):',
    '    buf = io.BytesIO()',
    '    img.save(buf, format="JPEG", quality=q, optimize=True)',
    '    out = buf.getvalue()',
    '    if len(out) <= max_bytes:',
    '        break',
    'if len(out) > max_bytes:',
    '    img.thumbnail((1280, 1280), Image.Resampling.LANCZOS)',
    '    buf = io.BytesIO()',
    '    img.save(buf, format="JPEG", quality=65, optimize=True)',
    '    out = buf.getvalue()',
    'sys.stdout.write(base64.b64encode(out).decode("ascii"))',
  ].join('\n');
  const { stdout } = await execFileAsync('python3', ['-c', script, filePath, String(maxBytes), String(maxDim)], {
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const b64 = String(stdout || '').trim();
  if (!b64) return null;
  const decodedLen = Math.floor((b64.length * 3) / 4);
  return { data: b64, mimeType: 'image/jpeg', bytes: decodedLen, resized: true };
}

async function tryExtractPdfText(filePath, maxChars = 120_000) {
  try {
    const { stdout } = await execFileAsync('pdftotext', [filePath, '-'], {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const text = String(stdout || '').trim();
    if (text) return { text: text.slice(0, maxChars), truncated: text.length > maxChars };
  } catch {}
  try {
    const script = [
      'import sys',
      'p = sys.argv[1]',
      'text = ""',
      'try:',
      '    from pypdf import PdfReader',
      '    text = "\\n\\n".join((pg.extract_text() or "") for pg in PdfReader(p).pages)',
      'except Exception:',
      '    try:',
      '        import fitz',
      '        doc = fitz.open(p)',
      '        text = "\\n\\n".join(pg.get_text() for pg in doc)',
      '    except Exception:',
      '        pass',
      'sys.stdout.write(text)',
    ].join('\n');
    const { stdout } = await execFileAsync('python3', ['-c', script, filePath], {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const text = String(stdout || '').trim();
    if (text) return { text: text.slice(0, maxChars), truncated: text.length > maxChars };
  } catch {}
  return null;
}

async function tryExtractImageOcr(filePath, { lang = 'chi_sim+eng', maxChars = 16_000, timeoutMs = 10_000 } = {}) {
  const cachePath = `${filePath}.ocr.txt`;
  try {
    const [imgStat, cacheStat] = await Promise.all([fsp.stat(filePath), fsp.stat(cachePath)]);
    if (cacheStat.mtimeMs >= imgStat.mtimeMs) {
      const cached = (await fsp.readFile(cachePath, 'utf8')).trim();
      if (!cached) return null;
      return { text: cached.slice(0, maxChars), truncated: cached.length > maxChars, cached: true };
    }
  } catch {}

  const runTesseract = async (targetLang) => {
    const { stdout } = await execFileAsync('tesseract', [filePath, 'stdout', '-l', targetLang], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return String(stdout || '')
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  let text = '';
  try {
    text = await runTesseract(lang);
  } catch {
    if (lang !== 'eng') {
      try {
        text = await runTesseract('eng');
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  try {
    await fsp.writeFile(cachePath, text, { encoding: 'utf8', mode: 0o600 });
  } catch {}

  if (!text) return null;
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars, cached: false };
}

export function resolveSafeMediaPath(mediaDir, storedName) {
  const clean = String(storedName || '').trim();
  if (!SAFE_MEDIA_NAME.test(clean)) return null;
  const root = path.resolve(mediaDir);
  const full = path.resolve(root, clean);
  if (!full.startsWith(`${root}${path.sep}`)) return null;
  return full;
}

export async function readStoredAttachment({
  mediaDir,
  attachment,
  maxImageBytes = MAX_INLINE_IMAGE_BYTES,
  maxTextChars = 120_000,
  allowPdfExtract = true,
  includeImageOcr = false,
  maxOcrChars = 16_000,
}) {
  const storedName = String(attachment?.stored_name || '').trim();
  const fullPath = resolveSafeMediaPath(mediaDir, storedName);
  if (!fullPath) {
    return { ok: false, error: 'INVALID_STORED_NAME', stored_name: storedName };
  }
  let buf;
  try {
    buf = await fsp.readFile(fullPath);
  } catch (err) {
    return { ok: false, error: err?.code === 'ENOENT' ? 'ATTACHMENT_NOT_FOUND' : 'READ_FAILED', stored_name: storedName };
  }

  const name = String(attachment?.name || storedName);
  const declaredMime = String(attachment?.mime || 'application/octet-stream');
  const size = buf.length;

  const detectedImageMime = detectRasterImageMime(buf);
  if (detectedImageMime) {
    const ocr = includeImageOcr ? await tryExtractImageOcr(fullPath, { maxChars: maxOcrChars }) : null;
    const ocrFields = ocr ? { ocr_text: ocr.text, ...(ocr.truncated ? { ocr_truncated: true } : {}) } : {};
    if (buf.length <= maxImageBytes) {
      return {
        ok: true,
        kind: 'image',
        name,
        stored_name: storedName,
        mime: detectedImageMime,
        size,
        bytes_sent: buf.length,
        resized: false,
        data: buf.toString('base64'),
        ...ocrFields,
      };
    }
    try {
      const compressed = await compressImageWithPillow(fullPath, { maxBytes: maxImageBytes });
      if (compressed && compressed.bytes <= MAX_HARD_IMAGE_BYTES) {
        return {
          ok: true,
          kind: 'image',
          name,
          stored_name: storedName,
          mime: compressed.mimeType,
          size,
          bytes_sent: compressed.bytes,
          resized: true,
          data: compressed.data,
          ...ocrFields,
        };
      }
    } catch {}
    if (buf.length <= MAX_HARD_IMAGE_BYTES) {
      return {
        ok: true,
        kind: 'image',
        name,
        stored_name: storedName,
        mime: detectedImageMime,
        size,
        bytes_sent: buf.length,
        resized: false,
        data: buf.toString('base64'),
        ...ocrFields,
      };
    }
    return { ok: false, kind: 'image', error: 'IMAGE_TOO_LARGE', name, stored_name: storedName, mime: detectedImageMime, size, ...ocrFields };
  }

  if (looksLikeTextAttachment(name, declaredMime, buf)) {
    const fullText = buf.toString('utf8');
    const truncated = fullText.length > maxTextChars;
    return {
      ok: true,
      kind: 'text',
      name,
      stored_name: storedName,
      mime: declaredMime,
      size,
      text: truncated ? fullText.slice(0, maxTextChars) : fullText,
      truncated,
    };
  }

  const isPdf = declaredMime.toLowerCase().startsWith('application/pdf') || path.extname(name).toLowerCase() === '.pdf';
  if (isPdf && allowPdfExtract) {
    const extracted = await tryExtractPdfText(fullPath, maxTextChars);
    if (extracted) {
      return {
        ok: true,
        kind: 'text',
        name,
        stored_name: storedName,
        mime: 'application/pdf',
        size,
        text: extracted.text,
        truncated: extracted.truncated,
        extracted_from: 'pdf',
      };
    }
  }

  return {
    ok: true,
    kind: 'binary',
    name,
    stored_name: storedName,
    mime: declaredMime,
    size,
    readable: false,
    note: 'Binary attachment is stored on disk; inline preview is only available for raster images, UTF-8 text/code files, and extractable PDFs.',
  };
}

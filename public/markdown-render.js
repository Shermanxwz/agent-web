import { deliveryRef } from './conversation-file-refs.js';
import { ConversationGallery } from './conversation-files.js';

const DEFAULT_LABELS = {
  codeBlock: '查看代码',
  copy: '复制',
  copyCode: '复制代码',
};

const ALERT_META = {
  note: { zh: '说明', en: 'Note' },
  tip: { zh: '提示', en: 'Tip' },
  important: { zh: '重要', en: 'Important' },
  warning: { zh: '警告', en: 'Warning' },
  caution: { zh: '注意', en: 'Caution' },
};

const ASCII_ESCAPABLE = /^[\!\"#\$%&'\(\)\*\+,\-\.\/:;<=>\?@\[\\\]\^_`\{\|\}~]/;
const INWORD_ALNUM_RE = /[\p{L}\p{N}_]/u;
const MAX_INLINE_DEPTH = 16;
const FLOW_OUTPUT_FILE_RE = /^file:\/\/\/(?:[^/?#\s<>]+\/)*?\.local\/share\/google-flow-mcp\/outputs\/([^/?#\s<>]+)$/i;
const FLOW_OUTPUT_API_RE = /^\/api\/flow\/outputs\/([^/?#\s<>]+)(?:\?[^\s<>]*)?$/i;
const FLOW_MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|mp4|webm|mov|pdf)$/i;
const FLOW_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const FLOW_VIDEO_EXT_RE = /\.(mp4|webm|mov)$/i;

let activeFlowDeliverables = null;
let activeGallery = null;

function parseFlowOutputRef(rawHref) {
  const trimmed = String(rawHref || '').trim();
  if (!trimmed) return null;
  const match = FLOW_OUTPUT_FILE_RE.exec(trimmed) || FLOW_OUTPUT_API_RE.exec(trimmed);
  if (!match) return null;
  let filename = '';
  try {
    filename = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (
    !filename
    || filename.length > 200
    || filename.startsWith('.')
    || /[/\\\0\r\n]/.test(filename)
    || !FLOW_MEDIA_EXT_RE.test(filename)
  ) {
    return null;
  }
  const encoded = encodeURIComponent(filename);
  return {
    kind: 'flow-output',
    filename,
    previewUrl: `/api/flow/outputs/${encoded}`,
    downloadUrl: `/api/flow/outputs/${encoded}?download=1`,
    isImage: FLOW_IMAGE_EXT_RE.test(filename),
    isVideo: FLOW_VIDEO_EXT_RE.test(filename),
  };
}

function defaultTr(key) {
  return DEFAULT_LABELS[key] || key;
}

function createEl(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function expandTabsAndMeasure(line) {
  let indent = 0;
  let i = 0;
  for (; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') indent += 1;
    else if (ch === '\t') indent += 4 - (indent % 4);
    else break;
  }
  return { indent, restOffset: i, rest: line.slice(i) };
}

function stripLeadingIndent(line, maxSpaces) {
  if (maxSpaces <= 0) return line;
  let removed = 0;
  let i = 0;
  while (i < line.length && removed < maxSpaces) {
    const ch = line[i];
    if (ch === ' ') {
      removed += 1;
      i += 1;
    } else if (ch === '\t') {
      const tabWidth = 4 - (removed % 4);
      if (removed + tabWidth <= maxSpaces) {
        removed += tabWidth;
        i += 1;
      } else {
        const remaining = tabWidth - (maxSpaces - removed);
        return ' '.repeat(remaining) + line.slice(i + 1);
      }
    } else {
      break;
    }
  }
  return line.slice(i);
}

function isBlankLine(line) {
  return /^[ \t]*$/.test(line);
}

function matchThematicBreak(line) {
  const { indent, rest } = expandTabsAndMeasure(line);
  if (indent > 3) return false;
  const compact = rest.replace(/[ \t]/g, '');
  if (compact.length < 3) return false;
  const ch = compact[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  for (let i = 1; i < compact.length; i += 1) {
    if (compact[i] !== ch) return false;
  }
  return true;
}

function matchFenceStart(line) {
  const { indent, rest } = expandTabsAndMeasure(line);
  if (indent > 3) return null;
  const m = /^(`{3,}|~{3,})(.*)$/.exec(rest);
  if (!m) return null;
  const fenceChar = m[1][0];
  const fenceLen = m[1].length;
  const rawInfo = m[2].trim();
  if (fenceChar === '`' && rawInfo.includes('`')) return null;
  const lang = rawInfo ? rawInfo.split(/\s+/)[0] : '';
  return { indent, fenceChar, fenceLen, lang };
}

function matchFenceEnd(line, fenceChar, minLen) {
  const { indent, rest } = expandTabsAndMeasure(line);
  if (indent > 3) return false;
  const trimmed = rest.replace(/[ \t]+$/, '');
  if (trimmed.length < minLen) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

function matchAtxHeading(line) {
  const { indent, rest } = expandTabsAndMeasure(line);
  if (indent > 3) return null;
  const m = /^(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(rest);
  if (!m) return null;
  const level = m[1].length;
  let content = String(m[2] || '').trim();
  content = content.replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
  return { level, text: content };
}

function matchSetextUnderline(line) {
  const { indent, rest } = expandTabsAndMeasure(line);
  if (indent > 3) return null;
  const trimmed = rest.replace(/[ \t]+$/, '');
  if (!trimmed) return null;
  if (/^=+$/.test(trimmed)) return 1;
  if (/^-+$/.test(trimmed)) return 2;
  return null;
}

function matchBlockquoteLine(line) {
  const { indent, rest } = expandTabsAndMeasure(line);
  if (indent > 3 || !rest.startsWith('>')) return null;
  return rest[1] === ' ' || rest[1] === '\t' ? rest.slice(2) : rest.slice(1);
}

function matchListMarker(line) {
  if (matchThematicBreak(line)) return null;
  const { indent, rest } = expandTabsAndMeasure(line);
  const bullet = /^([-*+])(?:([ \t]+)(.*)|())$/.exec(rest);
  if (bullet) {
    const gap = bullet[2] ? expandTabsAndMeasure(bullet[2]).indent : 0;
    const effectiveGap = gap === 0 || gap >= 5 ? 1 : gap;
    const remainder = gap >= 5 ? ' '.repeat(gap - 1) + (bullet[3] || '') : (bullet[3] || '');
    return {
      ordered: false,
      marker: bullet[1],
      start: 1,
      indent,
      contentIndent: indent + 1 + effectiveGap,
      text: remainder,
    };
  }
  const ordered = /^(\d{1,9})([.)])(?:([ \t]+)(.*)|())$/.exec(rest);
  if (ordered) {
    const gap = ordered[3] ? expandTabsAndMeasure(ordered[3]).indent : 0;
    const effectiveGap = gap === 0 || gap >= 5 ? 1 : gap;
    const remainder = gap >= 5 ? ' '.repeat(gap - 1) + (ordered[4] || '') : (ordered[4] || '');
    return {
      ordered: true,
      marker: ordered[2],
      start: Number(ordered[1]),
      indent,
      contentIndent: indent + ordered[1].length + 1 + effectiveGap,
      text: remainder,
    };
  }
  return null;
}

function sameListKind(a, b) {
  if (!a || !b) return false;
  return a.ordered === b.ordered && a.marker === b.marker;
}

function splitTableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;
  let start = 0;
  let end = trimmed.length;
  if (trimmed[0] === '|') start = 1;
  if (end > start && trimmed[end - 1] === '|') {
    let slashes = 0;
    for (let k = end - 2; k >= start && trimmed[k] === '\\'; k -= 1) slashes += 1;
    if (slashes % 2 === 0) end -= 1;
  }
  const slice = trimmed.slice(start, end);
  const cells = [];
  let cur = '';
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i];
    if (ch === '\\' && i + 1 < slice.length) {
      if (slice[i + 1] === '|') {
        cur += '|';
        i += 2;
        continue;
      }
      cur += ch + slice[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let tickLen = 0;
      while (i + tickLen < slice.length && slice[i + tickLen] === '`') tickLen += 1;
      const close = findClosingBackticks(slice, i + tickLen, tickLen);
      if (close >= 0) {
        cur += slice.slice(i, close + tickLen);
        i = close + tickLen;
        continue;
      }
      cur += slice.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(headerLine, delimiterLine) {
  if (!delimiterLine || !delimiterLine.includes('|')) return null;
  const delimCells = splitTableCells(delimiterLine);
  const headerCells = splitTableCells(headerLine);
  if (!delimCells || !headerCells || delimCells.length !== headerCells.length || delimCells.length === 0) {
    return null;
  }
  const aligns = [];
  for (const cell of delimCells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) aligns.push('center');
    else if (right) aligns.push('right');
    else if (left) aligns.push('left');
    else aligns.push('');
  }
  return { headerCells, aligns };
}

function canStartBlock(lines, idx) {
  const line = lines[idx];
  if (isBlankLine(line)) return true;
  if (matchFenceStart(line)) return true;
  if (matchAtxHeading(line)) return true;
  if (matchThematicBreak(line)) return true;
  if (matchBlockquoteLine(line) !== null) return true;
  if (matchListMarker(line)) return true;
  if (idx + 1 < lines.length && parseTableAlignments(line, lines[idx + 1])) return true;
  return false;
}

function normalizeUrlHref(rawHref) {
  const trimmed = String(rawHref || '').trim();
  if (!trimmed) return { kind: 'invalid', href: '' };
  const flowRef = parseFlowOutputRef(trimmed);
  if (flowRef) return flowRef;
  if (/^file:\/\/[^\s<>]+$/i.test(trimmed)) {
    return { kind: 'file', href: trimmed };
  }
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { kind: 'external', href: parsed.href };
      }
      if (parsed.protocol === 'mailto:') {
        return { kind: 'mailto', href: parsed.href };
      }
    } catch {
      return { kind: 'invalid', href: '' };
    }
  }
  return { kind: 'invalid', href: '' };
}

function findClosingBackticks(str, fromIdx, tickLen) {
  let i = fromIdx;
  while (i < str.length) {
    if (str[i] === '`') {
      let run = 0;
      while (i + run < str.length && str[i + run] === '`') run += 1;
      if (run === tickLen) return i;
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

function formatCodeSpanText(raw) {
  let out = raw.replace(/\n/g, ' ');
  if (out.length >= 2 && out.startsWith(' ') && out.endsWith(' ') && /[^ ]/.test(out)) {
    out = out.slice(1, -1);
  }
  return out;
}

function parseLinkAt(str, startIdx) {
  if (str[startIdx] !== '[') return null;
  let i = startIdx + 1;
  let bracketDepth = 1;
  while (i < str.length && bracketDepth > 0) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < str.length && str[i + ticks] === '`') ticks += 1;
      const close = findClosingBackticks(str, i + ticks, ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    if (bracketDepth > 0) i += 1;
  }
  if (bracketDepth !== 0 || str[i] !== ']' || str[i + 1] !== '(') return null;
  const rawLabel = str.slice(startIdx + 1, i);
  let destPos = i + 2;
  while (destPos < str.length && (str[destPos] === ' ' || str[destPos] === '\t')) destPos += 1;
  if (destPos >= str.length || str[destPos] === '\n') return null;

  let rawUrl = '';
  let afterUrlPos = destPos;
  if (str[destPos] === '<') {
    const closeAngle = str.indexOf('>', destPos + 1);
    if (closeAngle < 0 || str.slice(destPos + 1, closeAngle).includes('\n')) return null;
    rawUrl = str.slice(destPos + 1, closeAngle).trim();
    afterUrlPos = closeAngle + 1;
  } else {
    let parenDepth = 0;
    let p = destPos;
    while (p < str.length) {
      const ch = str[p];
      if (ch === '\\' && p + 1 < str.length) {
        p += 2;
        continue;
      }
      if (ch === '\n' || ch === ' ' || ch === '\t') break;
      if (ch === '(') parenDepth += 1;
      else if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
      }
      p += 1;
    }
    if (parenDepth !== 0) return null;
    rawUrl = str.slice(destPos, p);
    afterUrlPos = p;
  }

  let cursor = afterUrlPos;
  while (cursor < str.length && (str[cursor] === ' ' || str[cursor] === '\t')) cursor += 1;
  let title = '';
  if (str[cursor] === '"' || str[cursor] === '\'') {
    const quote = str[cursor];
    let q = cursor + 1;
    while (q < str.length && str[q] !== quote) {
      if (str[q] === '\\' && q + 1 < str.length) q += 2;
      else if (str[q] === '\n') return null;
      else q += 1;
    }
    if (str[q] !== quote) return null;
    title = str.slice(cursor + 1, q);
    cursor = q + 1;
    while (cursor < str.length && (str[cursor] === ' ' || str[cursor] === '\t')) cursor += 1;
  }
  if (str[cursor] !== ')') return null;

  return {
    rawLabel,
    rawUrl: rawUrl.replace(/\\([()])/g, '$1'),
    title,
    endIdx: cursor + 1,
  };
}

// The gateway uses the same link parser as the renderer. A path in a
// command, code example or plain text is never a published attachment.
export function linkedDeliveries(text) {
  if (typeof text !== 'string' || !text.includes('/mnt/data/') || text.length > 2_000_000) return [];
  const files = new Map();
  let fence = null, attempts = 0;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (matchFenceEnd(line, fence.fenceChar, fence.fenceLen)) fence = null;
      continue;
    }
    fence = matchFenceStart(line);
    if (fence || !line.includes('/mnt/data/') || line.length > 65536) continue;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] === '`') {
        let end = i + 1;
        while (line[end] === '`') end++;
        const close = findClosingBackticks(line, end, end - i);
        if (close < 0) break;
        i = close + (end - i) - 1;
        continue;
      }
      if (line[i] !== '[') continue;
      if (++attempts > 256 || files.size >= 64) return [...files.values()];
      const link = parseLinkAt(line, i);
      if (!link) continue;
      const ref = deliveryRef(link.rawUrl);
      if (ref) files.set(ref.path, ref);
      i = link.endIdx - 1;
    }
  }
  return [...files.values()];
}

function stripSingleBacktickWrap(label) {
  const s = label.trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`') && !s.slice(1, -1).includes('`')) {
    return s.slice(1, -1);
  }
  return label;
}

function isLeftFlanking(str, idx, markerLen, isUnderscore) {
  const after = idx + markerLen < str.length ? str[idx + markerLen] : '';
  if (!after || /\s/.test(after)) return false;
  if (isUnderscore) {
    const before = idx > 0 ? str[idx - 1] : '';
    if (before && INWORD_ALNUM_RE.test(before)) return false;
  }
  return true;
}

function isRightFlanking(str, idx, markerLen, isUnderscore) {
  const before = idx > 0 ? str[idx - 1] : '';
  if (!before || /\s/.test(before)) return false;
  if (isUnderscore) {
    const after = idx + markerLen < str.length ? str[idx + markerLen] : '';
    if (after && INWORD_ALNUM_RE.test(after)) return false;
  }
  return true;
}

function findClosingDelimiter(str, fromIdx, markerChar, neededLen, isUnderscore) {
  let i = fromIdx;
  const innerStack = [];
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < str.length && str[i + ticks] === '`') ticks += 1;
      const close = findClosingBackticks(str, i + ticks, ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === '[') {
      const link = parseLinkAt(str, i);
      if (link) {
        i = link.endIdx;
        continue;
      }
    }
    if (ch === markerChar) {
      let run = 0;
      while (i + run < str.length && str[i + run] === markerChar) run += 1;
      const isL = isLeftFlanking(str, i, run, isUnderscore);
      const isR = isRightFlanking(str, i, run, isUnderscore);
      let consumed = 0;
      let rem = run;
      if (isR) {
        while (rem > 0 && innerStack.length > 0) {
          const top = innerStack[innerStack.length - 1];
          if (rem >= top) {
            rem -= top;
            consumed += top;
            innerStack.pop();
          } else {
            innerStack[innerStack.length - 1] -= rem;
            consumed += rem;
            rem = 0;
          }
        }
        if (innerStack.length === 0 && rem >= neededLen && !(isL && rem > neededLen)) {
          return { index: i + consumed, run };
        }
      }
      if (isL && rem > 0) {
        innerStack.push(rem);
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return null;
}

function pickDelimiterPlan(str, startIdx, markerChar, runLen) {
  const isUnderscore = markerChar === '_';
  if (markerChar === '~') {
    if (runLen < 2 || !isLeftFlanking(str, startIdx, 2, false)) return null;
    const hit = findClosingDelimiter(str, startIdx + 2, '~', 2, false);
    if (!hit) return null;
    return { openLen: 2, tag: 'del', innerStart: startIdx + 2, innerEnd: hit.index, nextPos: hit.index + 2 };
  }
  if (!isLeftFlanking(str, startIdx, runLen, isUnderscore)) return null;

  if (runLen >= 3) {
    const triple = findClosingDelimiter(str, startIdx + 3, markerChar, 3, isUnderscore);
    if (triple) {
      return {
        openLen: 3,
        tag: 'strong-em',
        innerStart: startIdx + 3,
        innerEnd: triple.index,
        nextPos: triple.index + 3,
      };
    }
    const two = findClosingDelimiter(str, startIdx + 3, markerChar, 2, isUnderscore);
    const one = findClosingDelimiter(str, startIdx + 3, markerChar, 1, isUnderscore);
    if (two && (!one || two.index < one.index)) {
      return {
        openLen: 1,
        tag: 'em',
        innerStart: startIdx + 1,
        innerEnd: two.index + 2,
        nextPos: two.index + 2,
      };
    }
    if (one) {
      return {
        openLen: 2,
        tag: 'strong',
        innerStart: startIdx + 2,
        innerEnd: one.index + 1,
        nextPos: one.index + 1,
      };
    }
  }

  if (runLen >= 2) {
    const two = findClosingDelimiter(str, startIdx + 2, markerChar, 2, isUnderscore);
    if (two) {
      return {
        openLen: 2,
        tag: 'strong',
        innerStart: startIdx + 2,
        innerEnd: two.index,
        nextPos: two.index + 2,
      };
    }
    const one = findClosingDelimiter(str, startIdx + 2, markerChar, 1, isUnderscore);
    if (one) {
      return {
        openLen: 1,
        tag: 'em',
        innerStart: startIdx + 1,
        innerEnd: one.index,
        nextPos: one.index + 1,
      };
    }
    return null;
  }

  const one = findClosingDelimiter(str, startIdx + 1, markerChar, 1, isUnderscore);
  if (!one) return null;
  return {
    openLen: 1,
    tag: 'em',
    innerStart: startIdx + 1,
    innerEnd: one.index,
    nextPos: one.index + 1,
  };
}

function appendInline(doc, parent, text, { allowLinks = true, depth = 0 } = {}) {
  const str = String(text || '');
  if (!str) return;
  if (depth > MAX_INLINE_DEPTH) {
    parent.append(doc.createTextNode(str));
    return;
  }

  let textBuf = '';
  const flushText = () => {
    if (textBuf) {
      parent.append(doc.createTextNode(textBuf));
      textBuf = '';
    }
  };

  let i = 0;
  while (i < str.length) {
    const ch = str[i];

    if (ch === '\n') {
      textBuf = textBuf.replace(/[ \t]+$/, '');
      flushText();
      parent.append(doc.createElement('br'));
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < str.length) {
      if (str[i + 1] === '\n') {
        flushText();
        parent.append(doc.createElement('br'));
        i += 2;
        continue;
      }
      if (ASCII_ESCAPABLE.test(str[i + 1])) {
        textBuf += str[i + 1];
        i += 2;
        continue;
      }
    }

    if (ch === '`') {
      let tickLen = 0;
      while (i + tickLen < str.length && str[i + tickLen] === '`') tickLen += 1;
      const closeIdx = findClosingBackticks(str, i + tickLen, tickLen);
      if (closeIdx >= 0) {
        flushText();
        const codeText = formatCodeSpanText(str.slice(i + tickLen, closeIdx));
        parent.append(createEl(doc, 'code', '', codeText));
        i = closeIdx + tickLen;
        continue;
      }
      textBuf += '`'.repeat(tickLen);
      i += tickLen;
      continue;
    }

    if (allowLinks && ch === '<') {
      const autoMatch = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(str.slice(i));
      if (autoMatch) {
        const safe = normalizeUrlHref(autoMatch[1]);
        if (safe.kind === 'external' || safe.kind === 'mailto') {
          flushText();
          const link = createEl(doc, 'a', 'inline-link', autoMatch[1]);
          link.href = safe.href;
          if (safe.kind === 'external') {
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
          }
          parent.append(link);
          i += autoMatch[0].length;
          continue;
        }
      }
    }

    if (allowLinks && (ch === '[' || (ch === '!' && str[i + 1] === '['))) {
      const link = parseLinkAt(str, ch === '!' ? i + 1 : i);
      const delivery = link && activeGallery && deliveryRef(link.rawUrl);
      if (delivery) {
        flushText();
        parent.append(activeGallery.inline(delivery, stripSingleBacktickWrap(link.rawLabel)));
        i = link.endIdx;
        continue;
      }
      if (ch === '!') { textBuf += ch; i++; continue; }
      if (link) {
        const safe = normalizeUrlHref(link.rawUrl);
        if (safe.kind === 'flow-output') {
          flushText();
          const label = stripSingleBacktickWrap(link.rawLabel) || safe.filename;
          const anchor = createEl(doc, 'a', 'inline-flow-download', `⬇ ${label}`);
          anchor.href = safe.downloadUrl;
          anchor.download = safe.filename;
          anchor.title = '点击下载临时交付文件（下载完成后 60 秒自动清理服务器副本）';
          anchor.dataset.flowDownload = safe.filename;
          anchor.dataset.flowPreview = safe.previewUrl;
          parent.append(anchor);
          if (activeFlowDeliverables && !activeFlowDeliverables.some((d) => d.filename === safe.filename)) {
            activeFlowDeliverables.push({ ...safe, label });
          }
          i = link.endIdx;
          continue;
        }
        if (safe.kind === 'file') {
          flushText();
          const ref = createEl(doc, 'code', 'inline-file-ref', stripSingleBacktickWrap(link.rawLabel));
          ref.title = safe.href;
          parent.append(ref);
          i = link.endIdx;
          continue;
        }
        if (safe.kind === 'external' || safe.kind === 'mailto') {
          flushText();
          const anchor = createEl(doc, 'a', 'inline-link');
          anchor.href = safe.href;
          if (safe.kind === 'external') {
            anchor.target = '_blank';
            anchor.rel = 'noopener noreferrer';
          }
          if (link.title) anchor.title = link.title;
          appendInline(doc, anchor, link.rawLabel, { allowLinks: false, depth: depth + 1 });
          parent.append(anchor);
          i = link.endIdx;
          continue;
        }
      }
    }

    if (ch === '*' || ch === '_' || (ch === '~' && str[i + 1] === '~')) {
      let run = 0;
      while (i + run < str.length && str[i + run] === ch) run += 1;
      const plan = pickDelimiterPlan(str, i, ch, run);
      if (plan) {
        flushText();
        const inner = str.slice(plan.innerStart, plan.innerEnd);
        if (plan.tag === 'strong-em') {
          const strong = doc.createElement('strong');
          const em = doc.createElement('em');
          appendInline(doc, em, inner, { allowLinks, depth: depth + 1 });
          strong.append(em);
          parent.append(strong);
        } else {
          const el = doc.createElement(plan.tag);
          appendInline(doc, el, inner, { allowLinks, depth: depth + 1 });
          parent.append(el);
        }
        i = plan.nextPos;
        continue;
      }
      textBuf += ch.repeat(run);
      i += run;
      continue;
    }

    textBuf += ch;
    i += 1;
  }

  flushText();
}

function buildCodeBlock(ctx, lang, codeText) {
  const { doc, tr, openCodeBlocks } = ctx;
  const idx = ctx.codeBlockIndex;
  ctx.codeBlockIndex += 1;
  const wrap = createEl(doc, 'details', 'code-block');
  if (openCodeBlocks?.has(idx)) wrap.open = true;
  const summary = createEl(doc, 'summary', 'code-summary');
  summary.append(createEl(doc, 'span', 'code-summary-title', tr('codeBlock')));
  if (lang) {
    summary.append(doc.createTextNode(' · '));
    summary.append(createEl(doc, 'span', 'code-summary-lang', lang));
  }
  const pre = createEl(doc, 'pre');
  pre.append(createEl(doc, 'code', '', codeText));
  const btn = createEl(doc, 'button', 'copy-code', tr('copy'));
  btn.type = 'button';
  btn.dataset.copyCode = '1';
  btn.dataset.i18n = 'copy';
  btn.dataset.i18nTitle = 'copyCode';
  btn.title = tr('copyCode');
  wrap.append(summary, pre, btn);
  return wrap;
}

function buildTable(ctx, headerCells, aligns, bodyRows) {
  const { doc } = ctx;
  const wrap = createEl(doc, 'div', 'md-table-wrap');
  const table = createEl(doc, 'table', 'md-table');
  const thead = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  headerCells.forEach((cellText, colIdx) => {
    const th = createEl(doc, 'th', aligns[colIdx] ? `align-${aligns[colIdx]}` : '');
    appendInline(doc, th, cellText);
    headRow.append(th);
  });
  thead.append(headRow);
  table.append(thead);
  if (bodyRows.length > 0) {
    const tbody = doc.createElement('tbody');
    for (const rowCells of bodyRows) {
      const trNode = doc.createElement('tr');
      for (let colIdx = 0; colIdx < headerCells.length; colIdx += 1) {
        const td = createEl(doc, 'td', aligns[colIdx] ? `align-${aligns[colIdx]}` : '');
        appendInline(doc, td, rowCells[colIdx] || '');
        trNode.append(td);
      }
      tbody.append(trNode);
    }
    table.append(tbody);
  }
  wrap.append(table);
  return wrap;
}

function alertTitleFor(kind, ctx) {
  const entry = ALERT_META[kind];
  if (!entry) return kind.toUpperCase();
  const lang = ctx.lang === 'en' ? 'en' : 'zh';
  return entry[lang];
}

function parseBlockquote(lines, startIdx, ctx) {
  const { doc } = ctx;
  const quotedLines = [];
  let i = startIdx;
  while (i < lines.length) {
    const stripped = matchBlockquoteLine(lines[i]);
    if (stripped === null) break;
    quotedLines.push(stripped);
    i += 1;
  }

  let firstNonEmpty = 0;
  while (firstNonEmpty < quotedLines.length && isBlankLine(quotedLines[firstNonEmpty])) {
    firstNonEmpty += 1;
  }
  const alertMatch = firstNonEmpty < quotedLines.length
    ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(quotedLines[firstNonEmpty].trim())
    : null;

  if (alertMatch) {
    const kind = alertMatch[1].toLowerCase();
    const aside = createEl(doc, 'aside', `md-alert md-alert-${kind}`);
    aside.append(createEl(doc, 'div', 'md-alert-title', alertTitleFor(kind, ctx)));
    const restLines = quotedLines.slice(firstNonEmpty + 1);
    if (alertMatch[2]) restLines.unshift(alertMatch[2]);
    const inner = parseBlocks(restLines, ctx);
    if (inner.length) aside.append(...inner);
    return { node: aside, nextIdx: i };
  }

  const bq = createEl(doc, 'blockquote', 'md-blockquote');
  const inner = parseBlocks(quotedLines, ctx);
  if (inner.length) bq.append(...inner);
  return { node: bq, nextIdx: i };
}

function parseList(lines, startIdx, ctx) {
  const { doc } = ctx;
  const firstMarker = matchListMarker(lines[startIdx]);
  const listNode = createEl(doc, firstMarker.ordered ? 'ol' : 'ul', 'md-list');
  if (firstMarker.ordered && firstMarker.start !== 1) {
    listNode.start = firstMarker.start;
  }

  const items = [];
  let i = startIdx;
  let sawBlankBetweenItems = false;

  while (i < lines.length) {
    const marker = matchListMarker(lines[i]);
    if (!marker || !sameListKind(firstMarker, marker) || marker.indent > firstMarker.indent + 1) {
      break;
    }

    const itemLines = [marker.text];
    i += 1;
    let sawBlankInsideItem = false;
    let pendingBlankCount = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (isBlankLine(line)) {
        pendingBlankCount += 1;
        i += 1;
        continue;
      }

      const { indent } = expandTabsAndMeasure(line);
      if (pendingBlankCount > 0) {
        const nextSibling = matchListMarker(line);
        if (nextSibling && sameListKind(firstMarker, nextSibling) && nextSibling.indent <= firstMarker.indent + 1) {
          sawBlankBetweenItems = true;
          break;
        }
        if (indent >= Math.min(marker.contentIndent, marker.indent + 2)) {
          while (pendingBlankCount > 0) {
            itemLines.push('');
            pendingBlankCount -= 1;
          }
          sawBlankInsideItem = true;
          itemLines.push(stripLeadingIndent(line, Math.min(indent, marker.contentIndent)));
          i += 1;
          continue;
        }
        break;
      }

      const nextMarker = matchListMarker(line);
      if (nextMarker) {
        if (nextMarker.indent <= firstMarker.indent + 1) break;
        itemLines.push(stripLeadingIndent(line, Math.min(indent, marker.contentIndent)));
        i += 1;
        continue;
      }

      if (indent < marker.indent + 2 && canStartBlock(lines, i)) {
        break;
      }

      const stripAmount = indent >= marker.indent + 2 ? Math.min(indent, marker.contentIndent) : 0;
      itemLines.push(stripLeadingIndent(line, stripAmount));
      i += 1;
    }

    items.push({ itemLines, sawBlankInsideItem });
  }

  const isLoose = sawBlankBetweenItems || items.some((it) => it.sawBlankInsideItem);

  for (const item of items) {
    const li = doc.createElement('li');
    let workLines = item.itemLines.slice();
    let taskCheck = null;
    if (workLines.length > 0) {
      const taskMatch = /^\[([ xX])\](?:[ \t]+(.*)|$)$/.exec(workLines[0]);
      if (taskMatch) {
        taskCheck = taskMatch[1].toLowerCase() === 'x';
        workLines[0] = taskMatch[2] || '';
      }
    }

    const childBlocks = parseBlocks(workLines, ctx);
    if (!isLoose && childBlocks.length > 0 && childBlocks[0].tagName === 'P' && childBlocks.filter((n) => n.tagName === 'P').length === 1) {
      const pNode = childBlocks.shift();
      if (pNode.childNodes?.length) li.append(...Array.from(pNode.childNodes));
      if (childBlocks.length > 0) li.append(...childBlocks);
    } else if (childBlocks.length > 0) {
      li.append(...childBlocks);
    }

    if (taskCheck !== null) {
      li.classList.add('md-task-item');
      const box = createEl(doc, 'input', 'md-task-checkbox');
      box.type = 'checkbox';
      box.disabled = true;
      box.checked = taskCheck;
      const targetContainer = li.firstElementChild?.tagName === 'P' ? li.firstElementChild : li;
      targetContainer.insertBefore(box, targetContainer.firstChild || null);
    }

    listNode.append(li);
  }

  return { node: listNode, nextIdx: i };
}

function parseBlocks(lines, ctx) {
  const { doc } = ctx;
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlankLine(line)) {
      i += 1;
      continue;
    }

    const fence = matchFenceStart(line);
    if (fence) {
      i += 1;
      const bodyLines = [];
      let closed = false;
      while (i < lines.length) {
        if (matchFenceEnd(lines[i], fence.fenceChar, fence.fenceLen)) {
          closed = true;
          i += 1;
          break;
        }
        bodyLines.push(stripLeadingIndent(lines[i], fence.indent));
        i += 1;
      }
      const codeText = closed
        ? (bodyLines.length ? `${bodyLines.join('\n')}\n` : '')
        : bodyLines.join('\n');
      out.push(buildCodeBlock(ctx, fence.lang, codeText));
      continue;
    }

    const atx = matchAtxHeading(line);
    if (atx) {
      const heading = createEl(doc, `h${atx.level}`, `md-heading md-h${atx.level}`);
      appendInline(doc, heading, atx.text);
      out.push(heading);
      i += 1;
      continue;
    }

    if (matchThematicBreak(line)) {
      out.push(createEl(doc, 'hr', 'md-hr'));
      i += 1;
      continue;
    }

    if (matchBlockquoteLine(line) !== null) {
      const { node, nextIdx } = parseBlockquote(lines, i, ctx);
      out.push(node);
      i = nextIdx;
      continue;
    }

    if (i + 1 < lines.length) {
      const tableMeta = parseTableAlignments(line, lines[i + 1]);
      if (tableMeta) {
        i += 2;
        const bodyRows = [];
        while (i < lines.length && !isBlankLine(lines[i])) {
          if (matchFenceStart(lines[i]) || matchAtxHeading(lines[i]) || matchThematicBreak(lines[i]) || matchBlockquoteLine(lines[i]) !== null) {
            break;
          }
          const cells = splitTableCells(lines[i]);
          if (!cells) break;
          bodyRows.push(cells);
          i += 1;
        }
        out.push(buildTable(ctx, tableMeta.headerCells, tableMeta.aligns, bodyRows));
        continue;
      }
    }

    if (matchListMarker(line)) {
      const { node, nextIdx } = parseList(lines, i, ctx);
      out.push(node);
      i = nextIdx;
      continue;
    }

    const paraLines = [];
    let setextLevel = null;
    while (i < lines.length && !isBlankLine(lines[i])) {
      if (paraLines.length > 0) {
        const maybeSetext = matchSetextUnderline(lines[i]);
        if (maybeSetext) {
          setextLevel = maybeSetext;
          i += 1;
          break;
        }
        if (
          matchFenceStart(lines[i])
          || matchAtxHeading(lines[i])
          || matchThematicBreak(lines[i])
          || matchBlockquoteLine(lines[i]) !== null
          || matchListMarker(lines[i])
          || (i + 1 < lines.length && parseTableAlignments(lines[i], lines[i + 1]))
        ) {
          break;
        }
      }
      paraLines.push(lines[i].replace(/^[ \t]{1,3}/, ''));
      i += 1;
    }

    if (setextLevel) {
      const heading = createEl(doc, `h${setextLevel}`, `md-heading md-h${setextLevel}`);
      appendInline(doc, heading, paraLines.join('\n').trim());
      out.push(heading);
    } else if (paraLines.length > 0) {
      const p = doc.createElement('p');
      appendInline(doc, p, paraLines.join('\n'));
      // A standalone list of attachment links is already represented by
      // the cards. Keep links embedded in ordinary sentences in place.
      if (activeGallery && p.querySelector?.('.conversation-file-link') && Array.from(p.childNodes).every(node =>
        node.classList?.contains('conversation-file-link') || node.nodeName === 'BR' ||
        (node.nodeType === 3 && /^[\s·|,，、•]*$/.test(node.textContent)))) continue;
      out.push(p);
    }
  }

  return out;
}

export function captureOpenCodeBlockIndices(container) {
  const open = new Set();
  if (!container?.querySelectorAll) return open;
  const blocks = container.querySelectorAll('details.code-block');
  for (let i = 0; i < blocks.length; i += 1) {
    if (blocks[i]?.open) open.add(i);
  }
  return open;
}

export function applyOpenCodeBlockIndices(container, openIndices) {
  if (!container?.querySelectorAll || !openIndices?.size) return;
  const blocks = container.querySelectorAll('details.code-block');
  for (let i = 0; i < blocks.length; i += 1) {
    if (openIndices.has(i)) blocks[i].open = true;
  }
}

function buildFlowDeliverablesGallery(doc, deliverables, lang) {
  if (!Array.isArray(deliverables) || deliverables.length === 0) return null;
  const isEn = lang === 'en';
  const grid = createEl(doc, 'div', 'flow-delivery-grid');
  grid.dataset.flowDeliveryGrid = '1';
  for (const item of deliverables) {
    const card = createEl(doc, 'div', 'flow-delivery-card');
    card.dataset.flowCard = item.filename;
    if (item.isImage) {
      const link = createEl(doc, 'a', 'flow-delivery-media');
      link.href = item.previewUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = isEn ? 'Open full-size image' : '新标签查看原尺寸大图';
      const img = createEl(doc, 'img', 'flow-delivery-thumb');
      img.src = item.previewUrl;
      img.alt = item.label || item.filename;
      img.loading = 'lazy';
      img.dataset.flowPreviewImg = item.filename;
      link.append(img);
      card.append(link);
    } else if (item.isVideo) {
      const box = createEl(doc, 'div', 'flow-delivery-media is-video');
      const video = createEl(doc, 'video', 'flow-delivery-video');
      video.src = item.previewUrl;
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.dataset.flowPreviewVideo = item.filename;
      box.append(video);
      card.append(box);
    }
    const foot = createEl(doc, 'div', 'flow-delivery-foot');
    const meta = createEl(doc, 'div', 'flow-delivery-meta');
    const name = createEl(doc, 'span', 'flow-delivery-name', item.label || item.filename);
    name.title = item.filename;
    const hint = createEl(
      doc,
      'span',
      'flow-delivery-hint',
      isEn ? 'Auto-deletes 60s after download' : '下载后 60 秒自动销毁',
    );
    meta.append(name, hint);
    const dl = createEl(doc, 'a', 'flow-delivery-btn', isEn ? 'Download' : '下载原图');
    dl.href = item.downloadUrl;
    dl.download = item.filename;
    dl.dataset.flowDownload = item.filename;
    foot.append(meta, dl);
    card.append(foot);
    grid.append(card);
  }
  return grid;
}

export function renderMarkdown(text, options = {}) {
  const doc = options?.doc || globalThis.document;
  const tr = typeof options?.tr === 'function' ? options.tr : defaultTr;
  const lang = options?.lang || (tr('codeBlock') === '查看代码' ? 'zh' : 'en');
  const openCodeBlocks = options?.openCodeBlocks instanceof Set ? options.openCodeBlocks : null;
  const root = createEl(doc, 'div', 'rich-text');
  const normalized = String(text || '').replace(/\r\n?/g, '\n');
  if (!normalized) return root;

  const ctx = {
    doc,
    tr,
    lang,
    openCodeBlocks,
    codeBlockIndex: 0,
  };
  const prevDeliverables = activeFlowDeliverables;
  const prevGallery = activeGallery;
  activeGallery = normalized.includes('/mnt/data/') ? new ConversationGallery(doc, lang, options.streaming) : null;
  const collected = [];
  activeFlowDeliverables = collected;
  try {
    const blocks = parseBlocks(normalized.split('\n'), ctx);
    if (blocks.length > 0) root.append(...blocks);
    const gallery = buildFlowDeliverablesGallery(doc, collected, lang);
    if (gallery) root.append(gallery);
    const files = activeGallery?.cards();
    if (files) root.append(files);
  } finally {
    activeFlowDeliverables = prevDeliverables;
    activeGallery = prevGallery;
  }
  return root;
}

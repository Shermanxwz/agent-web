// Read only the ZIP directory and the named XML parts used for a text
// preview. No external relationships, macros, embedded objects or extraction
// to disk. The archive and each expanded part have independent limits.
const KiB = 1024;
const MAX_PART = 2 * 1024 * KiB;
const utf8 = new TextDecoder();
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const check = condition => { if (!condition) throw new Error('Unsupported or oversized document'); };

async function directory(url, size, signal) {
  let budget = 6 * 1024 * KiB;
  let tail;
  async function read(start, length) {
    check(Number.isSafeInteger(start) && start >= 0 && length > 0 && start + length <= size);
    if (tail && start >= size - tail.length) {
      const offset = start - size + tail.length;
      return tail.subarray(offset, offset + length);
    }
    budget -= length;
    check(budget >= 0);
    const response = await fetch(url, { headers: { Range: 'bytes=' + start + '-' + (start + length - 1) }, signal });
    if (response.status !== 206 || Number(response.headers.get('content-length')) !== length) {
      await response.body?.cancel();
      throw new Error('Unsupported range');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    check(bytes.length === length);
    return bytes;
  }
  const length = Math.min(size, 65535 + 22);
  tail = await read(size - length, length);
  const end = view(tail);
  let i = length - 22;
  for (; i >= 0; i--) {
    if (end.getUint32(i, true) === 0x06054b50 && i + 22 + end.getUint16(i+20,true) === length) break;
  }
  check(i >= 0 && end.getUint32(i+4,true) === 0);
  const count = end.getUint16(i+10,true), n = end.getUint32(i+12,true);
  const offset = end.getUint32(i+16,true);
  check(count <= 4096 && n <= 1024 * KiB && offset + n <= size - length + i && end.getUint16(i+8,true) === count);
  const bytes = n ? await read(offset, n) : new Uint8Array();
  const data = view(bytes), entries = new Map();
  let p = 0;
  for (let k = 0; k < count; k++) {
    check(p + 46 <= n && data.getUint32(p,true) === 0x02014b50);
    const nameLen = data.getUint16(p+28,true);
    const next = p + 46 + nameLen + data.getUint16(p+30,true) + data.getUint16(p+32,true);
    check(next <= n && nameLen > 0 && nameLen <= 2048);
    const name = utf8.decode(bytes.subarray(p+46,p+46+nameLen));
    check(!entries.has(name));
    entries.set(name, {
      flags:data.getUint16(p+8,true), method:data.getUint16(p+10,true),
      packed:data.getUint32(p+20,true), length:data.getUint32(p+24,true), at:data.getUint32(p+42,true),
    });
    p = next;
  }

  let expanded = 0;
  async function xml(name) {
    const entry = entries.get(name);
    check(entry && !(entry.flags & 1) && [0,8].includes(entry.method));
    expanded += entry.length;
    check(expanded <= 4 * 1024 * KiB && entry.length <= MAX_PART && entry.packed <= MAX_PART);
    const header = view(await read(entry.at,30));
    check(header.getUint32(0,true) === 0x04034b50 && header.getUint16(8,true) === entry.method);
    const start = entry.at + 30 + header.getUint16(26,true) + header.getUint16(28,true);
    check(start + entry.packed <= offset);
    let part = await read(start,entry.packed);
    if (entry.method === 8) {
      const reader = new Blob([part]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      const result = new Uint8Array(entry.length);
      let pos = 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          const { done,value } = await reader.read();
          if (done) break;
          check(pos + value.length <= entry.length);
          result.set(value,pos);
          pos += value.length;
        }
      } finally { await reader.cancel().catch(() => {}); }
      check(pos === entry.length);
      part = result;
    }
    check(part.length === entry.length);
    const source = utf8.decode(part);
    check(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(source));
    const doc = new DOMParser().parseFromString(source,'application/xml');
    check(!doc.getElementsByTagName('parsererror').length && doc.getElementsByTagName('*').length < 70000);
    return doc;
  }
  return {entries, xml};
}

const elements = (root, tag) => Array.from(root.getElementsByTagNameNS('*',tag));

function paragraphs(root) {
  return elements(root,'p').slice(0,600).map(p => elements(p,'t').map(n => n.textContent).join('')).filter(Boolean);
}

function spreadsheet(sheet, strings) {
  return elements(sheet,'row').slice(0,120).map(row => {
    const values = [];
    for (const cell of row.children) {
      if (cell.localName !== 'c') continue;
      const col = cell.getAttribute('r')?.match(/^([A-Z]+)\d+$/)?.[1];
      if (col && (col.length > 1 || col > 'X')) continue;
      const pos = col ? col.charCodeAt(0) - 65 : values.length;
      if (pos >= 24) break;
      const type = cell.getAttribute('t');
      const raw = type === 'inlineStr' ? cell.textContent : cell.getElementsByTagNameNS('*','v')[0]?.textContent;
      const value = type === 's' && raw ? strings[Number(raw)] : raw;
      values[pos] = (value || '').slice(0,512);
    }
    return values.join('\t');
  }).join('\n');
}

export async function documentPreview(url, bytes, ext, lang, signal) {
  const {entries,xml} = await directory(url,bytes,signal);
  const tr = (zh,en) => lang === 'en' ? en : zh;
  let text, detail;
  if (ext === 'ZIP') {
    detail = entries.size + tr(' 项 · 最多显示 200 项',' entries · Up to 200 shown');
    text = [...entries.keys()].slice(0,200).map(name => name.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'�')).join('\n');
  } else if (ext === 'DOCX') {
    detail = tr('正文 · 最多 600 段','Text · Up to 600 paragraphs');
    text = paragraphs(await xml('word/document.xml')).join('\n\n');
  } else if (ext === 'PPTX') {
    detail = tr('幻灯片文字 · 最多 6 页','Slide text · Up to 6 slides');
    const slides = [...entries.keys()].filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a,b) => a.localeCompare(b,'en',{ numeric:true })).slice(0,6);
    check(slides.length > 0);
    const lines = [];
    for (const slide of slides) {
      lines.push(paragraphs(await xml(slide)).join('\n'));
    }
    text = lines.join('\n\n──────\n\n');
  } else if (ext === 'XLSX') {
    detail = tr('工作表 1 · 最多 120 行 × 24 列','Sheet 1 · Up to 120 rows × 24 columns');
    const strings = entries.has('xl/sharedStrings.xml') ? elements(await xml('xl/sharedStrings.xml'),'si').map(n => n.textContent) : [];
    text = spreadsheet(await xml('xl/worksheets/sheet1.xml'),strings);
  }
  check(typeof text === 'string');
  if (text.length > 128 * KiB) detail += tr(' · 已截断',' · Truncated');
  return { detail, text:text.slice(0,128 * KiB) || tr('没有可显示的文字','No text to display') };
}

import { fileType } from './conversation-file-refs.js';

const TEXT_LIMIT = 128 * 1024;
const DOCUMENTS = new Set(['DOCX','PPTX','XLSX','ZIP']);
const t = (lang, zh, en) => lang === 'en' ? en : zh;

function make(doc, tag, className, label) {
  const node = doc.createElement(tag);
  node.className = className;
  if (label) node.textContent = label;
  return node;
}

function action(doc, className, label, handler) {
  const button = make(doc, 'button', className, label);
  button.type = 'button';
  button.addEventListener?.('click', handler);
  return button;
}

function fileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// Capture the project at render time, even if navigation changes while
// computing the digest. No path is accepted by the HTTP endpoint.
async function fileUrl(doc, path) {
  const search = new URLSearchParams(doc.location?.search);
  const scope = new URLSearchParams();
  if (search.get('collection')) {
    scope.set('collection', search.get('collection'));
    if (search.get('project')) scope.set('project', search.get('project'));
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path));
  const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
  return '/api/conversation-files/' + id + (scope.size ? '?' + scope : '');
}

export class ConversationGallery {
  constructor(doc, lang, streaming = false) {
    this.doc = doc;
    this.lang = lang;
    this.streaming = streaming;
    this.files = [];
  }

  add(ref, label = '', fallback = '') {
    const existing = this.files.findIndex(file => file.path === ref.path);
    if (existing >= 0) return existing;
    const entry = { ...ref, ...fileType(ref.name), label: label || ref.name, fallback };
    this.files.push(entry);
    if (!this.streaming && this.doc.defaultView) entry.url = fileUrl(this.doc, ref.path).catch(() => '');
    return this.files.length - 1;
  }

  inline(ref, label) {
    const index = this.add(ref, label);
    const button = action(this.doc, 'conversation-file-link', label || ref.name, () => this.show(index));
    button.disabled = this.streaming;
    button.title = ref.name;
    return button;
  }

  // Image results and older messages can have only an existing image URL
  // (a blob, a data URL or an authenticated history asset).
  enableImage(image, name) {
    const index = this.files.length;
    this.files.push({ kind: 'image', image, name, label: name });
    image.tabIndex = 0;
    image.setAttribute('role', 'button');
    image.classList.add('conversation-image-trigger');
    image.addEventListener('click', () => this.show(index));
    image.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.show(index);
      }
    });
  }

  cards() {
    const { doc, lang } = this;
    const grid = make(doc, 'div', 'conversation-files');
    let count = 0;
    this.files.forEach((file, index) => {
      if (file.image) return;
      count++;
      const card = action(doc, 'conversation-file-card', '', () => this.show(index));
      card.disabled = this.streaming;
      card.title = file.name;
      card.setAttribute?.('aria-label', t(lang, '预览 ', 'Preview ') + file.label);
      const badge = make(doc, 'span', 'conversation-file-type', file.ext || t(lang, '文件', 'File'));
      const caption = make(doc, 'span', 'conversation-file-caption');
      const title = make(doc, 'span', 'conversation-file-title', file.label);
      const detail = make(doc, 'span', 'conversation-file-detail', file.name !== file.label ? file.name :
        file.kind === 'file' && !DOCUMENTS.has(file.ext) ? t(lang, '查看详情并下载', 'Details and download') : t(lang, '点击预览', 'Preview'));
      caption.append(title, detail);
      if (this.streaming) {
        detail.textContent = t(lang, '等待交付…', 'Waiting for delivery…');
        card.append(badge);
      } else if (file.kind === 'image') {
        const img = make(doc, 'img', 'conversation-file-thumb' + (file.source === 'upload' ? ' message-image' : ''));
        img.alt = file.label;
        img.loading = 'lazy';
        img.decoding = 'async';
        card.append(img);
        let triedFallback = false;
        const unavailable = () => {
          if (!triedFallback && file.fallback) {
            triedFallback = true;
            img.src = file.fallback;
            return;
          }
          img.replaceWith(badge);
          detail.textContent = t(lang, '图片暂不可用，点击重试', 'Image unavailable. Retry');
        };
        img.addEventListener?.('error', unavailable);
        file.url?.then(url => {
          if (!url) unavailable();
          else img.src = url;
        });
      } else card.append(badge);
      card.append(caption);
      grid.append(card);
    });
    return count ? grid : null;
  }

  show(index) {
    openViewer(this.doc, this.lang, this.files, index);
  }
}

function openViewer(doc, lang, files, first) {
  const tr = (zh, en) => t(lang, zh, en);
  doc.querySelector('dialog.conversation-viewer')?.close();
  const dialog = make(doc, 'dialog', 'conversation-viewer');
  dialog.setAttribute('aria-label', tr('附件预览', 'Attachment preview'));
  const header = make(doc, 'header', 'conversation-viewer-head');
  const info = make(doc, 'div', 'conversation-viewer-info');
  info.setAttribute('aria-live', 'polite');
  const title = make(doc, 'strong', 'conversation-viewer-title');
  const meta = make(doc, 'span', 'conversation-viewer-meta');
  const close = action(doc, 'conversation-viewer-close', '×', () => dialog.close());
  close.setAttribute('aria-label', tr('关闭', 'Close'));
  const download = make(doc, 'a', 'conversation-viewer-download', tr('下载', 'Download'));
  info.append(title, meta);
  header.append(info, download, close);
  const body = make(doc, 'div', 'conversation-viewer-body');
  const tools = make(doc, 'footer', 'conversation-viewer-tools');
  const controls = make(doc, 'div', 'conversation-viewer-controls');
  const navigation = make(doc, 'div', 'conversation-viewer-controls');
  const position = make(doc, 'span', 'conversation-viewer-count');
  let current = first, request;
  const go = step => display((current + step + files.length) % files.length);
  if (files.length > 1) {
    const back = action(doc, '', '‹', () => go(-1));
    const next = action(doc, '', '›', () => go(1));
    back.setAttribute('aria-label', tr('上一个附件', 'Previous attachment'));
    next.setAttribute('aria-label', tr('下一个附件', 'Next attachment'));
    navigation.append(back, position, next);
  }
  tools.append(navigation, controls);
  dialog.append(header, body, tools);
  function clear() {
    request?.abort();
    body.querySelectorAll('video,audio').forEach(media => {
      media.pause();
      media.removeAttribute('src');
      media.load();
    });
    body.replaceChildren();
    controls.replaceChildren();
    download.removeAttribute('href');
    download.hidden = true;
  }
  dialog.addEventListener('close', () => { clear(); dialog.remove(); });
  dialog.addEventListener('click', e => {
    if (e.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dialog.close();
  });
  dialog.addEventListener('keydown', e => {
    if (e.altKey || e.metaKey || e.ctrlKey || files.length === 1 ||
        e.target.closest('video,audio,iframe') || body.dataset.zoom) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      go(e.key === 'ArrowLeft' ? -1 : 1);
    }
  });
  function note(text) {
    body.replaceChildren(make(doc, 'p', 'conversation-viewer-note', text));
  }

  async function display(index) {
    clear();
    current = index;
    request = new AbortController();
    const { signal } = request;
    const file = files[index];
    position.textContent = (index + 1) + ' / ' + files.length;
    title.textContent = title.title = file.name;
    meta.removeAttribute('title');
    meta.textContent = file.label === file.name ? '' : file.label;
    body.dataset.kind = file.kind;
    delete body.dataset.zoom;
    body.scrollTop = body.scrollLeft = 0;
    tools.hidden = files.length < 2 && !['image', 'pdf'].includes(file.kind);
    note(tr('正在加载…', 'Loading…'));
    try {
      let src = file.image ? file.image.currentSrc || file.image.src : await file.url;
      if (signal.aborted) return;
      let bytes, managed = !file.image;
      if (managed && src) {
        const response = await fetch(src, { method: 'HEAD', signal });
        if (signal.aborted) return;
        if (!response.ok && file.fallback && response.status === 404) {
          src = file.fallback;
          managed = false;
        } else if (!response.ok) {
          if (response.status === 404 || response.status === 410) {
            note(tr('附件已过期、已移除或内容已变更。', 'This attachment has expired, changed or been removed.'));
            return;
          }
          if (response.status === 401 || response.status === 403) {
            note(tr('请登录有权限的账号查看此附件。', 'Sign in with an authorized account to preview this attachment.'));
            return;
          }
          throw new Error('Preview unavailable');
        } else {
          bytes = Number(response.headers.get('content-length'));
          const expiry = Number(response.headers.get('x-cweb-expires'));
          const when = expiry ? new Date(expiry).toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN',
            { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
          meta.textContent = [file.ext, fileSize(bytes), when && tr(when + ' 到期', 'Expires ' + when)].filter(Boolean).join(' · ');
        }
      }
      if (!src) throw new Error('Missing file');
      if (managed || /^(?:data:image\/|blob:|\/api\/history-assets\/)/i.test(src) ||
          new URL(src, doc.baseURI).origin === doc.location.origin) {
        download.href = managed ? src + (src.includes('?') ? '&' : '?') + 'download=1' : src;
        download.download = file.name;
        download.hidden = false;
      }
      if (file.kind === 'image') {
        const picture = make(doc, 'img', 'conversation-viewer-picture');
        picture.alt = file.label;
        picture.addEventListener('error', () => {
          if (!signal.aborted) note(tr('无法显示此图片。', 'Unable to display this image.'));
        });
        const zoom = (level) => {
          const step = Math.max(1, Math.min(4, level));
          const previous = Number(body.dataset.zoom || 1);
          const x = (body.scrollLeft + body.clientWidth / 2) / previous;
          const y = (body.scrollTop + body.clientHeight / 2) / previous;
          if (step === 1) delete body.dataset.zoom;
          else body.dataset.zoom = String(step);
          // Preserve the centre of the visible area, including after panning
          // a very wide screenshot in a portrait viewport.
          body.scrollLeft = x * step - body.clientWidth / 2;
          body.scrollTop = y * step - body.clientHeight / 2;
          reset.textContent = step * 100 + '%';
          smaller.disabled = step === 1;
          larger.disabled = step === 4;
        };
        const smaller = action(doc, '', '−', () => zoom(Number(body.dataset.zoom || 1) - 1));
        const reset = action(doc, '', '', () => zoom(1));
        const larger = action(doc, '', '+', () => zoom(Number(body.dataset.zoom || 1) + 1));
        smaller.setAttribute('aria-label', tr('缩小', 'Zoom out'));
        reset.setAttribute('aria-label', tr('适应窗口', 'Fit to window'));
        larger.setAttribute('aria-label', tr('放大', 'Zoom in'));
        controls.append(smaller, reset, larger);
        picture.addEventListener('click', () => zoom(body.dataset.zoom ? 1 : 2));
        picture.src = src;
        body.replaceChildren(picture);
        zoom(1);
      } else if (file.kind === 'text') {
        let text = '';
        if (bytes) {
          const response = await fetch(src, { headers: { Range: 'bytes=0-' + (TEXT_LIMIT - 1) }, signal });
          if (response.status !== 206 || Number(response.headers.get('content-length')) > TEXT_LIMIT) {
            await response.body?.cancel();
            throw new Error('Invalid text response');
          }
          text = await response.text();
        }
        if (signal.aborted) return;
        if (bytes > TEXT_LIMIT) meta.textContent += tr(' · 仅预览前 128 KB', ' · First 128 KB');
        body.replaceChildren(make(doc, 'pre', 'conversation-viewer-text', text || tr('空文件', 'Empty file')));
      } else if (file.kind === 'pdf') {
        const open = make(doc, 'a', '', tr('在新窗口打开', 'Open in new tab'));
        open.href = src;
        open.target = '_blank';
        open.rel = 'noopener noreferrer';
        controls.append(open);
        // A browser without a native PDF viewer treats iframe navigation
        // as a download. Leave that choice to the user.
        if (doc.defaultView.navigator.pdfViewerEnabled === false) {
          note(tr('当前浏览器无法内嵌 PDF。可在新窗口打开，或下载后阅读。',
            'This browser cannot embed a PDF. Open it in a new tab or download it.'));
        } else {
          const frame = make(doc, 'iframe', 'conversation-viewer-pdf');
          frame.title = file.name;
          frame.src = src;
          body.replaceChildren(frame);
        }
      } else if (['video','audio'].includes(file.kind)) {
        const media = make(doc, file.kind, 'conversation-viewer-media');
        media.controls = true;
        media.preload = 'metadata';
        media.playsInline = true;
        media.addEventListener('error', () => {
          if (!signal.aborted) note(tr('当前浏览器无法播放，请下载后查看。', 'Cannot play in this browser. Download the file instead.'));
        });
        media.src = src;
        body.replaceChildren(media);
      } else if (DOCUMENTS.has(file.ext)) {
        try {
          const { documentPreview } = await import('./conversation-documents.js');
          const preview = await documentPreview(src, bytes, file.ext, lang, signal);
          if (signal.aborted) return;
          meta.textContent += ' · ' + preview.detail;
          meta.title = meta.textContent;
          const pre = make(doc, 'pre', 'conversation-viewer-text', preview.text);
          if (file.ext === 'XLSX') pre.classList.add('conversation-viewer-sheet');
          body.replaceChildren(pre);
        } catch {
          if (!signal.aborted) note(tr('无法预览此文档，文件可能已加密、损坏或过大。请下载后查看。',
            'This file may be encrypted, damaged or too large for preview. Download it to view it.'));
        }
      } else {
        note(tr('此格式暂不支持在线预览，请下载后查看。', 'Download this file to view it in a compatible app.'));
      }
    } catch {
      if (signal.aborted) return;
      note(tr('预览加载失败。', 'Could not load preview.'));
      body.firstChild.append(action(doc, '', tr('重试', 'Retry'), () => display(index)));
    }
  }
  doc.body.append(dialog);
  dialog.showModal();
  display(first);
}

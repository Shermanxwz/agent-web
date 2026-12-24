// Shared by the companion adapters, the workspace composer and the three chat views.
export const MAX_COMPANION_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_COMPANION_ATTACHMENTS = 8;

export function companionResultUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 8192 || /[\x00-\x1f\x7f<>\\]/.test(raw)) return '';
  const flow = raw.match(/^\/api\/flow\/outputs\/([^/?#]+)(?:\?[^#]*)?$/);
  try {
    if (flow) {
      const name = decodeURIComponent(flow[1]);
      if (name.length > 200 || /^[.]/.test(name) || /[\/\\\x00-\x1f]/.test(name)
          || !/\.(?:png|jpe?g|gif|webp|mp4|webm|mov|pdf)$/i.test(name)) return '';
      return '/api/flow/outputs/' + encodeURIComponent(name);
    }
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

export function companionReplyMarkdown(msg) {
  const lines = [String(msg.content || '')];
  const seen = new Set();
  for (const media of Array.isArray(msg.media) ? msg.media : []) {
    const raw = companionResultUrl(media?.url);
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const url = raw.replace(/\(/g, '%28').replace(/\)/g, '%29');
    if (lines[0].includes('](' + url + ')')) continue;
    const label = String(media.alt || media.caption || media.name || media.kind || 'Media').replace(/[\[\]\\\r\n]/g, ' ');
    lines.push('[' + label + '](' + url + ')');
  }
  return lines.filter(Boolean).join('\n\n');
}

// Check again at send time. A draft may have been composed with another engine.
export function companionAttachmentError(files, tr) {
  if (files.length > MAX_COMPANION_ATTACHMENTS) {
    return tr(`单条消息最多添加 ${MAX_COMPANION_ATTACHMENTS} 个附件`, `Up to ${MAX_COMPANION_ATTACHMENTS} attachments per message`);
  }
  const tooLarge = files.some(item => (item.file?.size ?? item.size) > MAX_COMPANION_UPLOAD_BYTES);
  if (tooLarge) {
    const size = MAX_COMPANION_UPLOAD_BYTES / 1024 / 1024;
    return tr(`单个附件不能超过 ${size} MB`, `Max attachment size is ${size} MB`);
  }
  return '';
}

export function selectCompanionFiles(files, pending, tr, notify) {
  const selected = [];
  for (const file of files) {
    const error = companionAttachmentError([...pending, ...selected, file], tr);
    if (!error) selected.push(file);
    else {
      notify(error, 'warning');
      if (pending.length + selected.length >= MAX_COMPANION_ATTACHMENTS) break;
    }
  }
  return selected;
}

export function isAwaitingCompanionReply(provider, run) {
  return provider === 'gemini' && Boolean(run?.web_ended) && !run.approval_hint;
}

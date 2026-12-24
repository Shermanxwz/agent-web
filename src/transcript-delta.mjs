import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

// Stream native JSONL without allocating the entire transcript and its split
// copy. Baseline recovery needs only the last user turn, not all past turns.
export async function readTranscriptDelta(state, file, { latestTurnOnly = false } = {}) {
  const handle = await open(file, 'r').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!handle) return [];
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return [];
    const identity = `${stat.dev}:${stat.ino}`;
    if (state.filePath !== file || state.identity !== identity || stat.size < state.offset) {
      Object.assign(state, { filePath: file, identity, offset: 0, partial: '', decoder: new StringDecoder('utf8') });
    }
    const rows = [], buffer = Buffer.allocUnsafe(128 * 1024);
    while (state.offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - state.offset), state.offset);
      if (!bytesRead) break;
      state.offset += bytesRead;
      const text = (state.partial || '') + state.decoder.write(buffer.subarray(0, bytesRead));
      const lines = text.split('\n'); state.partial = lines.pop();
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== 'object') continue;
        if (latestTurnOnly && String(row.type).toUpperCase() === 'USER_INPUT') rows.length = 0;
        rows.push(row);
      }
    }
    return rows;
  } finally { await handle.close(); }
}

// ACP can end a prompt without forwarding its chunks. Only recover a complete
// native planner reply anchored after the exact prompt submitted by this gateway.
export async function readAgyFinalReply(file, { prompt, submittedAt, before } = {}) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!handle) return '';
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return '';
    if (before && (before.dev !== stat.dev || before.ino !== stat.ino || before.size > stat.size)) return '';
    const start = Math.max(before?.size || 0, stat.size - 2 * 1024 * 1024);
    const buffer = Buffer.alloc(Math.max(0, stat.size - start));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
      if (!bytesRead) return '';
      offset += bytesRead;
    }
    const lines = buffer.toString('utf8').split('\n');
    // The bounded tail may start or end mid-record.
    if (start > 0 && start !== before?.size) lines.shift();
    lines.pop();
    const earliest = Math.floor(Number(submittedAt || 0) / 1000) * 1000 - 2000;
    const expected = String(prompt || '').trim();
    let matched = false;
    let finalReply = '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch {
        matched = false;
        finalReply = '';
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      const rowType = String(row.type || '').toUpperCase();
      if (rowType === 'USER_INPUT') {
        const input = String(row.content || '').trim();
        const extracted = [...input.matchAll(/<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/g)].at(-1)?.[1]?.trim();
        const createdMs = Date.parse(row.created_at);
        const timeOk = !Number.isFinite(createdMs) || createdMs >= earliest;
        matched = timeOk && (input === expected || extracted === expected);
        finalReply = '';
        continue;
      }
      if (!matched) continue;
      if (rowType === 'PLANNER_RESPONSE') {
        const statusOk = row.status === undefined || row.status === null || String(row.status).toUpperCase() === 'DONE';
        const noTools = !Array.isArray(row.tool_calls) || row.tool_calls.length === 0;
        const hasText = typeof row.content === 'string' && Boolean(row.content.trim());
        const notTruncated = !Array.isArray(row.truncated_fields) || !row.truncated_fields.includes('content');
        finalReply = (statusOk && noTools && hasText && notTruncated) ? row.content : '';
      } else if (rowType === 'GENERIC' || rowType === 'ERROR_MESSAGE') {
        finalReply = '';
      }
    }
    return finalReply;
  } finally {
    await handle.close();
  }
}

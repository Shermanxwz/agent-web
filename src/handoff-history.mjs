import {
  MAX_COMPACT_SUMMARY_CHARS, buildCompactedContextSummary, extractTurnConversationSummary, extractUserItemText,
  formatTurnSummaryBlock, unfinished,
} from './handoff-context.mjs';

export const turnKey = turn => String(turn?.turnId || turn?.id || '');
const compactLimits = { userLimit: 220, agentLimit: 320, toolLimit: 160 };
const MAX_RECENT_CHARS = 12_000;

function unavailable(cause) {
  return Object.assign(new Error('会话交接历史不完整，请重试。未推进同步位置。'), {
    code: 'EXTERNAL_CONTEXT_UNAVAILABLE', status: 503, cause,
  });
}

function itemType(item) {
  const type = item?.type;
  return typeof type === 'string' && type ? type[0].toLowerCase() + type.slice(1) : '';
}

// Keep paths, tool names and exit status. Never retain command output, diffs,
// reasoning, media bytes or tool inputs in the handoff projection.
function project(item) {
  const { id, status } = item;
  const type = itemType(item);
  switch (type) {
    case 'userMessage':
      return { type, id, text: item.text, content: (item.content || []).flatMap(p => {
        const text = typeof p === 'string' ? p : p?.text || p?.input_text || p?.output_text;
        return text ? [text] : [];
      }) };
    case 'agentMessage':
    case 'plan':
      return { type, id, phase: item.phase, text: item.text, media: Array.isArray(item.media) ? item.media.map(m => ({ url: m?.url })) : [], links: Array.isArray(item.links) ? item.links.map(l => ({ url: l?.url })) : [] };
    case 'commandExecution':
      return { type, id, status, command: item.command, exitCode: item.exitCode };
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return { type, id, status, server: item.server, tool: item.tool, error: Boolean(item.error) };
    case 'webSearch':
      return { type, id, status };
    case 'subAgentActivity':
      return { type, id, kind: item.kind };
    case 'fileChange':
      return { type, id, status, changes: (item.changes || []).map(c => ({ path: c.path, kind: c.kind })) };
    default:
      return null;
  }
}

function appendItems(items, rows, turnId, textOnly = false) {
  for (const row of rows) {
    const item = row?.item ?? row;
    const type = itemType(item);
    if (!type || (row.turnId && row.turnId !== turnId)) throw new Error('Unexpected native turn item');
    if (textOnly && type !== 'userMessage' && type !== 'agentMessage') continue;
    const projected = textOnly && type === 'agentMessage'
      ? { type, id: item.id, phase: item.phase, text: item.text }
      : project(item);
    if (projected) items.push(projected);
  }
}

function validateTurn(turn, items) {
  const original = (turn.items || []).map(row => row?.item ?? row);
  const users = original.filter(i => itemType(i) === 'userMessage');
  const restored = items.filter(i => i.type === 'userMessage');
  if (users.length > restored.length
    || users.filter(extractUserItemText).length > restored.filter(extractUserItemText).length) {
    throw new Error('Missing original user message in native history');
  }
  const isFinal = i => itemType(i) === 'agentMessage' && i.phase === 'final_answer';
  const final = original.findLast(isFinal);
  if (final && !items.some(i => isFinal(i) && (!final.text?.trim() || i.text?.trim()))) {
    throw new Error('Missing final answer in native history');
  }
  return { ...turn, items, itemsView: 'handoff' };
}

function checkCursor(page, seen) {
  const cursor = page.nextCursor;
  if (cursor) {
    const key = JSON.stringify(cursor);
    if (seen.has(key) || !page.data.length) throw new Error('Native history cursor did not advance');
    seen.add(key);
  }
  return cursor;
}

const unsupported = error => Number(error?.rpc?.code ?? error?.code) === -32601;

async function readItemPages(codex, threadId, turnId) {
  const items = [], seen = new Set();
  let cursor;
  do {
    let page;
    try {
      page = await codex.request('thread/items/list', {
        threadId, turnId, sortDirection: 'asc', limit: 64, ...(cursor ? { cursor } : {}),
      });
    } catch (error) {
      if (!cursor && unsupported(error)) return null;
      throw error;
    }
    if (!Array.isArray(page?.data)) throw new Error('Missing native item page');
    appendItems(items, page.data, turnId);
    cursor = checkCursor(page, seen);
  } while (cursor);
  return items;
}

async function readFullTurns(codex, threadId) {
  const result = await codex.request('thread/read', { threadId, includeTurns: true });
  const thread = result?.thread || result;
  if ((thread?.id && thread.id !== (codex.nativeThreadId || threadId)) || !Array.isArray(thread?.turns)) {
    throw new Error('Unexpected native history snapshot');
  }
  return thread.turns;
}

function projectFullTurn(turn, full, textOnly = false) {
  if (!Array.isArray(full?.items) || (full.itemsView && full.itemsView !== 'full')
    || (full.status && turn.status && full.status !== turn.status)) {
    throw new Error('Missing or incomplete native turn');
  }
  const items = [];
  appendItems(items, full.items, turnKey(turn), textOnly);
  return validateTurn(turn, items);
}

// Unlike a model handoff, a rollover deletes the source. Summary pages omit
// mid-turn user messages. Verify each page against the preflight index, and
// retain only dialogue outside the recent window. Never buffer all tool output.
export async function readRolloverTurns(codex, threadId, nativeTurns, recent) {
  const recovered = new Map();
  if (!nativeTurns.length) return recovered;
  try {
    const remaining = new Map(nativeTurns.map(turn => [turnKey(turn), turn]));
    if (remaining.has('') || remaining.size !== nativeTurns.length) throw new Error('Ambiguous native turn index');
    const seen = new Set();
    let cursor;
    do {
      let page;
      const limit = Math.min(6, remaining.size);
      try {
        page = await codex.request('thread/turns/list', {
          threadId, sortDirection: 'desc', itemsView: 'full', limit, ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        if (cursor || !unsupported(error)) throw error;
        page = { data: await readFullTurns(codex, threadId) };
      }
      if (!Array.isArray(page?.data)) throw new Error('Invalid native turn page');
      for (const full of page.data) {
        const id = turnKey(full), turn = remaining.get(id);
        if (!turn) throw new Error('Unexpected or duplicate native turn');
        recovered.set(turn, projectFullTurn(turn, full, !recent.has(turn)));
        remaining.delete(id);
      }
      cursor = checkCursor(page, seen);
      if (cursor && !remaining.size) throw new Error('Native history changed during rollover');
    } while (cursor);
    if (remaining.size) throw new Error('Incomplete native turn window');
    return recovered;
  } catch (cause) {
    throw unavailable(cause);
  }
}

// Cache at most one fallback snapshot per delivery, never across threads or
// requests. A malformed/partial page remains a hard failure.
export function createHandoffReader(codex, threadId) {
  let fullTurns;
  return async turn => {
    if (!codex || !['summary', 'notloaded'].includes(String(turn.itemsView || '').toLowerCase())) return turn;
    const turnId = turnKey(turn);
    try {
      if (!turnId) throw new Error('Missing native turn ID');
      if (!fullTurns) {
        const items = await readItemPages(codex, threadId, turnId);
        if (items) return validateTurn(turn, items);
      }
      fullTurns ??= readFullTurns(codex, threadId);
      const matches = (await fullTurns).filter(row => turnKey(row) === turnId);
      if (matches.length !== 1) throw new Error('Missing or duplicate native turn');
      return projectFullTurn(turn, matches[0]);
    } catch (cause) {
      throw unavailable(cause);
    }
  };
}

export function readHandoffTurn(codex, threadId, turn) {
  return createHandoffReader(codex, threadId)(turn);
}

function timeOf(turn) {
  const ts = Number(turn?.startedAt || turn?.completedAt || 0);
  return ts > 1e12 ? ts / 1000 : ts;
}

export function archivedTurns(archive, threadId, ledger, { includeUncounted = false } = {}) {
  const expected = ledger.coldTurnCount || 0;
  if (!expected && !includeUncounted) return [];
  try {
    const hot = new Set(ledger.externalTurns.map(turnKey));
    const rows = archive.listMetadata(threadId).filter(row => !hot.has(row.id));
    if (expected && rows.length !== expected) throw new Error('Incomplete cold turn index');
    return rows;
  } catch (cause) {
    throw unavailable(cause);
  }
}

// Rollover must also preserve legacy rows without a ledger count. Resolve
// every payload strictly before writing a receipt or deleting the source.
export function readRolloverExternalTurns(archive, threadId, ledger) {
  const cold = archivedTurns(archive, threadId, ledger, { includeUncounted: true });
  return [...cold.map(turn => readEntry({ archived: true, turn, id: turn.id })), ...ledger.externalTurns];
}

// A checkpoint tracks each source independently. A count is retained for old
// ledgers, but equal timestamps and cold tiering cannot move an acknowledged ID.
export function selectHistory({
  officialTurns = [], externalTurns = [], cold = [], engine = '', resolveEngine,
  position, syncedCount = 0, resumed = false, skipTurnId = '',
}) {
  const external = [...cold, ...externalTurns].map((turn, index) => ({
    turn, id: turnKey(turn), index, native: false, archived: index < cold.length,
    source: resolveEngine(turn),
  }));
  const externalIds = new Set(external.map(row => row.id).filter(Boolean));
  const native = officialTurns.filter(turn => turn && !externalIds.has(turnKey(turn))
    && !(external.length && !turn.items?.length && /^Error running remote compact task:/i.test(turn.error?.message || '')))
    .map((turn, index) => ({ turn, id: turnKey(turn), index, native: true, source: 'codex' }));
  // Legacy counts were taken before a new native turn arrived. If the
  // boundary is tied, prefer the turn known to the resumed engine. Keep the
  // relative order inside each source stable.
  const knownTimes = new Set(resumed && !position
    ? external.filter(row => row.source === engine).map(row => timeOf(row.turn)) : []);
  const sorted = [...native, ...external].sort((a, b) => {
    const ta = timeOf(a.turn), tb = timeOf(b.turn);
    if (ta && tb && ta !== tb) return ta - tb;
    if (ta && ta === tb && knownTimes.has(ta)) return Number(a.native) - Number(b.native);
    return 0;
  });
  const after = (rows, id) => id ? rows.findIndex(row => row.id === id) + 1 : 0;
  const offsets = position ? {
    native: after(native, position.nativeId), external: after(external, position.externalId),
  } : null;
  // Some older native transcripts contain a stranded inProgress turn in
  // the middle. Track these IDs without blocking later successful deliveries.
  const deferred = new Set(position?.pendingIds || []);
  const newRows = offsets
    ? sorted.filter(row => deferred.has(row.id) || row.index >= (row.native ? offsets.native : offsets.external))
    : sorted.slice(Math.max(0, syncedCount));
  const waiting = newRows.filter(row => unfinished(row.turn));
  const entries = newRows.filter(row => !unfinished(row.turn) && !row.turn.isAuthFlowTurn && !row.turn.isLocalOnly
    && !(skipTurnId && row.id === skipTurnId) && !((resumed || row.turn.handoffNotAccepted) && row.source === engine));
  const nextPosition = {
    nativeId: native.at(-1)?.id || '',
    externalId: external.at(-1)?.id || '',
  };
  if (waiting.length) nextPosition.pendingIds = waiting.map(row => row.id).filter(Boolean);
  return {
    entries, total: sorted.length, position: nextPosition,
    syncedThrough: waiting.length ? sorted.indexOf(waiting[0]) : sorted.length,
    hasUnfinished: waiting.length > 0,
    latestUnfinished: unfinished(sorted.at(-1)?.turn),
  };
}

function readEntry(row) {
  if (!row.archived) return row.turn;
  try {
    const turn = row.turn.source;
    if (!turn || turnKey(turn) !== row.id) throw new Error('Missing cold payload');
    return turn;
  } catch (cause) {
    throw unavailable(cause);
  }
}

// Work backwards. A long thread only needs the newest rows that actually fit
// in the detailed part and the older digest, regardless of archive size.
class SummaryBuffer {
  constructor(compact) {
    this.compact = compact;
    this.recent = [];
    this.older = [];
    this.chars = 0;
    this.olderChars = 0;
  }

  prepend(turn, native) {
    if (turn.isAuthFlowTurn || turn.isLocalOnly) return true;
    const model = turn.model || (native ? 'OpenAI GPT' : 'external-agent');
    if (!this.compact && this.recent.length < 10 && !this.older.length) {
      const summary = extractTurnConversationSummary(turn);
      const block = formatTurnSummaryBlock(summary, model);
      const size = block.length + (this.recent.length ? 2 : 0);
      if (this.chars + size <= MAX_RECENT_CHARS) {
        if (!this.recent.length && summary.agentText.includes('…')
          && turn.items?.some(row => (row?.item || row)?.phase === 'final_answer')) {
          this.latest = { turn, model, length: summary.agentText.length };
        }
        this.recent.unshift(block);
        this.chars += size;
        return true;
      }
    }
    const row = { ...extractTurnConversationSummary(turn, compactLimits), model };
    const line = buildCompactedContextSummary([row]);
    if (line) {
      this.older.unshift(row);
      this.olderChars += line.length + 1;
    }
    return this.olderChars <= MAX_COMPACT_SUMMARY_CHARS;
  }

  blocks() {
    // Fit the usual ten detailed exchanges first. Only the newest final
    // answer may use spare space, without displacing any earlier exchange.
    const spare = MAX_RECENT_CHARS - this.chars;
    if (this.latest && spare > 0) {
      const { turn, model, length } = this.latest;
      const summary = extractTurnConversationSummary(turn, { agentLimit: length + spare });
      const expanded = formatTurnSummaryBlock(summary, model);
      const extra = expanded.length - this.recent.at(-1).length;
      if (extra > 0 && extra <= spare) this.recent[this.recent.length - 1] = expanded;
    }
    const digest = buildCompactedContextSummary(this.older);
    return digest ? [`[较早未同步跨模型轮次精简摘要：\n${digest}]`, ...this.recent] : this.recent;
  }
}

export function summarizeReadyHistory(entries) {
  const buffer = new SummaryBuffer(false);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (!buffer.prepend(readEntry(entries[i]), entries[i].native)) break;
  }
  return buffer.blocks();
}

export async function summarizeHistory(entries, codex, threadId, { compact = false, previous = '' } = {}) {
  const buffer = new SummaryBuffer(compact);
  const readNative = createHandoffReader(codex, threadId);
  for (let i = entries.length - 1; i >= 0; i--) {
    const row = entries[i];
    const turn = row.native ? await readNative(row.turn) : readEntry(row);
    if (!buffer.prepend(turn, row.native)) break;
  }
  return compact ? buildCompactedContextSummary(buffer.older, previous) : buffer.blocks();
}

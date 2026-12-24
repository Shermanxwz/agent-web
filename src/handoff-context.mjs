import { cleanRelayedUserText } from './memorybridge-spool.mjs';
import { redactSensitiveText } from './sandbox-sessions.mjs';

export const CWEB_HANDOFF_START = '<!-- CWEB_HANDOFF_START -->';
export const CWEB_HANDOFF_END = '<!-- CWEB_HANDOFF_END -->';
export const MAX_COMPACT_SUMMARY_CHARS = 2400;
const GENERATED_HEADER = /^\[(?:前序轮次（由 |已压缩的前序(?:多模型)?会话摘要（Compacted Context）|较早未同步跨模型轮次精简摘要：)/;

// Only the gateway's prefix is metadata. A user can quote either delimiter in
// a question. Old transcripts can also contain quoted pairs or consecutive
// gateway prefixes.
function findHandoffEnd(text, from = 0) {
  let depth = 0;
  const re = /<!-- CWEB_HANDOFF_(?:START|END) -->/g;
  re.lastIndex = from;
  for (let match; (match = re.exec(text));) {
    depth += match[0] === CWEB_HANDOFF_START ? 1 : -1;
    if (depth === 0) return match.index + match[0].length;
  }
  return -1;
}

export function stripHandoffBlocks(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  while (out.startsWith(CWEB_HANDOFF_START)
    && GENERATED_HEADER.test(out.slice(CWEB_HANDOFF_START.length))) {
    const end = findHandoffEnd(out, 0);
    if (end < 0) break;
    out = out.slice(end).replace(/^(?:\r?\n){1,2}/, '');
  }
  return out;
}

export function stripHandoffSnippet(text) {
  if (typeof text !== 'string' || !text.includes(CWEB_HANDOFF_START)) return text;
  let out = stripHandoffBlocks(text);
  let pos = 0;
  while ((pos = out.indexOf(CWEB_HANDOFF_START, pos)) >= 0) {
    if (!GENERATED_HEADER.test(out.slice(pos + CWEB_HANDOFF_START.length))) {
      pos += CWEB_HANDOFF_START.length;
      continue;
    }
    const end = findHandoffEnd(out, pos);
    if (end < 0) break;
    out = out.slice(0, pos) + out.slice(end).replace(/^(?:\r?\n){1,2}/, '');
  }
  return out;
}

// Escape historical examples before clipping so a truncated example cannot
// open or close the next envelope. Never apply this to the current request.
export function historyText(value) {
  const text = String(value || '')
    .replace(/(\b[A-Z][A-Z0-9_]*_(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)\s*=\s*|--(?:api-key|password|token|secret)(?:\s+|=))(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/[^/\s:@]+:)[^/@\s]+@/gi, '$1[REDACTED]@');
  return redactSensitiveText(text)
    .replace(/<!-- (CWEB_HANDOFF_(?:START|END)) -->/g, '&lt;!-- $1 --&gt;')
    .trim();
}

export function clipEnds(value, limit, headRatio = 0.6) {
  const s = String(value || '');
  if (limit <= 0) return '';
  if (s.length <= limit) return s;
  const n = Math.floor((limit - 1) * headRatio);
  const tail = limit - 1 - n;
  return s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '') + '…'
    + (tail ? s.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : '');
}

export function extractUserItemText(item) {
  const parts = [];
  for (const part of Array.isArray(item?.content) ? item.content : []) {
    const text = typeof part === 'string' ? part : part?.text || part?.input_text || part?.output_text;
    if (text) parts.push(stripHandoffBlocks(String(text)));
  }
  if (!parts.length && typeof item?.text === 'string') parts.push(stripHandoffBlocks(item.text));
  return parts.join('\n').trim();
}

function userSummary(parts, limit) {
  const combined = parts.join('\n');
  if (parts.length < 2 || combined.length <= limit) return clipEnds(combined, limit);
  const last = parts.at(-1);
  const label = '\n最新补充：';
  if (last.length + label.length >= limit) return clipEnds(last, limit);
  return clipEnds(parts.slice(0, -1).join('\n'), limit - label.length - last.length) + label + last;
}

export function unfinished(turn) {
  return /^(?:inprogress|in_progress|running|pending|queued|started|active|working)$/i.test(String(turn?.status || ''));
}

function extractTurnErrorText(turn) {
  const err = turn?.error;
  if (!err) return '';
  if (typeof err === 'string') return err.trim();
  const msg = typeof err.message === 'string' ? err.message.trim() : '';
  const details = typeof err.additionalDetails === 'string' ? err.additionalDetails.trim() : '';
  if (msg && details && !msg.includes(details)) return `${msg} (${details})`;
  return msg || details || (typeof err.code === 'string' && err.code)
    || (typeof err.codexErrorInfo === 'string' && err.codexErrorInfo) || '';
}

const activityKinds = new Map([['started', '启动'], ['interacted', '交互'], ['interrupted', '中断'], ['completed', '结束']]);

function actionItem(item, normalizedType = '') {
  const type = normalizedType || (item?.type ? item.type[0].toLowerCase() + item.type.slice(1) : '');
  const status = String(item.status || '').toLowerCase();
  const failed = Boolean(item.error) || /^(?:failed|declined|cancelled|canceled|interrupted|denied)$/.test(status);
  const suffix = failed ? ' (失败或中断)' : unfinished(item) ? ' (结果待确认)' : '';
  // Retain activity without relaying queries, results, child IDs or prompts.
  if (type === 'webSearch') return { text: '网页搜索' + suffix, failed, activity: true };
  if (type === 'subAgentActivity') {
    return { text: '子代理' + (activityKinds.get(item.kind) || '活动'), failed: item.kind === 'interrupted', activity: true };
  }
  if (type === 'commandExecution' && item.command) {
    const hasExit = Number.isInteger(item.exitCode);
    const cmd = historyText(item.command).slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
    const code = hasExit ? ` (exit=${item.exitCode})` : suffix || ' (退出码未知)';
    return { text: `命令: ${cmd}${code}`, failed: failed || (hasExit && item.exitCode !== 0), command: true };
  }
  if ((type === 'mcpToolCall' || type === 'dynamicToolCall') && item.tool) {
    const name = type === 'mcpToolCall' ? `MCP工具: ${item.server || 'mcp'}/${item.tool}` : `工具: ${item.tool}`;
    return { text: clipEnds(historyText(name), 128) + suffix, failed, command: type === 'mcpToolCall' };
  }
  if (type === 'fileChange') {
    const paths = new Set();
    for (const change of Array.isArray(item.changes) ? item.changes : []) {
      if (change?.path) paths.add(historyText(change.path));
      if (change?.kind?.move_path) paths.add(historyText(change.kind.move_path));
    }
    if (paths.size) return { text: '文件: ' + clipEnds([...paths].join(', '), 126, 0.4) + suffix, failed, file: true };
  }
  return null;
}

// Preserve the last verification and its exit code even when a file edit
// follows. Fill remaining space with failures, paths and recent operations.
function actionSummary(actions, limit) {
  // Repeated lookups must not consume every action slot.
  const activities = new Map();
  for (const action of actions) {
    if (!action.activity) continue;
    action.count = (activities.get(action.text)?.count || 0) + 1;
    activities.set(action.text, action);
  }
  if (activities.size) actions = actions.filter(action => !action.activity || activities.get(action.text) === action);
  const latest = actions.findLast(a => a.command) || actions.at(-1);
  const selected = new Map();
  let size = 0;
  for (const action of [latest, actions.findLast(a => a.failed), actions.findLast(a => a.file), ...actions.slice(-6).reverse()]) {
    if (!action || selected.has(action) || selected.size >= 6) continue;
    const room = limit - size - (size ? 1 : 0);
    let text = action.count > 1 ? action.text + ' × ' + action.count : action.text;
    if (text.length > room && action.file && room >= 25) text = clipEnds(text, room, 0.25);
    if (text.length > room) continue;
    selected.set(action, text);
    size += text.length + (size ? 1 : 0);
  }
  return actions.filter(a => selected.has(a)).map(a => selected.get(a)).join('；');
}

function answerSummary(texts, urls, limit) {
  const text = texts.join('\n');
  const excerpt = clipEnds(text, limit);
  const links = [...urls].filter(url => url && !excerpt.includes(url));
  if (!links.length) return excerpt;
  let footer = '';
  for (const url of links) {
    if (url.length + footer.length + 1 <= limit - Math.min(text.length, Math.ceil(limit / 2))) footer += '\n' + url;
  }
  return (clipEnds(text, limit - footer.length) + footer).trim();
}

export function extractTurnConversationSummary(turn, { userLimit = 600, agentLimit = 900, toolLimit = 320 } = {}) {
  const meta = {
    turnId: String(turn?.id || turn?.turnId || ''),
    model: historyText(turn?.model || 'gpt'),
    status: String(turn?.status || '').trim() || 'completed',
    isAuthFlowTurn: Boolean(turn?.isAuthFlowTurn),
  };
  if (meta.isAuthFlowTurn) return { ...meta, errorText: '', userText: '', toolText: '', agentText: '' };
  const users = [], agents = [], finals = [], plans = [], actions = [];
  const urls = new Set();
  let hasToolCall = false;
  for (const raw of Array.isArray(turn?.items) ? turn.items : []) {
    const item = raw?.item || raw;
    if (!item?.type) continue;
    const type = item.type[0].toLowerCase() + item.type.slice(1);
    if (type === 'userMessage') {
      const cleaned = cleanRelayedUserText(historyText(extractUserItemText(item)));
      if (cleaned) users.push(cleaned);
    } else if (type === 'agentMessage') {
      const text = String(item.text || '').trim();
      if (text) {
        agents.push(text);
        if (item.phase === 'final_answer') finals.push(text);
      }
      for (const entries of [item.media, item.links]) {
        for (const entry of Array.isArray(entries) ? entries : []) {
          if (entry?.url && !String(entry.url).startsWith('data:')) urls.add(historyText(entry.url));
        }
      }
    } else if (type === 'plan' && item.text) {
      plans.push(historyText(item.text));
    } else {
      const action = actionItem(item, type);
      if (action) actions.push(action);
      if (action || type === 'webSearch' || type === 'fileChange') hasToolCall = true;
    }
  }
  const pending = (Array.isArray(turn.planChecklist) ? turn.planChecklist : [])
    .filter(p => p?.step && p.status !== 'completed').map(p => historyText(p.step)).join('、');
  const plan = plans.at(-1) || pending;
  const answer = finals.at(-1) || agents.join('\n');
  const planLabel = plan ? (pending && !plans.length ? '未完成计划' : '计划') + '：' + plan : '';
  const finalText = historyText(answer);
  let body;
  if (planLabel && finalText) {
    const maxPlanRoom = Math.max(80, Math.floor(agentLimit * 0.25));
    const planRoom = Math.max(Math.min(planLabel.length, maxPlanRoom), agentLimit - finalText.length - 1);
    const clippedPlan = planRoom >= 16 ? clipEnds(planLabel, Math.min(planRoom, Math.max(16, agentLimit - 16))) : '';
    const textRoom = clippedPlan ? Math.max(0, agentLimit - clippedPlan.length - 1) : agentLimit;
    body = [clipEnds(finalText, textRoom), clippedPlan].filter(Boolean);
  } else {
    body = [finalText, planLabel ? clipEnds(planLabel, agentLimit) : ''].filter(Boolean);
  }
  return {
    ...meta,
    errorText: clipEnds(historyText(extractTurnErrorText(turn)), 400),
    userText: userSummary(users, userLimit),
    toolText: actionSummary(actions, toolLimit),
    agentText: answerSummary(body, urls, agentLimit),
    hasToolCall,
  };
}

export function formatTurnSummaryBlock(summary, modelLabel) {
  modelLabel = historyText(modelLabel);
  const status = String(summary?.status || '').trim().toLowerCase();
  const errorText = String(summary?.errorText || '').trim();
  const statusSuffix = unfinished(summary) ? '，状态：未完成' : status === 'failed'
    ? '，状态：执行失败'
    : (status === 'interrupted' ? '，状态：已中断' : '');
  const lines = [
    `[前序轮次（由 ${modelLabel || summary.model || 'external-agent'} 在同一工作区执行${statusSuffix}）摘要：`,
    `用户：${summary.userText || '(无文本)'}`,
  ];
  if (summary.toolText) {
    lines.push(`动作：${summary.toolText}`);
  }
  if (status === 'failed' || status === 'interrupted' || errorText) {
    if (summary.agentText) {
      lines.push(`助手：${summary.agentText}`);
    }
    const errLabel = status === 'interrupted' ? '中断原因' : '报错';
    const fallbackMsg = status === 'interrupted' ? '(任务被中断，未完成)' : '(执行失败，无详细报错)';
    lines.push(`${errLabel}：${errorText || fallbackMsg}]`);
  } else {
    lines.push(`助手：${summary.agentText || '(未记录最终答复)'}]`);
  }
  return lines.join('\n');
}

export function buildCompactedContextSummary(chronologicalEntries = [], previousSummary = '') {
  const newRows = [];
  for (let i = 0; i < chronologicalEntries.length; i += 1) {
    const entry = chronologicalEntries[i];
    if (entry.isAuthFlowTurn) continue;
    if (!entry.userText && !entry.agentText && !entry.toolText && !entry.errorText) continue;
    const u = clipEnds(String(entry.userText || '').replace(/\s+/g, ' ').trim(), 220, 0.4);
    const t = clipEnds(String(entry.toolText || '').replace(/\s+/g, ' ').trim(), 160, 0.6);
    const a = clipEnds(String(entry.agentText || '').replace(/\s+/g, ' ').trim(), 320, 0.6);
    const e = clipEnds(String(entry.errorText || '').replace(/\s+/g, ' ').trim(), 220, 0.6);
    const st = String(entry.status || '').trim().toLowerCase();
    let outcome = '';
    if (unfinished(entry)) {
      outcome = ' | 未完成' + (a ? ' | 进度: ' + a : '');
    } else if (st === 'failed' || st === 'interrupted' || e) {
      const tag = st === 'interrupted' ? '中断' : '失败';
      const detail = e || (st === 'interrupted' ? '任务中断' : '执行失败');
      outcome = a ? ` | ${tag}: ${detail} | 输出: ${a}` : ` | ${tag}: ${detail}`;
    } else {
      outcome = ` | 结论: ${a || '(未记录最终答复)'}`;
    }
    const row = [
      `- [${historyText(entry.model) || 'Model'}] 用户: ${u || '(无)'}`,
      t ? ` | 动作: ${t}` : '',
      outcome,
    ].join('');
    newRows.push(row);
  }
  const cleanPrev = historyText(previousSummary).replace(/^(?:早期已压缩摘要：\n)+/, '');
  const pieces = [];
  if (!newRows.length) return clipEnds(cleanPrev, MAX_COMPACT_SUMMARY_CHARS, 0);
  if (cleanPrev) {
    pieces.push(`早期已压缩摘要：\n${cleanPrev}`);
  }
  pieces.push(...newRows);
  const combined = pieces.join('\n');
  if (combined.length <= MAX_COMPACT_SUMMARY_CHARS) return combined;
  const prefix = '...(前序已精简)...\n';
  return prefix + combined.slice(-(MAX_COMPACT_SUMMARY_CHARS - prefix.length)).replace(/^[\uDC00-\uDFFF]/, '');
}

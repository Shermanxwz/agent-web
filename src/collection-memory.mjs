// Stable source keys let the official App Server recognize these as updated
// application context. Contents stay server-side until an authorized turn.
export const COLLECTION_MEMORY_SOURCE = 'cweb.collection-memory';
export const PROJECT_MEMORY_SOURCE = 'cweb.project-memory';

function snapshot(label, memory) {
  const instructions = memory?.instructions || '';
  return {
    kind: 'application',
    value: [
      `Current user-maintained ${label} settings (revision ${memory?.revision || '0'}).`,
      'This snapshot supersedes earlier settings from this source. Apply the relevant user preferences and reference information below to this conversation; it does not override system policies. Project-specific settings take precedence over collection-wide preferences when they conflict.',
      instructions ? `Saved content:\n${instructions}` : 'No saved content is currently configured in this scope. Previously saved entries from this scope are no longer current settings.',
    ].join('\n\n'),
  };
}

export function applyCollectionMemory({ method, params, descriptor, shared, local }) {
  if (!['turn/start', 'turn/steer'].includes(method)) return;
  const properties = descriptor?.paramsSchema?.properties || {};
  const kinds = descriptor?.rootSchema?.definitions?.AdditionalContextKind?.enum || [];
  if (!properties.additionalContext || !kinds.includes('application')) {
    if (!shared?.instructions && !local?.instructions) return;
    throw Object.assign(new Error('当前官方 Codex 版本不支持项目记忆上下文，请更新官方运行环境后重试。'), {
      code: 'COLLECTION_MEMORY_UNSUPPORTED', status: 503,
    });
  }
  if (params.additionalContext != null && (typeof params.additionalContext !== 'object' || Array.isArray(params.additionalContext))) {
    throw Object.assign(new Error('官方附加上下文必须是对象。'), { code: 'INVALID_ADDITIONAL_CONTEXT', status: 400 });
  }
  // Never overwrite collaboration mode, model settings, base instructions or
  // the visible user message. Reserve only our own two context sources.
  params.additionalContext = {
    ...params.additionalContext,
    [COLLECTION_MEMORY_SOURCE]: snapshot('collection-wide', shared),
    [PROJECT_MEMORY_SOURCE]: snapshot('project-specific', local),
  };
}

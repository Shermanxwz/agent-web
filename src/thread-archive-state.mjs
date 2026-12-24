import { CodexRpcError } from './codex-client.mjs';

export function isArchivedThreadRejection(error) {
  return error instanceof CodexRpcError && /\b(?:session|thread)\s+[\w-]+\s+is archived\b/i.test(String(error.rpc?.message || error.message || ''));
}

// Current native Thread replies omit `archived`, but expose the canonical
// rollout path. Prefer explicit metadata when available; do not read SQLite
// or assume an unknown/remote path means an active conversation.
export function nativeThreadArchived(thread) {
  if (typeof thread?.archived === 'boolean') return thread.archived;
  const file = String(thread?.path || '').replaceAll('\\', '/');
  if (/\/archived_sessions\/rollout-[^/]+\.jsonl$/.test(file)) return true;
  if (/\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/.test(file)) return false;
  return null;
}

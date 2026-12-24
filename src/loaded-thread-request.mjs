import { CodexRpcError } from './codex-client.mjs';
import { recoverSharedMcpThread } from './shared-mcp.mjs';

const recoveryMethods = new Set([
  'turn/start', 'turn/steer', 'turn/interrupt', 'thread/settings/update',
  'thread/read', 'thread/turns/list', 'thread/items/list', 'thread/searchOccurrences',
]);
const unavailableMethods = new Set([
  ...recoveryMethods, 'thread/resume',
]);

function isNativeUnloadedThread(error, threadId) {
  return Boolean(threadId && error instanceof CodexRpcError && error.rpc?.code === -32600
    && error.message === 'thread not found: ' + threadId);
}

export function isNativeThreadUnavailable(error, threadId) {
  return isNativeUnloadedThread(error, threadId) || Boolean(threadId
    && error instanceof CodexRpcError && error.rpc?.code === -32600
    && error.message === 'no rollout found for thread id ' + threadId);
}

// A definite, thread-specific native rejection only. Never translate a timeout,
// permission error, foreign id, or missing turn into a lost-thread response.
export function missingThreadResponse(method, error, threadId, nativeThreadId = threadId) {
  if (!unavailableMethods.has(method) || !threadId || !isNativeThreadUnavailable(error, nativeThreadId)) return null;
  return { error: 'THREAD_UNAVAILABLE', threadId,
    message: '此会话已无法恢复。请从侧栏切换到其他会话，或新建会话。' };
}

// Retry only a native rejection that proves the request was never accepted.
// Transport failures and timeouts must remain uncertain: resending could run
// the user's task twice. Recovery always keeps the same client and thread.
export async function requestLoadedThread(client, method, params, { resumeDescriptor, timeoutMs, signal, nativeThreadId = params?.threadId, resumeConfig = null, onResumedCold = null } = {}) {
  try {
    return await client.request(method, params, timeoutMs, signal);
  } catch (error) {
    if (!recoveryMethods.has(method) || !isNativeUnloadedThread(error, nativeThreadId)
      || (method === 'thread/read' && params.includeTurns !== true)
      || !resumeDescriptor || signal?.aborted) throw error;
    const config = typeof resumeConfig === 'function' ? resumeConfig(nativeThreadId) : resumeConfig;
    await recoverSharedMcpThread(client, nativeThreadId, resumeDescriptor, signal, { config, onResumedCold });
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    return client.request(method, params, timeoutMs, signal);
  }
}

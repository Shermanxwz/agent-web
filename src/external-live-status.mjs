// Codex also hosts the MCP connection for external engines. Native idle is
// not the execution state of the external turn that currently owns the thread.
export function withExternalLiveStatus(message, active) {
  if (message?.method !== 'thread/status/changed' || !active?.turnId) return message;
  return { ...message, params: { ...message.params, status: { type: 'active' }, activeTurnId: active.turnId, activeTurnStartedAt: active.snapshot?.startedAt ?? null } };
}

export function agyFailureMessage(previous = '', incoming = '', stderr = '') {
  const generic = value => !value || /^Antigravity (?:finished with [\w-]+|step error)$/i.test(value);
  if (!generic(incoming)) return incoming;
  if (!generic(previous)) return previous;
  // Startup auth/cache warnings do not establish the final failure. Only use
  // the terminal CLI diagnostic, never arbitrary stderr or command arguments.
  const matches = [...String(stderr).matchAll(/(?:run ended with error and no response|agent executor error):\s*([^\r\n]+)/g)];
  return matches.at(-1)?.[1]?.slice(0, 1500) || incoming || previous || 'Antigravity finished with error';
}

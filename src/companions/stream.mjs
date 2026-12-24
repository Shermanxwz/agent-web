export function companionFrame(event, previous = '') {
  const { type, run, message } = event;
  if ((type === 'status' || type === 'run_updated') && run) {
    return { kind: 'status', text: String(run.status_text || run.phase || run.step_detail || '') };
  }
  if (!message || !['reply', 'reply_chunk', 'assistant_message'].includes(type)) return null;
  const text = String(message.content ?? '');
  const final = type === 'assistant_message' ? message.final !== false
    : type === 'reply' && event.final !== false && !message.streaming;
  if (final) return { kind: 'final', text };
  return text.startsWith(previous)
    ? { kind: 'append', delta: text.slice(previous.length) }
    : { kind: 'replace', text };
}

// Keep the legacy full message for snapshot consumers and reconnects.
export function createCompanionStream() {
  const drafts = new Map();
  return (event, state) => {
    // The emitting turn and the thread's currently visible turn may differ.
    // Keep both identities: worker waiters consume the event itself.
    const tid = event.threadId || event.run?.thread_id || event.message?.thread_id;
    if (state && tid && ['status', 'run_updated'].includes(event.type) && event.run) {
      const current = state.runs[tid] || null;
      if (current !== event.run) event = { ...event, activeRun: current };
    }
    const key = event.message?.turn_id && event.message.thread_id + ':' + event.message.turn_id;
    if (event.type === 'turn_stopped' || event.type === 'turn_expired') drafts.delete(key);
    const frame = companionFrame(event, drafts.get(key) || '');
    if (!frame) return event;
    if (key && frame.kind !== 'status') {
      if (frame.kind === 'final') {
        drafts.delete(key);
        for (const id of event.message.covered_turn_ids || []) drafts.delete(event.message.thread_id + ':' + id);
      }
      else drafts.set(key, String(event.message.content ?? ''));
      if (drafts.size > 128) drafts.delete(drafts.keys().next().value);
    }
    return { ...event, stream: frame };
  };
}

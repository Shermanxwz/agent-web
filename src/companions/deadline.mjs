// Worker turns have a local waiter. Reset inactivity only for a changed
// observation, never for an SSE reconnect or an identical status heartbeat.
export function companionDeadline({ idleMs, manualMs, totalMs, onTimeout }) {
  const started = Date.now();
  const limit = Math.min(2_147_483_647, Math.max(1, totalMs));
  const holds = new Set();
  const recent = new Map();
  let last = started;
  let heldSince = 0;
  let timer;
  let closed = false;
  function arm() {
    if (closed) return;
    clearTimeout(timer);
    const manual = holds.size > 0;
    const endsAt = manual ? heldSince + manualMs : last + idleMs;
    const cutoff = Math.min(endsAt, started + limit);
    timer = setTimeout(() => {
      closed = true;
      const reason = cutoff === started + limit ? 'limit' : manual ? 'manual' : 'idle';
      onTimeout(reason, reason === 'limit' ? limit : manual ? manualMs : idleMs);
    }, Math.max(1, cutoff - Date.now()));
    timer.unref?.();
  }
  arm();
  return {
    observe(kind, value) {
      if (closed || !value || recent.get(kind) === value) return;
      recent.set(kind, value);
      last = Date.now();
      arm();
    },
    hold(id, waiting) {
      if (!id || closed || holds.has(id) === waiting) return;
      if (waiting) {
        if (!holds.size) heldSince = Date.now();
        holds.add(id);
      } else {
        holds.delete(id);
        if (!holds.size) last = Date.now();
      }
      arm();
    },
    close() { closed = true; clearTimeout(timer); },
  };
}

// Both the fast-path receipt and the schedule worker's restart recovery use
// the same terminal states. An actual final is the only success signal.
export function scheduleReceipt(spec, id, snapshot, started, now = Date.now()) {
  if (!id || (snapshot?.turn_id && snapshot.turn_id !== id)) return null;
  const status = snapshot?.status;
  const fail = message => ({ id, status: 'failed', error: { message } });
  if (status === 'completed' || status === 'interrupted') return { id, status };
  if (status === 'failed') return fail(snapshot.failure_reason || spec.defaultName + ' 报告执行失败');
  if (status === 'blocked' || status === 'no_subscription') return fail(spec.defaultName + ' 投递受阻，请检查通道连接。');
  if (status === 'timed_out' || status === 'unconfirmed') return fail(spec.defaultName + ' 回执已过期，执行结果未确认。');
  if (status === 'needs_approval' || ['waiting_human', 'waiting_input'].includes(snapshot?.run?.state || snapshot?.run?.status)) return null;
  const progress = Date.parse(snapshot?.progress?.last_progress_at || '');
  const last = Math.max(Number(started) || 0, Number.isFinite(progress) ? progress : 0);
  if (last && now - last > spec.timeoutMs) {
    return fail(spec.defaultName + ' 已有 ' + Math.round(spec.timeoutMs / 60_000) + ' 分钟未收到进展，执行结果未确认。');
  }
  return null;
}

export function observeScheduleReceipt(schedules, provider, event) {
  const { type, threadId, message, run } = event || {};
  if (!threadId || event.proactive || message?.proactive) return;
  const wire = provider + ':' + threadId;
  if (['turn_stopped', 'turn_expired'].includes(type) && message?.turn_id) {
    const stopped = type === 'turn_stopped' && message.turn_status === 'interrupted';
    schedules.observeTurn(wire, message.turn_id, stopped ? 'interrupted' : 'failed',
      stopped ? '已停止' : '回执已过期，执行结果未确认。');
  } else if (['status', 'run_updated'].includes(type) && run?.turn_id && (run.state || run.status) === 'error') {
    schedules.observeTurn(wire, run.turn_id, 'failed', run.status_text || run.phase || '伴侣报告执行失败');
  } else if (message?.turn_id && !message.streaming && message.final !== false &&
      (type === 'reply' && event.final || type === 'assistant_message' && message.final)) {
    schedules.observeTurn(wire, message.turn_id, 'completed', '');
  }
}

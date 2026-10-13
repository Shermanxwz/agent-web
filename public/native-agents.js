import { createOverlayFocus } from './overlay-focus.js';

export const WORKER_TERMINAL_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'interrupted', 'errored', 'shutdown', 'notfound',
]);

export function workerStatusKey(value) {
  return String(value?.type || value || '').toLowerCase().replace(/[\s_-]/g, '');
}

// These are the installed App Server's ThreadItem variants, not synthetic events.
export function nativeWorkerActivity(item, threadId) {
  if (!item?.id || !['collabAgentToolCall', 'subAgentActivity'].includes(item.type)) return null;
  const agents = Object.entries(item.agentsStates || {});
  const statuses = agents.map(([, agent]) => agent.status);
  const status = item.type === 'subAgentActivity'
    ? ({ started: 'running', interacted: 'running', interrupted: 'interrupted', completed: 'completed' }[item.kind] || 'unknown')
    : statuses.find(value => !WORKER_TERMINAL_STATUSES.has(workerStatusKey(value))) || statuses[0] || 'unknown';
  return {
    taskId: String(item.id), supervisorThreadId: String(threadId || ''), provenance: 'native',
    status, phase: item.tool || item.kind || '', model: { id: item.model || '' },
    reasoning: item.reasoningEffort || '', prompt: item.prompt || '',
    childThreadIds: item.receiverThreadIds || (item.agentThreadId ? [item.agentThreadId] : []),
    latestAction: { text: agents.map(([id, agent]) => `${id}: ${agent.status}`).join('\n') || item.agentPath || '' },
    result: { output: agents.map(([, agent]) => agent.message).filter(Boolean).join('\n\n') },
  };
}

export function workerActivityKey(task) {
  return JSON.stringify([task?.supervisorThreadId || '', 'native', task?.taskId || '']);
}

// History items describe a tool call at that time; a child read describes its
// current turn. Keep the latter until a real child lifecycle event supersedes it.
export function createNativeWorkerSnapshotStore() {
  const snapshots = new Map(), children = new Map(), reads = new Map();
  let serial = 0;
  const childKey = task => JSON.stringify([task.supervisorThreadId, task.childThreadIds?.[0]]);
  const key = task => task?.provenance === 'native' && task.childThreadIds?.length === 1
    ? JSON.stringify([task.supervisorThreadId, task.taskId, task.childThreadIds[0]]) : '';
  const statusKey = value => ['running', 'inprogress'].includes(workerStatusKey(value)) ? 'running' : workerStatusKey(value);
  const trim = map => { while (map.size > 160) map.delete(map.keys().next().value); };
  function resolve(task) {
    if(!key(task))return task;
    const cached=snapshots.get(key(task));if(cached)return {...task,...cached.value};
    const child=children.get(childKey(task));
    return child?{...task,status:child.status,nativeSnapshotTurnId:child.turnId,nativeTurnId:workerTaskTerminal(child)?null:child.turnId||null,...(child.output?{result:{output:child.output}}:{})}:task;
  }
  function begin(task) {
    const token = { key: key(task), revision: children.get(childKey(task))?.revision || 0, serial: ++serial };
    reads.set(token.key, token); trim(reads); return token;
  }
  function save(task, token) {
    const id = key(task), child = childKey(task);
    if (!id || reads.get(id) !== token || (children.get(child)?.revision || 0) !== token.revision) return null;
    const value = { status: task.status, nativeTurnId: task.nativeTurnId, nativeSnapshotTurnId: task.nativeSnapshotTurnId,
      latestAction: task.latestAction, result: task.result };
    snapshots.set(id, { parent: task.supervisorThreadId, child: task.childThreadIds[0], value }); trim(snapshots);
    children.set(child, { status: task.status, turnId: task.nativeSnapshotTurnId, output: task.result?.output, revision: token.revision }); trim(children);
    return resolve(task);
  }
  function observe(parent, child, { turnId, status, output } = {}) {
    if (!parent || !child || !status || statusKey(status) === 'unknown') return;
    const id = JSON.stringify([parent, child]), old = children.get(id);
    const newTurn = Boolean(turnId && old?.turnId && turnId !== old.turnId)
      || Boolean(old && workerTaskTerminal(old) && !workerTaskTerminal({ status }));
    if (!newTurn && old && statusKey(status) === statusKey(old.status) && (!turnId || turnId === old.turnId) && (!output || output === old.output)) return;
    children.set(id, { status, turnId: turnId || old?.turnId, output: output || (newTurn ? '' : old?.output), revision: (old?.revision || 0) + 1 }); trim(children);
    for (const entry of snapshots.values()) {
      if (entry.parent !== parent || entry.child !== child) continue;
      entry.value = { ...entry.value, status,
        nativeSnapshotTurnId: turnId || entry.value.nativeSnapshotTurnId,
        nativeTurnId: workerTaskTerminal({ status }) ? null : turnId || (newTurn ? null : entry.value.nativeTurnId),
        ...(newTurn ? { result: { output: '' }, latestAction: { text: '' } } : {}),
        ...(output ? { result: { output } } : {}),
      };
    }
  }
  return { begin, save, resolve, observe };
}

// A dismissed terminal card stays hidden when official history is rendered
// again after navigation or a page reload.
export function createWorkerDismissalStore(storage, key, maxEntries = 256) {
  const limit = Math.max(1, Math.floor(Number(maxEntries) || 256));
  const values = new Set();
  try {
    const saved = JSON.parse(storage?.getItem(key) || '[]');
    if (Array.isArray(saved)) {
      for (const value of saved.slice(-limit)) if (typeof value === 'string' && value) values.add(value);
    }
  } catch { /* browser storage is optional */ }
  const persist = () => {
    try { storage?.setItem(key, JSON.stringify([...values])); } catch { /* browser storage is optional */ }
  };
  return {
    has(value) { return values.has(String(value || '')); },
    add(value) {
      const id = String(value || '');
      if (!id) return this;
      values.delete(id);
      values.add(id);
      while (values.size > limit) values.delete(values.values().next().value);
      persist();
      return this;
    },
    get size() { return values.size; },
  };
}

export function boundedWorkerText(value, limit = 16000) {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  return text.length > limit ? `…\n${text.slice(-limit)}` : text;
}

/** Stable DOM for official native subagent activity and child details. */
export function createWorkerActivityView({ document, panel, body, meta, label = key => key,
  onStop, canStop = () => false, onOpenThread, canOpenThread = () => false, onSteer, canSteer = () => false, onDismiss, onError = () => {} }) {
  const node = (tag, className, text = '') => {
    const result = document.createElement(tag);
    result.className = className;
    result.textContent = text;
    return result;
  };
  const text = (element, value) => { if (element.textContent !== value) element.textContent = value; };
  const source = () => label('workerNativeSource');
  const status = task => String(task.status?.type || task.status || task.phase || label('workerWorking'));
  const button = (className, title) => { const result = node('button', className, title); result.type = 'button'; return result; };
  const statusNode = node('div', 'worker-detail-status');
  const progress = node('div', 'worker-detail-progress');
  const outputDetails = node('details', 'worker-detail-output-section');
  const output = node('pre', 'worker-detail-output');
  outputDetails.append(node('summary', '', label('workerOutput')), output);
  outputDetails.open = true;
  const actions = node('div', 'worker-detail-actions');
  const stop = button('danger-button', label('workerCancel'));
  const openThread = button('', label('workerOpenThread'));
  const dismiss = button('', label('workerDismiss'));
  actions.append(stop, openThread, dismiss);
  body.append(statusNode, progress, outputDetails, actions);
  const guidance = node('form', 'worker-detail-guidance');
  const directionLabel = node('label', '', label('workerDirection'));
  const direction = node('textarea', ''); direction.rows = 3; direction.maxLength = 8000;
  direction.setAttribute('aria-label', label('workerDirection'));
  directionLabel.append(direction);
  const sendDirection = button('', label('workerSendDirection')); sendDirection.type = 'submit';
  const directionFeedback = node('small', ''); directionFeedback.setAttribute('role', 'status');
  guidance.append(directionLabel, sendDirection, directionFeedback); body.append(guidance);
  let current = null, stopping = '', steering = '';
  const focus = createOverlayFocus({ document, panel, initialFocus: body,
    // The sidebar owns its responsive inert state; don't restore a stale mobile
    // sidebar value after resizing this independent panel back to desktop.
    background: [document.querySelector?.('main')] });

  function update(task) {
    if (!current || workerActivityKey(task) !== workerActivityKey(current)) return;
    current = task;
    const bodyTop = body.scrollTop, outputTop = output.scrollTop;
    text(meta, [source(task), task.model?.name || task.model?.id || '', task.reasoning].filter(Boolean).join(' · '));
    text(statusNode, [task.phase, status(task)].filter(Boolean).join(' · '));
    text(progress, boundedWorkerText([
      task.latestAction?.text,
      workerStatusKey(task.status) === 'interrupted' && label('workerNativeInterruptNotice'),
    ].filter(Boolean).join('\n'), 4000));
    const visibleOutput = [
      task.result?.output,
      task.error?.message,
    ].filter(Boolean).join('\n\n');
    text(output, boundedWorkerText(visibleOutput || label('workerNoOutput')));
    stop.disabled = workerTaskTerminal(task) || !canStop(task) || stopping === workerActivityKey(task);
    stop.title = !workerTaskTerminal(task) && !canStop(task) ? label('workerStopUnavailable') : '';
    openThread.disabled = !canOpenThread(task);
    dismiss.hidden = !workerTaskTerminal(task);
    sendDirection.disabled = workerTaskTerminal(task) || !canSteer(task) || Boolean(steering);
    direction.disabled = sendDirection.disabled;
    body.scrollTop = bodyTop;
    output.scrollTop = outputTop;
  }
  function open(task, trigger) {
    if (!task) return;
    const changed = workerActivityKey(current) !== workerActivityKey(task);
    current = task;
    panel.classList.remove('hidden'); panel.setAttribute('aria-hidden', 'false');
    update(task);
    if (changed) { body.scrollTop = 0; output.scrollTop = 0; outputDetails.open = true; direction.value = ''; text(directionFeedback, ''); }
    focus.open(trigger);
    // Persisted spawn acknowledgements are not authoritative child status.
    // Every explicit open refreshes it, without recreating the panel or scrolling.
    if (canOpenThread(task)) {
      Promise.resolve().then(() => onOpenThread(task)).catch(onError);
    }
  }
  function close({ restoreFocus = true } = {}) {
    panel.classList.add('hidden'); panel.setAttribute('aria-hidden', 'true');
    current = null;
    focus.close({ restoreFocus });
  }
  stop.onclick = async () => {
    const task = current;
    if (!task || stop.disabled || !canStop(task)) return;
    stopping = workerActivityKey(task); update(task);
    try { await onStop(task); } catch (error) { onError(error); }
    finally { stopping = ''; if (current) update(current); }
  };
  openThread.onclick = () => { if (current && canOpenThread(current)) onOpenThread(current); };
  guidance.onsubmit = async event => {
    event.preventDefault();
    const task = current, value = String(direction.value || '').trim();
    if (!task || !value || sendDirection.disabled) return;
    const key = workerActivityKey(task); steering = key; update(task);
    try {
      await onSteer(task, value);
      if (workerActivityKey(current) === key) { direction.value = ''; text(directionFeedback, label('workerDirectionSent')); }
    } catch (error) { onError(error); }
    finally { steering = ''; if (current) update(current); }
  };
  dismiss.onclick = () => { if (current && workerTaskTerminal(current)) { const task = current; close(); onDismiss(task); } };
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });

  function activity(task) {
    let value = task;
    const card = node('div', 'worker-card item');
    const summary = button('worker-card-summary', '');
    summary.setAttribute('aria-controls', panel.id);
    const copy = node('span', 'worker-card-copy'), title = node('strong', 'worker-card-title', label('workerTask'));
    const subtitle = node('span', 'worker-card-subtitle'), state = node('span', 'worker-card-state');
    copy.append(title, subtitle); summary.append(copy, state);
    const hide = button('worker-card-dismiss', '×'); hide.setAttribute('aria-label', label('workerDismiss'));
    summary.onclick = () => open(value, summary);
    hide.onclick = () => { if (workerTaskTerminal(value)) onDismiss(value); };
    card.append(summary, hide);
    function refresh(next) {
      value = next;
      card.dataset.taskId = next.taskId; card.dataset.workerProvenance = 'native';
      text(subtitle, [source(next), next.model?.name || next.model?.id, next.phase].filter(Boolean).join(' · '));
      text(state, status(next));
      hide.hidden = !workerTaskTerminal(next);
      update(next);
    }
    refresh(task);
    return { node: card, update: refresh };
  }
  return { activity, open, close, update, get current() { return current; } };
}

export function workerTaskTerminal(task) {
  return WORKER_TERMINAL_STATUSES.has(workerStatusKey(task?.status));
}

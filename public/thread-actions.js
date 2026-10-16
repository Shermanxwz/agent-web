/** Everyday conversation actions use the installed official protocol, not filesystem history edits. */
export const THREAD_ACTION_METHODS = Object.freeze(['thread/fork', 'thread/revert', 'review/start']);
export function reviewTarget(type, value = '') {
  const text = String(value).trim();
  if (type === 'uncommittedChanges') return { type };
  if (!text) throw new Error('A review target is required / 请填写审查目标');
  if (type === 'baseBranch') return { type, branch: text };
  if (type === 'commit' && /^[a-f0-9]{7,64}$/i.test(text)) return { type, sha: text, title: null };
  if (type === 'custom') return { type, instructions: text };
  throw new Error('Invalid review target / 审查目标无效');
}

export function createThreadActions(ctx) {
  const busy = new Set();
  const records = new Map();
  const recordKey = snapshot => `cweb.conversation-action.v1:${snapshot.scope}:${snapshot.threadId}`;
  const readRecord = snapshot => { const key = recordKey(snapshot); try { return JSON.parse(localStorage.getItem(key)) || records.get(key); } catch { return records.get(key); } };
  const writeRecord = (snapshot, record) => {
    const key = recordKey(snapshot);
    if (record) records.set(key, record); else records.delete(key);
    try { if (record) localStorage.setItem(key, JSON.stringify(record)); else localStorage.removeItem(key); } catch { /* memory fallback */ }
  };
  const words = () => ctx.snapshot().lang === 'zh' ? {
    actions: '会话操作', fork: '创建分支', revert: '回退会话', review: '代码审查', cancel: '取消', next: '继续',
    copy: '复制已加载对话', copyTurn: '复制这一轮对话',
    forkNote: '创建独立的官方会话分支，原会话不变。',
    revertNote: '将删除选定轮次及之后的会话历史。不会撤销磁盘上的代码修改。请先备份需要保留的内容。',
    target: '审查范围', uncommittedChanges: '未提交的修改', baseBranch: '相对基础分支', commit: '指定提交', custom: '自定义要求',
    detail: '分支名称 / 提交 SHA / 审查要求', stale: '会话已切换，请在当前会话重新操作。',
    running: '请等待当前任务完成，并确认网页可写。', uncertain: '操作结果未确认，请刷新会话检查。不会自动重复执行。',
    choose: '选择操作', confirm: '确认回退', noTurns: '没有可回退的轮次。',
  } : {
    actions: 'Conversation actions', fork: 'Fork conversation', revert: 'Revert conversation', review: 'Code review', cancel: 'Cancel', next: 'Continue',
    copy: 'Copy loaded conversation', copyTurn: 'Copy this turn',
    forkNote: 'Create an independent official conversation branch. The original stays unchanged.',
    revertNote: 'Remove the selected turn and all later conversation history. This does NOT undo changes to files on disk. Back up anything you need first.',
    target: 'Review target', uncommittedChanges: 'Uncommitted changes', baseBranch: 'Against a base branch', commit: 'Specific commit', custom: 'Custom instructions',
    detail: 'Branch name / commit SHA / instructions', stale: 'Conversation changed. Reopen this action in the current conversation.',
    running: 'Wait for the current task to finish and enable Web writes.', uncertain: 'Outcome unconfirmed. Refresh and inspect the conversation. This operation will not be repeated automatically.',
    choose: 'Choose action', confirm: 'Confirm revert', noTurns: 'No turn to revert.',
  };
  const same = snapshot => {
    const now = ctx.snapshot();
    return now.threadId === snapshot.threadId && now.navigationGeneration === snapshot.navigationGeneration && now.scope === snapshot.scope;
  };
  function guard(snapshot) {
    if (!same(snapshot)) throw new Error(words().stale);
    if (!ctx.writable(snapshot.threadId) || ctx.snapshot().active || busy.has(snapshot.threadId)) throw new Error(words().running);
  }
  async function run(method, params, snapshot) {
    guard(snapshot);
    busy.add(snapshot.threadId);
    ctx.changed?.();
    try {
      if (method !== 'thread/fork') await ctx.prepare?.(snapshot.threadId);
      const { thread } = await ctx.rpc('thread/read', { threadId: snapshot.threadId, includeTurns: false });
      if (!same(snapshot)) throw new Error(words().stale);
      if (ctx.isActive(thread?.status) || ctx.snapshot().active || !ctx.writable(snapshot.threadId)) throw new Error(words().running);
      const previous = readRecord(snapshot), fingerprint = JSON.stringify([method, params]);
      if (previous && (previous.fingerprint !== fingerprint || previous.bootId !== snapshot.bootId || Date.now() - previous.at > 9 * 60_000)) throw new Error(words().uncertain);
      const record = previous || { method, params, fingerprint, id: ctx.uuid(), at: Date.now(), bootId: snapshot.bootId };
      writeRecord(snapshot, record);
      let result;
      try { result = await ctx.rpc(method, params, { clientRequestId: record.id }); }
      catch (error) {
        if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) writeRecord(snapshot, null);
        throw error;
      }
      if (method === 'review/start' ? !result?.turn?.id : !result?.thread?.id) throw new Error(words().uncertain);
      writeRecord(snapshot, null);
      // A failed follow-up read is not a failed mutation. Never leave an accepted fork/review's submit button retryable.
      try {
        if (method === 'review/start') ctx.reviewStarted(snapshot.threadId, result.turn.id);
        ctx.invalidate(snapshot.threadId);
        if (same(snapshot) && method === 'thread/revert') ctx.reverted?.(snapshot.threadId);
        if (same(snapshot)) await ctx.refresh(method === 'thread/fork' ? result.thread.id : snapshot.threadId, { force: true });
        await ctx.refreshList();
      } catch (error) { ctx.toast(error.message, 'warning'); }
      return result;
    } finally { busy.delete(snapshot.threadId); ctx.changed?.(); }
  }
  async function choose(turn = null) {
    const snapshot = ctx.snapshot(), w = words();
    if (!snapshot.threadId) return;
    try {
      const choices = [
        ...(ctx.has('thread/fork') && (!turn || ctx.hasField?.('thread/fork', 'lastTurnId') !== false) ? [{ value: 'fork', label: w.fork }] : []),
        ...(ctx.has('thread/revert') && turn?.id ? [{ value: 'revert', label: w.revert }] : []),
        ...(ctx.has('review/start') && !turn ? [{ value: 'review', label: w.review }] : []),
      ];
      const canCopy = typeof ctx.copy === 'function';
      const chooseAction = () => ctx.dialog({ title: w.actions, inputLabel: w.choose,
        choices: canCopy ? [{value:'copy',label:turn?w.copyTurn:w.copy},
          ...(ctx.writable(snapshot.threadId) && !ctx.snapshot().active && !busy.has(snapshot.threadId) ? choices : [])] : choices,
        confirmLabel:w.next,cancelLabel:w.cancel,onConfirm:value=>{
          if(value!=='copy')return value;
          if(!same(snapshot))throw new Error(w.stale);
          // Invoke inside the dialog submit gesture, before awaiting its close.
          return Promise.resolve(ctx.copy(turn)).then(()=>value);
        }});
      let action;
      if(canCopy){action=await chooseAction();if(!action||action==='copy')return;}
      guard(snapshot);
      const unresolved = readRecord(snapshot);
      if (unresolved) {
        if (unresolved.bootId !== snapshot.bootId || Date.now() - unresolved.at > 9 * 60_000) {
          await ctx.dialog({ title: w.actions, danger: true,
            message: w.uncertain + (snapshot.lang === 'zh'
              ? ' 网关已重启或已超过安全重试时间。请先检查会话及分支记录；确认后只清除本地待确认标记，不会重新执行操作。'
              : ' The gateway restarted or the safe retry window expired. Inspect conversations and branches first. Confirmation only clears the local pending marker; it does not repeat the operation.'),
            confirmLabel: snapshot.lang === 'zh' ? '已核对记录，清除标记' : 'History checked — clear marker', cancelLabel: w.cancel,
            onConfirm: () => { if (!same(snapshot)) throw new Error(w.stale); writeRecord(snapshot, null); return true; } });
          return;
        }
        await ctx.dialog({ title: w.actions, message: w.uncertain,
          confirmLabel: snapshot.lang === 'zh' ? '核对原请求' : 'Check original request', cancelLabel: w.cancel,
          onConfirm: () => run(unresolved.method, unresolved.params, snapshot) });
        return;
      }
      if (!choices.length) return;
      if(!canCopy)action=await chooseAction();
      if (!action) return;
      guard(snapshot);
      if (action === 'fork' || action === 'revert') {
        await ctx.dialog({ title: w[action], message: action === 'revert' ? w.revertNote : w.forkNote,
          danger: action === 'revert', confirmLabel: action === 'revert' ? w.confirm : w.fork, cancelLabel: w.cancel,
          onConfirm: () => run(action === 'fork' ? 'thread/fork' : 'thread/revert', {
            threadId: snapshot.threadId, ...(turn?.id ? action === 'fork' ? { lastTurnId: turn.id } : { beforeTurnId: turn.id } : {}),
          }, snapshot) });
      } else {
        const type = await ctx.dialog({ title: w.review, inputLabel: w.target,
          choices: ['uncommittedChanges', 'baseBranch', 'commit', 'custom'].map(value => ({ value, label: w[value] })),
          confirmLabel: w.next, cancelLabel: w.cancel, onConfirm: value => value });
        if (!type) return;
        guard(snapshot);
        await ctx.dialog({ title: w.review, message: w[type], inputLabel: type === 'uncommittedChanges' ? '' : w.detail,
          multiline: type === 'custom', maxLength: type === 'custom' ? 8000 : 200,
          confirmLabel: w.review, cancelLabel: w.cancel,
          onConfirm: value => run('review/start', { threadId: snapshot.threadId, delivery: 'inline', target: reviewTarget(type, value === true ? '' : value) }, snapshot) });
      }
    } catch (error) { ctx.toast(error.message || w.uncertain, 'error'); }
  }
  return { choose, busy: threadId => busy.has(threadId) };
}

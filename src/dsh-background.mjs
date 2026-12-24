const activeJob = job => job.status === 'running' || job.status === 'stopping';

// The native subagent manager disposes an idle child's owner scope, which
// cancels that scope's jobs. Hold the public pre-stop boundary until its own
// jobs settle. Incoming work releases the boundary so steering still works.
// Read only job metadata: jobs.wait/read would consume the model's output.
export async function waitForDshChildJobs(ctx, { agent, signal }) {
  if (agent.session.header.origin !== 'subagent' || signal.aborted) return;
  const jobs = ctx.get('jobs'), id = agent.session.id;
  const canFinish = () => signal.aborted || ctx.get('agents')?.get(id) !== agent
    || agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0
    || !jobs.list(id).some(job => job.owner === id && activeJob(job));
  if (canFinish()) return;
  await new Promise(resolve => {
    const disposers = [];
    const finish = () => { for (const dispose of disposers.splice(0)) dispose(); resolve(); };
    const check = () => { if (canFinish()) finish(); };
    disposers.push(jobs.events.subscribe({ owner: id }, check));
    disposers.push(ctx.on('agent/inbox/inserted', event => { if (event.agent === agent) check(); }));
    disposers.push(ctx.on('dispose', finish));
    signal.addEventListener('abort', finish, { once: true });
    disposers.push(() => signal.removeEventListener('abort', finish));
    check();
  });
}

// Runs inside the installed Harness plugin context using public lifecycle
// hooks and registries; durable goal.phase alone never proves live execution.
export function attachDshBackgroundObserver(ctx) {
  const previous = new Map();
  const liveJobs = new Map();
  const send = params => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session.background', params })}\n`);
  const sample = agent => {
    if (!agent || ctx.get('agents')?.get(agent.id) !== agent) return;
    const sessionId = String(agent.session.id);
    const goal = ctx.get('goals')?.get(agent);
    const ownedJobs = (ctx.get('jobs')?.list(agent.session.id) || []).filter(job => job.owner === agent.session.id);
    // Send each observed settlement once. Finished foreground commands are
    // already in the transcript and must not grow a second background roster.
    const jobs = ownedJobs.filter(job => activeJob(job) || liveJobs.get(sessionId)?.has(job.id))
      .map(({ id, kind, label, status, progress, detail, startedAt, finishedAt, output }) =>
        ({ id, kind, label, status, progress, detail, startedAt, finishedAt, outputBytes: output?.total || 0 }));
    liveJobs.set(sessionId, new Set(ownedJobs.filter(activeJob).map(job => job.id)));
    const params = { sessionId, status: agent.status, goal: goal || null, jobs };
    const key = JSON.stringify(params);
    if (previous.get(sessionId) === key) return;
    previous.set(sessionId, key);
    send(params);
  };
  const sampleAll = () => { for (const agent of ctx.get('agents')?.list() || []) sample(agent); };
  // Polling reads the official registry without consuming job output or model
  // cursors. Unchanged samples do not manufacture activity/extend deadlines.
  const timer = setInterval(sampleAll, 1000);
  timer.unref?.();
  ctx.on('dispose', () => clearInterval(timer));
  ctx.on('agent/turn-stopping', event => waitForDshChildJobs(ctx, event));
  // A short job can settle and its child be disposed between polling ticks.
  // Native committed events preserve that terminal result for the Web UI.
  ctx.get('jobs').events.subscribe({ owners: 'all' }, event => {
    if (event.type !== 'output' && event.job.owner) sample(ctx.get('agents')?.get(event.job.owner));
  });
  ctx.on('agent/status', ({ agent }) => sample(agent));
  ctx.on('goal/activation-changed', ({ sessionId }) => sample(ctx.get('agents')?.get(sessionId)));
  ctx.on('agent/disposed', ({ agent }) => { previous.delete(String(agent.session.id)); liveJobs.delete(String(agent.session.id)); });
  sampleAll();
}

export function dshHasBackgroundWork(snapshot) {
  return Boolean(snapshot?.goal?.phase === 'active' && snapshot.goal.activation === 'armed')
    || Boolean(snapshot?.jobs?.some(job => job.status === 'running' || job.status === 'stopping'));
}

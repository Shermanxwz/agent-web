// One gateway owns a host state directory. All provider requests remain in the
// existing gateway dispatcher, including its collection isolation and approvals.
import path from 'node:path';
import { nativeThreadArchived } from './thread-archive-state.mjs';

const sameCwd = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a) === path.resolve(b);

const targetFault = (code, message, skipped = false) => Object.assign(new Error(message), {code, status:409, scheduleSkipped:skipped});

export function checkScheduleTarget(thread, targetThreadId, { idle = false, busy = false } = {}) {
  if (!targetThreadId || !thread || thread.id !== targetThreadId || typeof thread.cwd !== 'string' || !thread.cwd)
    throw targetFault('SCHEDULE_TARGET_UNAVAILABLE','目标会话不存在或身份无法确认，本次不会新建替代会话。');
  const archived = nativeThreadArchived(thread);
  if (archived !== false) throw targetFault(archived ? 'SCHEDULE_TARGET_ARCHIVED' : 'SCHEDULE_TARGET_UNVERIFIED',
    archived ? '目标会话已归档，本次未发送。' : '目标会话的归档状态无法确认，本次未发送。');
  const status = String(thread.status?.type || thread.status || '').toLowerCase();
  if (idle && (busy || ['active','running','inprogress','working'].includes(status)))
    throw targetFault('SCHEDULE_TARGET_BUSY','目标会话正在处理其他任务，本次已跳过。',true);
  if (idle && !['idle','notloaded'].includes(status))
    throw targetFault('SCHEDULE_TARGET_UNVERIFIED','目标会话运行状态无法确认，本次未发送。');
  if (thread.canAcceptDirectInput === false && status !== 'notloaded')
    throw targetFault('SCHEDULE_TARGET_READ_ONLY','目标会话不接受直接输入，本次未发送。');
  return thread;
}

// No fallback creation and no prompt retry: a bound schedule must retain the
// exact official identity across read, resume, and the final pre-send read.
export async function prepareBoundScheduleThread(targetThreadId, { read, resume, validate, busy }) {
  const inspect = async () => {
    const result = await read(targetThreadId);
    const thread = checkScheduleTarget(result?.thread,targetThreadId,{idle:true,busy:await busy(targetThreadId)});
    await validate(thread);
    return thread;
  };
  const before = await inspect();
  const response = await resume(targetThreadId, before);
  if (response?.thread?.id !== targetThreadId || !sameCwd(response.thread.cwd, before.cwd))
    throw targetFault('SCHEDULE_TARGET_CHANGED','恢复会话后的身份或工作目录不一致，本次未发送。');
  const after = await inspect();
  if (!sameCwd(after.cwd, before.cwd)) throw targetFault('SCHEDULE_TARGET_CHANGED','目标会话的工作目录已改变，本次未发送。');
  return after;
}

export class ScheduleWorker {
  constructor({ store, dispatch, recover, log = console.error, now = null }) {
    Object.assign(this,{store,dispatch,recover,log});
    this.now = typeof now === 'function' ? now : () => (typeof store?.now === 'function' ? store.now() : Date.now());
    this.nextRecovery = 0;
    this.cursor = 0;
  }
  start() {
    this.store.recoverStarting();
    this.timer = setInterval(() => this.tick(), 3000);
    this.timer.unref();
    this.tick();
  }
  tick() {
    if (this.stopped || this.work) return this.work;
    this.work = this.iterate().catch(e => this.log('[schedules]',e.message)).finally(() => { this.work=null; });
    return this.work;
  }
  async iterate() {
    for (let i=0; i<8 && !this.stopped; i++) {
      const run = this.store.claim();
      if (!run) break;
      if (run.overlap) continue;
      try { await this.dispatch(run); }
      catch (error) {
        if (error.deliveryUncertain) this.store.uncertain({id:run.id,job:run.job.id},'派发回执缺失，请打开会话核对。');
        else this.store.finish(run.id,error.scheduleSkipped?'skipped':'failed',error.message);
      }
    }
    const currentNow = this.now();
    if (!this.stopped && currentNow >= this.nextRecovery) {
      this.nextRecovery = currentNow+30000;
      const runs = this.store.recovering();
      if (this.cursor >= runs.length) this.cursor=0;
      const batch = runs.slice(this.cursor,this.cursor+4);
      this.cursor += batch.length;
      for (const run of batch) {
        if (this.stopped) return;
        const nowTick = this.now();
        try {
          const t = await this.recover(run);
          if (t?.id === run.turn && t.status) this.store.observe(run.scope,{method:'turn/completed',params:{threadId:run.thread,turn:t}});
          else if (nowTick-run.started > 86400000) throw Error('无法从引擎核对本次运行');
        } catch (e) {
          if (nowTick-run.started > 86400000) this.store.uncertain(run,e.message);
          else this.log('[schedules] recovery',run.id,e.message);
        }
      }
    }
  }
  stop() { this.stopped=true; clearInterval(this.timer); }
}

export const scheduleTool = {
  name:'schedule_create',
  description:'Create a scheduled task in the current Codex Web workspace. Set enable=true only when the user requests execution. Supports all active local/external engines AND cloud companions: OpenAI Dots (model="dots/openai-dot"), Meta Muse (model="muse/meta-muse"), and Google Gemini (model="gemini/google-gemini"). By default each run starts a new conversation. For Gemini this creates a topic on the shared rule. Select an existing independent Gemini topic for isolation. Set targetThreadId to an existing conversation in this scope and project (or "dots:<threadId>", "muse:<threadId>", "gemini:<threadId>" matching the chosen companion model) to continue it; multiple tasks may use the same conversation. Never invent a conversation ID. The result reports whether it is enabled or saved for activation in the sidebar. Use the exact model ID, IANA time zone, and a future Unix timestamp in milliseconds or five-field numeric cron expression.',
  inputSchema:{type:'object',additionalProperties:false,properties:{
    enable:{type:'boolean'},name:{type:'string'},prompt:{type:'string'},model:{type:'string'},zone:{type:'string'},
    kind:{type:'string',enum:['once','cron']},at:{type:'integer'},cron:{type:'string'},
    targetThreadId:{type:['string','null'],description:'Exact existing conversation ID in the current scope and project, or "dots:<threadId>" / "muse:<threadId>" / "gemini:<threadId>" matching the selected companion model. Omit, null or empty string creates a new conversation for each run. A busy target is skipped, never replaced with a new conversation.'}
  },required:['name','prompt','model','zone','kind']}
};

export function scheduleToolForThread(threadId) {
  if (!threadId) return scheduleTool;
  return {...scheduleTool,inputSchema:{...scheduleTool.inputSchema,properties:{...scheduleTool.inputSchema.properties,
    targetThreadId:{...scheduleTool.inputSchema.properties.targetThreadId,
      description:scheduleTool.inputSchema.properties.targetThreadId.description+' Current conversation ID: '+threadId+'.'}
  }}};
}

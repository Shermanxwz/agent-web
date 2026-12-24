import { appendQueueActions, companionDispatchNotice } from './companion-queue.js';
import { patchCompanionRunCard, companionRunLabel, isAwaitingCompanionReply } from './companion-run.js';
import { contextUsageForModel, indexContextUsage, threadContextUsage } from './context-usage.js';
import { createInteractionCards } from './companion-interactions.js';
import { companions, companionKeyForModel } from './companion-identity.js';
import { dotsSubscriptions } from './dots-binding.js';
import { companionAttachmentError, selectCompanionFiles } from './companion-content.js';
import { renderCompanionReply, setReplyWaiting } from './companion-messages.js';
import { collectMcpPages } from './mcp-catalog.js';
import { bindCompanionReview, syncCompanionReview } from './companion-review.js';
import { appendInlineReview, focusInlineReview } from './companion-inline-review.js';
import { timestampMs, threadRecencyMs, conversationActivityTime, compareThreadRecency } from './thread-recency.js';
import { positionUsagePanel } from './popover-layout.js';
import { qwenColabMode, requireColabReady, colabWindow } from './colab-runtime.js';
import { BoundedCache } from './bounded-cache.js';
import { readExternalModelChoice, saveExternalModelChoice } from './external-model-settings.js';
import { THREAD_ITEM_TYPES, TIMELINE_DELTA_NOTIFICATIONS, protocolSupportSummary, serverRequestSupport } from './protocol-support.js';
import { classifyOfficialActivity, inferOfficialActiveTurnId, interruptTurnTarget, isActiveOfficialStatus as isOfficialActiveStatus, isTerminalOfficialStatus, statusKey as officialStatusKey } from './live-activity.js';
import { hasOfficialHistoryPaging, isUnsupportedOfficialMethodError } from './history-compat.js';
import { readHistoryItems } from './history-items.js';
import { createHistoryControls } from './history-controls.js';
import { appendOfficialEvent } from './official-events.js';
import { buildCollaborationMode, extractPlanModeState } from './plan-mode-state.js';
import { setMcpAppContextReader } from './mcp-app-host.js';
import { createOverlayFocus } from './overlay-focus.js';
import { DraftStore, SubmissionGate, composerScopeKey, submissionStorageKey } from './composer-state.js';
import { uploadFile, UploadQueue } from './attachment-uploads.js';
import { actionDialog } from './action-dialog.js';
import { createThreadActions } from './thread-actions.js';
import { reasoningVisible } from './reasoning-visibility.js';
import { reasoningText, mergeReasoningItem, appendReasoningDelta } from './reasoning-content.js';
import { sidebarStatus, sidebarTurnTiming, observeSidebarActivity } from './sidebar-status.js';
import { RuntimeClock } from './runtime-clock.js';
import { turnStatusForDisplay } from './turn-status.js';
import { mergeTurnItems, positionTurnItem, turnItemAliases } from './turn-items.js';
import { copyText, conversationText } from './clipboard.js';
import { installSessionRenewal } from './session-renewal.js';
import { createTimelineScrollController } from './timeline-scroll.js';
import { ConversationGallery } from './conversation-files.js';
import { fileType, splitUploadFooter, UPLOAD_LABELS } from './conversation-file-refs.js';
import { renderMarkdown, captureOpenCodeBlockIndices, applyOpenCodeBlockIndices } from './markdown-render.js';
import { parseRealtimeDelegation } from './realtime-transcript.js';
import {
  createWorkerActivityView,
  createWorkerDismissalStore,
  createNativeWorkerSnapshotStore,
  nativeWorkerActivity,
  workerActivityKey,
  workerStatusKey,
  workerTaskTerminal,
} from './native-agents.js';
const $=id=>document.getElementById(id);
const runtimeClock=new RuntimeClock();
const LAST_THREAD_KEY='cweb_last_thread';
if(typeof window!=='undefined'&&window.__cwebBootNotificationThread===undefined){
  try{window.__cwebBootNotificationThread=new URLSearchParams(location.search).get('notificationThread')||''}catch{window.__cwebBootNotificationThread=''}
}
function isCompanionThreadId(id){return /^(?:jarvis|muse|dots|gemini):/.test(String(id||''))}
function isCompanionHash(){return location.hash==='#jarvis'||location.hash==='#dots'||location.hash==='#gemini'}
function isTransientGatewayError(error){
  if(!error)return false;
  if(['CODEX_APP_SERVER_EXITED','CODEX_CLIENT_BUSY'].includes(error.body?.error))return true;
  if(['CWEB_INVALID_RESPONSE','CWEB_HTTP_TIMEOUT'].includes(error.code))return true;
  const status=Number(error.status);
  if(status===502||status===503||status===504)return true;
  return error.name==='TypeError'||/failed to fetch|networkerror|load failed|network request failed/i.test(String(error.message||''));
}
function friendlyGatewayError(error){
  if(isTransientGatewayError(error))return tr('gatewayRecovering');
  return String(error?.message||tr('reconnect'));
}
/* Collection scope is carried explicitly in the URL.  Keep the scope at the
 * request boundary so official App Server calls, attachments, and the event
 * stream all select the same backend runtime without replacing global fetch. */
const COLLECTION_SCOPED_KEYS=new Set([
  LAST_THREAD_KEY,
  'cweb_pending_submission_v1',
  'cweb_external_enqueue_v1',
  'cweb_official_plans_v1',
  'cweb_turn_timings_v1',
  'cweb_local_turn_v1',
  'cweb_native_agent_dismissals_v1',
  'cweb_plan_mode_by_thread_v1',
  'cweb_managed_model_settings_v1',
  'cweb_speed_tier_v1',
]);
function collectionScopeFromLocation(locationLike=window.location){
  const search=new URLSearchParams(locationLike?.search||'');
  const collection=String(search.get('collection')||'').trim();
  const project=String(search.get('project')||'').trim();
  return collection?{collection,project}:{};
}
function normalizeCollectionLocation(){
  const url=new URL(window.location.href);
  const legacyCol=String(url.searchParams.get('collection')||'').trim();
  if(!legacyCol&&!url.searchParams.has('project'))return;
  if(legacyCol)window.__cwebInitialCollectionExpand=legacyCol;
  url.searchParams.delete('collection');
  url.searchParams.delete('project');
  window.history.replaceState(window.history.state,'',`${url.pathname}${url.search}${url.hash}`);
}
// Unified local OWeb keeps every collection inside the sidebar without ?collection= reloads.
normalizeCollectionLocation();
function scopedStorageKey(key,scope=collectionScopeFromLocation()){
  const raw=String(key||'');
  if(!scope?.collection||!COLLECTION_SCOPED_KEYS.has(raw))return raw;
  return `cweb:managed:${scope.collection}:${scope.project||'_'}:${raw}`;
}
function appendCollectionScope(path,scope=collectionScopeFromLocation()){
  const value=String(path||'');
  if(!scope?.collection||!value.startsWith('/api/')||value.startsWith('/api/collections')||value.startsWith('/api/conversation-settings'))return value;
  const hashIndex=value.indexOf('#'),hash=hashIndex>=0?value.slice(hashIndex):'',withoutHash=hashIndex>=0?value.slice(0,hashIndex):value;
  const queryIndex=withoutHash.indexOf('?'),base=queryIndex>=0?withoutHash.slice(0,queryIndex):withoutHash,query=queryIndex>=0?withoutHash.slice(queryIndex+1):'';
  const params=new URLSearchParams(query);params.set('collection',scope.collection);if(scope.project)params.set('project',scope.project);
  return `${base}?${params.toString()}${hash}`;
}
function collectionScopedPath(path){return appendCollectionScope(path)}
const MANAGED_MODEL_SETTINGS_KEY='cweb_managed_model_settings_v1';
function managedModelScope(){return Boolean(collectionScopeFromLocation().collection||readExternalModelChoice(localStorage))}
function readManagedModelSettings(){
  if(!collectionScopeFromLocation().collection)return readExternalModelChoice(localStorage)||{};
  try{const value=JSON.parse(localStorage.getItem(scopedStorageKey(MANAGED_MODEL_SETTINGS_KEY))||'{}');return value&&typeof value==='object'&&!Array.isArray(value)?value:{}}
  catch{return{}}
}
function writeManagedModelSettings(model,effort){
  if(!managedModelScope())return;
  try{localStorage.setItem(scopedStorageKey(MANAGED_MODEL_SETTINGS_KEY),JSON.stringify({model:String(model||''),effort:String(effort||'')}))}catch{/* local persistence is optional */}
}
function retireWorkerIntegrationStorage(storage=localStorage){
  const retired=new Set(['cweb_worker_mode_by_thread_v1','cweb_official_worker_model_by_thread_v1','cweb_official_worker_reasoning_by_thread_v1','cweb_worker_mcp_mode_by_thread_v1','cweb_worker_task_ids_v1']);
  const oldDismissals='cweb_worker_dismissed_tasks_v1',newDismissals='cweb_native_agent_dismissals_v1';
  try{
    const keys=Array.from({length:storage.length},(_,index)=>storage.key(index));
    for(const key of keys){
      if(typeof key!=='string')continue;
      const raw=key.startsWith('cweb:managed:')?key.slice(key.lastIndexOf(':')+1):key;
      if(retired.has(raw)){storage.removeItem(key);continue}
      if(raw!==oldDismissals)continue;
      const target=key.slice(0,key.length-oldDismissals.length)+newDismissals;
      const parse=value=>{try{const entries=JSON.parse(value||'[]');return Array.isArray(entries)?entries:[]}catch{return[]}};
      const native=entries=>entries.filter(value=>{try{const parts=JSON.parse(value);return Array.isArray(parts)&&parts.length===3&&parts[1]==='native'&&parts.every(part=>typeof part==='string')}catch{return false}});
      const saved=[...new Set([...native(parse(storage.getItem(target))),...native(parse(storage.getItem(key)))])].slice(-256);
      if(saved.length)storage.setItem(target,JSON.stringify(saved));
      storage.removeItem(key);
    }
  }catch{/* unavailable browser storage must not prevent startup */}
}
retireWorkerIntegrationStorage();

const state={lang:localStorage.getItem('cweb_lang')||(navigator.language.startsWith('zh')?'zh':'en'),meta:null,methods:null,threads:[],threadsLoaded:false,currentThread:null,homeView:false,navigationGeneration:0,activeTurnId:null,officialActiveTurnId:null,officialThreadActive:false,models:[],eventSource:null,eventSourceGeneration:0,eventErrorAt:0,eventReconnectWatchdog:null,eventConnectedOnce:false,collectionStopped:false,initializing:false,pendingRequests:new Map(),liveItems:new Map(),pendingDeltas:new Map(),streamText:new Map(),officialPlans:new Map(),officialPlanExpandedTurnId:null,tokenUsage:null,tokenUsageThreadId:null,newThreadResolver:null,attachments:[],threadSelectionSerial:0,threadRenderSerial:0,threadCache:new BoundedCache({maxEntries:8,maxBytes:16*1024*1024}),capabilities:null,codexConfig:null,configLoaded:false,configSyncTimer:null,configSyncBusy:false,controlChangeAt:0,compacting:false,compactionItemId:null,compactionTimer:null,steeringBusy:false,queuedDirections:0,webTurnStartAttempts:new Map(),historyPagingDisabled:false,historyFallbackNotified:false,historyFallbackReload:null,officialEvents:[]};
const T={zh:{officialClient:'开发工作台',newThread:'新建会话',searchThreads:'搜索会话',recents:'最近',protocol:'工具与扩展',logout:'退出',reload:'刷新',stop:'停止',welcome:'开发工作台',emptyTitle:'从一个想法，开始构建。',emptyBody:'在项目中整理文件、保留记忆，让每次对话都有上下文。',startCoding:'开始新会话',prompt:'给 Codex 发送消息…',sendHint:'Enter 发送 · Shift+Enter 换行',jumpBottom:'回到底部 ↓',searchMethods:'搜索 method',schema:'参数 Schema',params:'参数 JSON',invoke:'调用',loginSub:'连接这台机器上的官方 Codex App Server',accessToken:'访问令牌',login:'登录',workspaceHelp:'选择 Codex 工作目录。必须是 App Server 主机上的绝对路径。',workspace:'工作目录',cancelSimple:'取消',create:'创建',user:'你',agent:'Codex',ready:'就绪',degraded:'连接异常',stable:'Stable',experimental:'Experimental',noThreads:'暂无会话',model:'模型',reasoning:'推理强度',defaultValue:'默认',working:'正在工作',reconnect:'事件连接中断，正在重新连接…',resyncing:'正在重新同步…',protocolMismatch:'上游协议发生变化，未知事件已被拒绝',threadCreateFailed:'新建会话失败',sendFailed:'发送失败',command:'命令',files:'文件修改',plan:'计划',thinking:'推理',tool:'工具',allow:'允许',allowSession:'本会话允许',decline:'拒绝',cancel:'拒绝并停止',submit:'提交',answerQuestions:'Codex 需要你的输入',mcpRequest:'MCP 请求',blocked:'被访问策略阻止',rawResponse:'原始响应',copy:'复制',hookPrompt:'Hook 提示',collaboration:'多代理协作',subAgent:'子代理活动',webSearch:'网页搜索',imageView:'查看图片',imageGeneration:'图片生成',sleeping:'等待',reviewMode:'审查模式',compacted:'上下文已压缩',permissions:'权限请求',dynamicTool:'动态工具回调',allowTurn:'本轮允许',denyPermission:'不授予',strictReview:'后续命令严格复核',supportNative:'原生',supportManual:'需手动工具宿主',supportPlatform:'平台专属',allowAlways:'按建议长期允许'},en:{officialClient:'Development workspace',newThread:'New thread',searchThreads:'Search threads',recents:'Recents',protocol:'Tools & extensions',logout:'Log out',reload:'Reload',stop:'Stop',welcome:'Development workspace',emptyTitle:'Start building from an idea.',emptyBody:'Organize project files, keep memory, and give every conversation context.',startCoding:'Start a conversation',prompt:'Message Codex…',sendHint:'Enter to send · Shift+Enter newline',jumpBottom:'Jump to bottom ↓',searchMethods:'Search methods',schema:'Parameter schema',params:'Parameters JSON',invoke:'Invoke',loginSub:'Connect to the official Codex App Server on this machine',accessToken:'Access token',login:'Sign in',workspaceHelp:'Choose the Codex working directory. It must be an absolute path on the App Server host.',workspace:'Workspace',cancelSimple:'Cancel',create:'Create',user:'You',agent:'Codex',ready:'Ready',degraded:'Connection degraded',stable:'Stable',experimental:'Experimental',noThreads:'No threads yet',model:'Model',reasoning:'Reasoning',defaultValue:'Default',working:'Working',reconnect:'Event stream disconnected; reconnecting…',resyncing:'Resynchronizing…',protocolMismatch:'Upstream protocol changed; unknown event rejected',threadCreateFailed:'Failed to create thread',sendFailed:'Failed to send',command:'Command',files:'File changes',plan:'Plan',thinking:'Reasoning',tool:'Tool',allow:'Allow',allowSession:'Allow for session',decline:'Decline',cancel:'Decline & stop',submit:'Submit',answerQuestions:'Codex needs your input',mcpRequest:'MCP request',blocked:'Blocked by access policy',rawResponse:'Raw response',copy:'Copy',hookPrompt:'Hook prompt',collaboration:'Agent collaboration',subAgent:'Sub-agent activity',webSearch:'Web search',imageView:'Image view',imageGeneration:'Image generation',sleeping:'Waiting',reviewMode:'Review mode',compacted:'Context compacted',permissions:'Permission request',dynamicTool:'Dynamic tool callback',allowTurn:'Allow for turn',denyPermission:'Grant nothing',strictReview:'Strictly review following commands',supportNative:'Native',supportManual:'Manual tool host',supportPlatform:'Platform-only',allowAlways:'Allow suggested rule'}};
Object.assign(T.zh,{codeBlock:'查看代码',viewMethod:'查看 method 标识',technicalIdentity:'技术标识',viewCommand:'查看命令与原始输出',viewRawData:'查看原始数据',viewDiff:'查看 Diff',execution:'执行',summary:'执行摘要',filesChanged:'变更文件',exitCode:'退出码',duration:'耗时',added:'新增',modified:'修改',deleted:'删除',available:'可用',managed:'由网关管理',parameters:'查看/编辑参数 JSON',result:'查看返回结果',methodGroup:'接口分组',status:'状态',path:'路径',query:'搜索内容',code:'代码'});
Object.assign(T.en,{codeBlock:'View code',viewMethod:'View method identifier',technicalIdentity:'Technical identity',viewCommand:'View command and raw output',viewRawData:'View raw data',viewDiff:'View diff',execution:'Execution',summary:'Summary',filesChanged:'Changed files',exitCode:'Exit code',duration:'Duration',added:'Added',modified:'Modified',deleted:'Deleted',available:'Available',managed:'Managed by gateway',parameters:'View/edit parameters JSON',result:'View response',methodGroup:'API group',status:'Status',path:'Path',query:'Search query',code:'Code'});
Object.assign(T.zh,{attachImage:'添加图片',removeAttachment:'移除图片',imageTooLarge:'图片过大，请选择较小图片',imageReadFailed:'图片读取失败',imageUnsupported:'仅支持 PNG、JPEG、WebP、GIF 或 BMP 图片',schemaOnDemand:'展开后加载参数 Schema',capabilities:'能力',capabilityTitle:'当前能力',capabilityLoading:'读取官方能力…',capabilityRefresh:'刷新能力',capabilityMcp:'MCP 服务',capabilitySkills:'技能',capabilityPlugins:'插件市场',capabilityApps:'已安装 App',capabilityReady:'可用',capabilityUnavailable:'暂不可用'});
Object.assign(T.en,{attachImage:'Add image',removeAttachment:'Remove image',imageTooLarge:'Image is too large; choose a smaller image',imageReadFailed:'Could not read the image',imageUnsupported:'Use a PNG, JPEG, WebP, GIF, or BMP image',schemaOnDemand:'Expand to load the parameter schema',capabilities:'Capabilities',capabilityTitle:'Current capabilities',capabilityLoading:'Reading official capabilities…',capabilityRefresh:'Refresh capabilities',capabilityMcp:'MCP servers',capabilitySkills:'Skills',capabilityPlugins:'Plugin marketplaces',capabilityApps:'Installed Apps',capabilityReady:'Available',capabilityUnavailable:'Unavailable'});
Object.assign(T.zh,{pasteImageHint:'点击添加或按 Ctrl+V 粘贴图片',pastedImage:'剪贴板图片',imagePasted:'已粘贴图片',effortOff:'关',effortLow:'低',effortMedium:'中',effortHigh:'高',effortXhigh:'超高',effortMax:'最高',effortUltra:'极限',configSyncing:'正在同步 Codex 配置…',configSynced:'已与 Codex 同步',configSyncFailed:'配置同步失败',configWriteFailed:'配置保存失败',capabilityActive:'活动中',capabilityInactive:'未活动',capabilityNotLoggedIn:'未登录',capabilityUnsupported:'不支持',capabilityEnabled:'已启用',capabilityCallable:'可调用',capabilityNoData:'官方接口未返回可用能力',capabilityTechnical:'查看官方接口',capabilityAuth:'接入',capabilityTools:'工具',capabilityResources:'资源',capabilityServiceCount:'个服务',capabilitySkillCount:'个技能',capabilityPluginCount:'个插件',capabilityAppCount:'个 App',capabilityWorkspaceCount:'个工作目录',capabilityLoaded:'已读取'});
Object.assign(T.en,{pasteImageHint:'Click add or press Ctrl+V to paste an image',pastedImage:'Clipboard image',imagePasted:'Image pasted',effortOff:'Off',effortLow:'Low',effortMedium:'Medium',effortHigh:'High',effortXhigh:'Extra high',effortMax:'Max',effortUltra:'Ultra',configSyncing:'Syncing Codex configuration…',configSynced:'Synced with Codex',configSyncFailed:'Configuration sync failed',configWriteFailed:'Could not save configuration',capabilityActive:'Active',capabilityInactive:'Inactive',capabilityNotLoggedIn:'Not signed in',capabilityUnsupported:'Unsupported',capabilityEnabled:'Enabled',capabilityCallable:'Callable',capabilityNoData:'The official API returned no available capabilities',capabilityTechnical:'View official API',capabilityAuth:'Access',capabilityTools:'tools',capabilityResources:'resources',capabilityServiceCount:'services',capabilitySkillCount:'skills',capabilityPluginCount:'plugins',capabilityAppCount:'Apps',capabilityWorkspaceCount:'workspaces',capabilityLoaded:'Loaded'});
Object.assign(T.zh,{attachFile:'添加文件',removeAttachment:'移除附件',pasteFileHint:'点击添加或按 Ctrl+V 粘贴图片或文件',pastedFile:'粘贴的文件',filePasted:'已粘贴附件',attachmentPending:'待上传',attachmentUploaded:'已保存到工作区',uploadingAttachments:'正在上传附件…',uploadFileFailed:'文件上传失败',fileUploadUnsupported:'当前官方 Codex 不支持文件上传',attachmentPathPrompt:UPLOAD_LABELS.zh[0],attachmentCollectionPathPrompt:UPLOAD_LABELS.zh[1]});
Object.assign(T.en,{attachFile:'Add file',removeAttachment:'Remove attachment',pasteFileHint:'Click to add or press Ctrl+V to paste an image or file',pastedFile:'Pasted file',filePasted:'Attachment added',attachmentPending:'Ready to upload',attachmentUploaded:'Saved to workspace',uploadingAttachments:'Uploading attachments…',uploadFileFailed:'File upload failed',fileUploadUnsupported:'This official Codex runtime does not support file uploads',attachmentPathPrompt:UPLOAD_LABELS.en[0],attachmentCollectionPathPrompt:UPLOAD_LABELS.en[1]});
Object.assign(T.zh,{uploadFileTooLarge:'附件超过上传大小上限'});
Object.assign(T.en,{uploadFileTooLarge:'Attachment exceeds the upload size limit'});
Object.assign(T.zh,{workingProcess:'工作过程',workItems:'项',workInProgress:'运行中',workCompleted:'已完成',workQueued:'等待中',steerHint:'运行中发送 = 调整方向',steerLabel:'调整方向',steering:'正在调整方向…',noSteerSupport:'当前官方版本不支持运行中调整',queuedDirection:'已加入调整队列',contextCompacting:'正在压缩上下文',contextCompactDone:'上下文压缩完成',contextCompact:'压缩上下文',contextCompactionNote:'官方正在整理上下文，工作会继续',functionCallOutput:'函数调用结果',processed:'已处理',turnActive:'任务进行中',turnComplete:'任务完成',send:'发送'});
Object.assign(T.en,{workingProcess:'Work process',workItems:'items',workInProgress:'Running',workCompleted:'Completed',workQueued:'Queued',steerHint:'Send while running = redirect',steerLabel:'Redirect',steering:'Redirecting…',noSteerSupport:'This official version does not support live redirection',queuedDirection:'Added to the work queue',contextCompacting:'Compacting context',contextCompactDone:'Context compacted',contextCompact:'Compact context',contextCompactionNote:'The official runtime is organizing context; work will continue',functionCallOutput:'Function call output',processed:'Processed',turnActive:'Task in progress',turnComplete:'Task complete',send:'Send'});
Object.assign(T.zh,{contextUsageLabel:'上下文',contextUsageUsed:'已用',contextUsageRemaining:'剩余',contextUsageWindow:'上限',contextUsageUnknown:'官方尚未返回当前模型的上下文上限',contextUsageSource:'最近一次上游请求输入（含缓存）· 模型窗口',contextUsageOverLimit:'已达到上下文上限',contextUsageCumulative:'累计调用量（非上下文）'});
Object.assign(T.en,{contextUsageLabel:'Context',contextUsageUsed:'Used',contextUsageRemaining:'Remaining',contextUsageWindow:'Limit',contextUsageUnknown:'The official runtime has not returned this model’s context limit',contextUsageSource:'Latest upstream request input (including cache) · model window',contextUsageOverLimit:'Context limit reached',contextUsageCumulative:'Cumulative usage (not context)'});
Object.assign(T.zh,{officialPlan:'执行步骤',officialPlanProgress:'第 {current}/{total} 步',planCompleted:'已完成',planInProgress:'进行中',planPending:'待处理',planSkipped:'已跳过',planFailed:'失败',planStepsCount:'{done}/{total} 步'});
Object.assign(T.en,{officialPlan:'Progress',officialPlanProgress:'Step {current}/{total}',planCompleted:'Completed',planInProgress:'In progress',planPending:'Pending',planSkipped:'Skipped',planFailed:'Failed',planStepsCount:'{done}/{total} steps'});
Object.assign(T.zh,{planModeLabel:'计划',planModeExit:'退出计划模式',planModeExitHint:'清除当前会话的官方计划模式',planModeSyncing:'正在同步计划模式…',planModeSyncFailed:'官方未确认计划模式切换，界面保持原状态',composerPlanModeOff:'退出计划模式',composerPlanModeOffHint:'调用官方接口关闭当前会话的计划模式',composerPlanDisabled:'已退出官方计划模式'});
Object.assign(T.en,{planModeLabel:'Plan',planModeExit:'Exit plan mode',planModeExitHint:'Clear the official plan mode for this thread',planModeSyncing:'Syncing plan mode…',planModeSyncFailed:'The official runtime did not confirm the mode change; the current state was kept',composerPlanModeOff:'Exit plan mode',composerPlanModeOffHint:'Call the official API to turn off plan mode for this thread',composerPlanDisabled:'Exited official plan mode'});
Object.assign(T.zh,{workerTask:'子代理活动',workerWorking:'子代理正在执行',workerStatusCompleted:'已完成',workerStatusFailed:'执行失败',workerStatusTimedOut:'已超时',workerStatusCancelled:'已取消',workerCancel:'停止子代理',workerLatest:'最新动作'});
Object.assign(T.en,{workerTask:'Sub-agent activity',workerWorking:'Sub-agent is working',workerStatusCompleted:'Completed',workerStatusFailed:'Execution failed',workerStatusTimedOut:'Timed out',workerStatusCancelled:'Cancelled',workerCancel:'Stop sub-agent',workerLatest:'Latest action'});
Object.assign(T.zh,{workerDismiss:'关闭子代理结果'});
Object.assign(T.en,{workerDismiss:'Dismiss sub-agent result'});
Object.assign(T.zh,{composerMenuTitle:'输入菜单',composerMenuHint:'↑↓ 选择 · Enter 确认 · Esc 关闭',slashMenu:'官方命令',mentionMenu:'添加到会话',composerNoResults:'没有匹配的官方能力',composerFiles:'文件和文件夹',composerFilesHint:'使用官方文件搜索选择工作区路径',composerGoal:'目标',composerGoalHint:'读取或设置当前会话目标',composerPlanMode:'计划模式',composerPlanModeHint:'使用官方协作模式进入计划模式',composerMcp:'MCP',composerMcpHint:'查看官方 MCP 服务状态',composerSkills:'技能',composerSkillsHint:'查看当前工作区技能',composerPlugins:'插件',composerPluginsHint:'查看已安装插件',composerApps:'已安装 App',composerAppsHint:'查看可用 App',composerApis:'官方接口',composerApisHint:'打开官方方法与事件面板',composerNew:'新建会话',composerNewHint:'创建一个新的官方会话',composerCompact:'压缩上下文',composerCompactHint:'调用官方上下文压缩',composerArchive:'归档当前会话',composerArchiveHint:'调用官方归档接口',composerReload:'刷新当前会话',composerReloadHint:'重新读取官方会话状态',composerFileQuery:'搜索工作区文件或文件夹',composerGoalPrompt:'输入当前会话目标（留空可清除）',composerGoalSaved:'会话目标已更新',composerPlanEnabled:'已切换到官方计划模式',composerMentionUnavailable:'当前官方版本未提供此菜单能力',composerFileSearchUnavailable:'当前官方版本未提供文件搜索',composerFileSearchEmpty:'输入文件名开始搜索',composerPluginMention:'插入插件/能力引用',composerSelectedFile:'已添加文件引用',protocolWorkEvent:'工作事件',protocolWorkEventDetails:'查看协议详情',protocolWorkEventCount:'次',protocolWorkUnknown:'其他官方工作事件',protocolWorkSummary:'已收纳到工作过程'});
Object.assign(T.en,{composerMenuTitle:'Composer menu',composerMenuHint:'↑↓ select · Enter confirm · Esc close',slashMenu:'Official commands',mentionMenu:'Add to thread',composerNoResults:'No matching official capability',composerFiles:'Files and folders',composerFilesHint:'Use the official file search for workspace paths',composerGoal:'Goal',composerGoalHint:'Read or set the current thread goal',composerPlanMode:'Plan mode',composerPlanModeHint:'Use the official collaboration mode for planning',composerMcp:'MCP',composerMcpHint:'View official MCP service status',composerSkills:'Skills',composerSkillsHint:'View skills in the current workspace',composerPlugins:'Plugins',composerPluginsHint:'View installed plugins',composerApps:'Installed Apps',composerAppsHint:'View available Apps',composerApis:'Official APIs',composerApisHint:'Open official methods and events',composerNew:'New thread',composerNewHint:'Create a new official thread',composerCompact:'Compact context',composerCompactHint:'Call the official context compaction method',composerArchive:'Archive current thread',composerArchiveHint:'Call the official archive method',composerReload:'Reload current thread',composerReloadHint:'Reload official thread state',composerFileQuery:'Search workspace files or folders',composerGoalPrompt:'Enter a goal for this thread (blank clears it)',composerGoalSaved:'Thread goal updated',composerPlanEnabled:'Switched to official plan mode',composerMentionUnavailable:'This official version does not expose this menu capability',composerFileSearchUnavailable:'This official version does not expose file search',composerFileSearchEmpty:'Type a filename to search',composerPluginMention:'Insert a plugin/capability reference',composerSelectedFile:'File reference added',protocolWorkEvent:'Work event',protocolWorkEventDetails:'View protocol details',protocolWorkEventCount:'times',protocolWorkUnknown:'Other official work event',protocolWorkSummary:'Collected in the work process'});
Object.assign(T.zh,{historyLoading:'正在加载会话历史…',historyLoaded:'会话历史已加载',historyFallback:'实验版历史接口不可用，已自动切换到稳定读取'});
Object.assign(T.en,{historyLoading:'Loading thread history…',historyLoaded:'Thread history loaded',historyFallback:'Experimental history API unavailable; switched to stable history reads'});
Object.assign(T.zh,{historyTimeout:'官方历史读取超时，请稍后重试',historySearchLoading:'正在搜索完整历史…',gatewayRecovering:'服务连接波动或正在重连，恢复后将自动刷新'});
Object.assign(T.en,{historyTimeout:'The official history read timed out; please try again.',historySearchLoading:'Searching full history…',gatewayRecovering:'Gateway connection interrupted; will refresh automatically once reconnected.'});
Object.assign(T.zh,{approvalOfficial:'官方请求',approvalNeedConfirmation:'需要你的确认',approvalCommandTitle:'允许 Codex 执行命令？',approvalCommandSummary:'Codex 想在当前工作目录中运行一条命令。请确认命令和范围。',approvalFileTitle:'允许 Codex 修改文件？',approvalFileSummary:'Codex 提议修改项目文件。请确认变更范围。',approvalNetworkTitle:'允许访问网络？',approvalNetworkSummary:'Codex 请求访问一个网络地址。请确认目标。',approvalInputTitle:'Codex 需要你的选择',approvalInputSummary:'Codex 正在等待你回答下面的问题。',approvalMcpTitle:'MCP 服务需要确认',approvalMcpSummary:'一个已接入的 MCP 服务请求你的确认或输入。',approvalPermissionTitle:'允许额外权限？',approvalPermissionSummary:'Codex 请求临时或本会话的额外文件/网络权限。',approvalToolTitle:'等待工具返回结果',approvalToolSummary:'这是已配置工具的官方回调，不是普通审批。请返回工具执行结果。',approvalUnknownTitle:'需要处理的官方请求',approvalUnknownSummary:'官方 App Server 发来了一个当前界面没有专用卡片的请求。',approvalReason:'原因',approvalCommandLabel:'命令',approvalWorkspace:'工作目录',approvalFiles:'涉及文件',approvalGrantRoot:'允许范围',approvalServer:'服务',approvalTool:'工具',approvalHost:'目标地址',approvalNetwork:'网络访问',approvalTechnical:'查看官方协议详情',approvalFullResponse:'完整响应 JSON',approvalResponseLabel:'工具返回结果 JSON',approvalSubmitApproval:'提交审批',approvalSubmitResponse:'提交工具结果',approvalAllowOnce:'仅允许这次',approvalDeclineOnce:'拒绝这次',approvalStop:'停止任务',approvalContinue:'继续',approvalHistoryPaging:'官方分页读取',approvalHistoryFullRead:'官方完整历史读取',historyTooLarge:'单个官方历史响应超过 Web 安全上限（128 MiB）；请先让 Codex 压缩上下文，或在“历史完整会话”中按官方分页读取。'});
Object.assign(T.en,{approvalOfficial:'Official request',approvalNeedConfirmation:'Needs your confirmation',approvalCommandTitle:'Allow Codex to run this command?',approvalCommandSummary:'Codex wants to run a command in the current workspace. Review the command and scope.',approvalFileTitle:'Allow Codex to change files?',approvalFileSummary:'Codex proposes changes to project files. Review the change scope.',approvalNetworkTitle:'Allow network access?',approvalNetworkSummary:'Codex requests access to a network destination. Review the target.',approvalInputTitle:'Codex needs your choice',approvalInputSummary:'Codex is waiting for your answers below.',approvalMcpTitle:'MCP service needs confirmation',approvalMcpSummary:'A connected MCP service is requesting confirmation or input.',approvalPermissionTitle:'Allow additional permissions?',approvalPermissionSummary:'Codex requests temporary or session-scoped file or network access.',approvalToolTitle:'Waiting for tool result',approvalToolSummary:'This is an official callback for a configured tool, not a normal approval. Return the tool result.',approvalUnknownTitle:'Official request needs handling',approvalUnknownSummary:'The official App Server sent a request without a dedicated human-facing card yet.',approvalReason:'Reason',approvalCommandLabel:'Command',approvalWorkspace:'Workspace',approvalFiles:'Files involved',approvalGrantRoot:'Allowed scope',approvalServer:'Server',approvalTool:'Tool',approvalHost:'Destination',approvalNetwork:'Network access',approvalTechnical:'View official protocol details',approvalFullResponse:'Full response JSON',approvalResponseLabel:'Tool result JSON',approvalSubmitApproval:'Submit approval',approvalSubmitResponse:'Submit tool result',approvalAllowOnce:'Allow once',approvalDeclineOnce:'Decline',approvalStop:'Stop task',approvalContinue:'Continue',approvalHistoryPaging:'Official paged history',approvalHistoryFullRead:'Official full history read',historyTooLarge:'A single official history response exceeded the 128 MiB Web safety limit; compact the thread or use Full thread history for official page-by-page reading.'});
Object.assign(T.zh,{fullHistory:'历史完整会话',fullHistoryExit:'返回快速会话',historyNeedThread:'请先选择一个会话',historyLoadOlder:'加载更早会话',historyLoadingOlder:'正在加载更早会话…',historyAllLoaded:'已加载全部历史',historyPaged:'快速会话 · 最近 10 条',historyQuickBoundary:'更早内容请进入“历史完整会话”',historyPageLabel:'历史完整会话 · 第 {page} 页',historyMore:'还有更早内容',historyQuickLoading:'最近 10 条正在加载完整内容…',historyItemsLazy:'仅加载本轮记录，不影响正在运行的任务。',historyLoadItems:'加载记录',historyItemsLoading:'正在加载本轮记录',historyItemsLoaded:'工作过程已加载',historyConversationLazy:'按需读取这一轮的消息和工作记录。',historyLoadConversation:'加载内容',historySearchSnippet:'官方匹配摘要'});
Object.assign(T.en,{fullHistory:'Full thread history',fullHistoryExit:'Return to quick view',historyNeedThread:'Select a thread first',historyLoadOlder:'Load older messages',historyLoadingOlder:'Loading older messages…',historyAllLoaded:'All history loaded',historyPaged:'Quick view · 10 most recent turns',historyQuickBoundary:'Open “Full thread history” for older content',historyPageLabel:'Full thread history · Page {page}',historyMore:'Older content is available',historyQuickLoading:'Loading the complete recent 10 turns…',historyItemsLazy:'Reads this turn without interrupting your task.',historyLoadItems:'Load details',historyItemsLoading:'Loading this turn',historyItemsLoaded:'Work process loaded',historyConversationLazy:'Conversation content loads on demand',historyLoadConversation:'Load conversation content',historySearchSnippet:'Official match excerpt'});
Object.assign(T.zh,{modelNames:{'gpt-6.1-sol':'GPT-6.1 Sol','gpt-6.1-terra':'GPT-6.1 Terra','gpt-6-astra':'GPT-6 Astra','gpt-6-sol':'GPT-6 Sol','gpt-6-luna':'GPT-6 Luna','gpt-5.6-sol':'GPT-5.6 Sol','gpt-5.6-terra':'GPT-5.6 Terra','gpt-5.6-luna':'GPT-5.6 Luna','gpt-5.5':'GPT-5.5','gpt-5.4':'GPT-5.4','gpt-5.4-mini':'GPT-5.4 Mini'}});
Object.assign(T.en,{modelNames:{'gpt-6.1-sol':'GPT-6.1 Sol','gpt-6.1-terra':'GPT-6.1 Terra','gpt-6-astra':'GPT-6 Astra','gpt-6-sol':'GPT-6 Sol','gpt-6-luna':'GPT-6 Luna','gpt-5.6-sol':'GPT-5.6 Sol','gpt-5.6-terra':'GPT-5.6 Terra','gpt-5.6-luna':'GPT-5.6 Luna','gpt-5.5':'GPT-5.5','gpt-5.4':'GPT-5.4','gpt-5.4-mini':'GPT-5.4 Mini'}});
Object.assign(T.zh,{completed:'已完成',success:'成功',failed:'失败',inProgress:'进行中',pending:'等待中',autoReview:'自动审核',autoReviewApproved:'自动放行',autoReviewEscalated:'升级确认'});
Object.assign(T.en,{autoReview:'Auto review',autoReviewApproved:'Auto-approved',autoReviewEscalated:'Escalated'});
Object.assign(T.en,{completed:'Completed',success:'Success',failed:'Failed',inProgress:'In progress',pending:'Pending'});
Object.assign(T.zh,{idle:'空闲',notLoaded:'尚未加载',interrupted:'已中断',aborted:'已终止',stopped:'已停止',closed:'已关闭',archived:'已归档'});
Object.assign(T.en,{idle:'Idle',notLoaded:'Not loaded',interrupted:'Interrupted',aborted:'Aborted',stopped:'Stopped',closed:'Closed',archived:'Archived'});
Object.assign(T.zh,{officialEvents:'官方事件',officialEventsHelp:'所有官方服务端通知都会先进入有界事件日志。',clearOfficialEvents:'清空',officialEventsEmpty:'尚未收到官方事件',officialEventTruncated:'超大事件已截断'});
Object.assign(T.en,{officialEvents:'Official events',officialEventsHelp:'Every official server notification enters this bounded event log first.',clearOfficialEvents:'Clear',officialEventsEmpty:'No official events received yet',officialEventTruncated:'Oversized event truncated'});
Object.assign(T.zh,{collectionScopeLabel:'项目集合',collectionHomeEyebrow:'项目集合',collectionEmptyTitle:'在「{name}」中开始构建。',collectionEmptyBody:'新建会话将直接使用这个集合的文件、记忆和开发环境。',collectionStartConversation:'在此集合中新建会话',collectionHomeFootnote:'集合文件 · 共享记忆 · 连续对话'});
Object.assign(T.en,{collectionScopeLabel:'Project collection',collectionHomeEyebrow:'PROJECT COLLECTION',collectionEmptyTitle:'Start building in “{name}”.',collectionEmptyBody:'New conversations use this collection’s files, memory, and development environment.',collectionStartConversation:'Start a conversation here',collectionHomeFootnote:'Collection files · Shared memory · Connected conversations'});
Object.assign(T.zh,{collectionSyncFailed:'项目集合连接异常，会话和模型暂时无法同步。',collectionSyncRetry:'重试同步',configSyncing:'同步中…'});
Object.assign(T.en,{collectionSyncFailed:'The project collection has a connection issue; conversations and models are not syncing.',collectionSyncRetry:'Retry sync',configSyncing:'Syncing…'});
Object.assign(T.zh,{
  connectionRestoring:'正在恢复连接…',historyRecords:'本轮记录',historyConversation:'本轮消息',historySteps:'执行步骤与工具调用',
  historyReading:'加载中',historyPause:'暂停加载',historyPaused:'已暂停',historyPauseTitle:'已暂停加载',
  historyItemsProgress:'已读取 {count} 项',historyItemsRetrying:'正在重试，已读取 {count} 项',
  historyItemsPaused:'已保留 {count} 项，可从上次位置继续。',historyItemsResume:'继续加载',historyItemsFailed:'工作记录加载中断',
  historyLarge:'记录过大',historyDetailsTooLarge:'本轮记录超出读取上限',historySummaryKept:'对话和任务状态不受影响。',
  historyOutputFailed:'读取失败，收起后可重新展开。',historyOutputLoading:'正在读取输出…'
});
Object.assign(T.en,{
  connectionRestoring:'Reconnecting…',historyRecords:'Turn details',historyConversation:'Messages',historySteps:'Steps and tool calls',
  historyReading:'Loading',historyPause:'Pause',historyPaused:'Paused',historyPauseTitle:'Loading paused',
  historyItemsProgress:'{count} items read',historyItemsRetrying:'Retrying with {count} items read',
  historyItemsPaused:'{count} items saved. Resume from here.',historyItemsResume:'Resume',historyItemsFailed:'Couldn’t finish loading',
  historyLarge:'Too large',historyDetailsTooLarge:'This turn exceeds the read limit',historySummaryKept:'Your conversation and task are unaffected.',
  historyOutputFailed:'Couldn’t load this output. Close and reopen to retry.',historyOutputLoading:'Loading output…'
});
T.zh.threadUnavailable='此会话已无法恢复。请从侧栏切换到其他会话，或新建会话。';
T.en.threadUnavailable='This conversation can no longer be restored. Select another conversation or start a new one.';
const tr=k=>T[state.lang][k]||k;
function applyI18n(){document.documentElement.lang=state.lang==='zh'?'zh-CN':'en';if(typeof state.autoScrollEnabled==='boolean')renderAutoScrollToggle();document.querySelectorAll('[data-i18n]').forEach(e=>e.textContent=tr(e.dataset.i18n));document.querySelectorAll('[data-i18n-placeholder]').forEach(e=>e.placeholder=tr(e.dataset.i18nPlaceholder));document.querySelectorAll('[data-i18n-title]').forEach(e=>e.title=tr(e.dataset.i18nTitle));if($('configSyncStatus'))setConfigSyncStatus(state.configSyncStatus||$('configSyncStatus').dataset.state||'configSynced');renderThreads();renderApprovals();renderModelControls();if(state.capabilities)renderCapabilities(state.capabilities);renderCollectionContext();$('statusLine')&&updateStatus()}
const DEFAULT_API_TIMEOUT_MS=45_000;
function turnStartTimeoutMs(){return DEFAULT_API_TIMEOUT_MS}
async function api(path,options={}){
  // A remote collection has a bounded 120s cold-start budget. Its metadata
  // request must outlive that startup; ordinary requests keep their 45s limit.
  const defaultTimeout=path==='/api/meta'&&collectionScopeFromLocation().collection?150_000:DEFAULT_API_TIMEOUT_MS;
  const {signal:callerSignal,timeoutMs=defaultTimeout,...fetchOptions}=options;
  const requestPath=collectionScopedPath(path);
  const controller=new AbortController();let timedOut=false;
  const forwardAbort=()=>controller.abort(callerSignal?.reason);
  if(callerSignal){if(callerSignal.aborted)forwardAbort();else callerSignal.addEventListener('abort',forwardAbort,{once:true})}
  const timeout=Number(timeoutMs),limit=Number.isFinite(timeout)?Math.max(0,timeout):DEFAULT_API_TIMEOUT_MS;
  const timer=limit?window.setTimeout(()=>{timedOut=true;controller.abort()},limit):null;
  try{
    const requestedAt=performance.now(),r=await fetch(requestPath,{credentials:'same-origin',...fetchOptions,signal:controller.signal,headers:{...(fetchOptions.body?{'Content-Type':'application/json'}:{}),...(fetchOptions.headers||{})}});
    // Unscoped management routes may execute on a different host. Only the
    // runtime-scoped API and its fresh SSE frames can calibrate this clock.
    if(['/api/meta','/api/rpc','/api/methods','/api/control','/api/context-settings','/api/model-settings','/api/sandbox-sessions'].includes(path))runtimeClock.observeResponse(r,requestedAt);
    let body;try{body=await r.json()}catch(error){if(controller.signal.aborted)throw error;const invalid=new Error('Incomplete or invalid gateway response');invalid.code='CWEB_INVALID_RESPONSE';invalid.status=r.ok?502:r.status;invalid.cause=error;throw invalid}
    if(!r.ok){const e=new Error(body.message||body.error||`HTTP ${r.status}`);e.status=r.status;e.body=body;e.code=typeof body.error==='string'?body.error:body.code;throw e}return body;
  }catch(error){
    if(timedOut){const e=new Error(`Gateway request timed out: ${requestPath}`);e.code='CWEB_HTTP_TIMEOUT';e.status=504;e.cause=error;throw e}
    throw error;
  }finally{if(timer)window.clearTimeout(timer);callerSignal?.removeEventListener('abort',forwardAbort)}
}
async function rpc(method,params={},options={}){
  const {clientRequestId:explicitId,...requestOptions}=options;
  if(method==='turn/start'&&requestOptions.timeoutMs==null)requestOptions.timeoutMs=turnStartTimeoutMs(params.threadId,params.model);
  const clientRequestId=explicitId||((method==='turn/start'||method==='turn/steer')?params.clientUserMessageId:'');
  const input={...params};
  if(clientRequestId&&!hasRequestField(method,'clientUserMessageId'))delete input.clientUserMessageId;
  const navigation = state.navigationGeneration, threadId = String(input.threadId || '');
  const initialActiveTurn = state.activeTurnId, initialOfficialTurn = state.officialActiveTurnId;
  const sameSelection = () => threadId && !state.homeView
    && state.navigationGeneration === navigation && sameThread(state.currentThread?.id, threadId);
  try {
    const result = (await api('/api/rpc',{method:'POST',body:JSON.stringify({method,params:input,...(clientRequestId?{clientRequestId}:{})}),headers:{'X-Cweb-History-Assets':'1'},...requestOptions})).result;
    if (method === 'thread/read' && sameSelection() && state.unavailableThreadId === threadId) {
      state.unavailableThreadId = '';
      updateStatus();
    }
    return result;
  } catch (error) {
    if (error?.status === 404 && error.code === 'THREAD_UNAVAILABLE'
        && threadId && error.body?.threadId === threadId) {
      error.message = tr('threadUnavailable');
      const newerActivity = (state.activeTurnId && state.activeTurnId !== initialActiveTurn)
        || (state.officialActiveTurnId && state.officialActiveTurnId !== initialOfficialTurn);
      if (sameSelection() && !newerActivity) markCurrentThreadUnavailable(threadId);
    }
    throw error;
  }
}

function markCurrentThreadUnavailable(threadId) {
  state.unavailableThreadId = threadId;
  forgetLocalTurn(threadId);
  state.activeTurnId = null;
  state.officialActiveTurnId = null;
  state.officialThreadActive = false;
  state.threadReadOnly = false;
  state.threadReadOnlyThreadId = '';
  state.queuedDirections = 0;
  resetContextCompaction();
  const status = { type: 'notLoaded' };
  state.currentThread.status = status;
  const listed = state.threads?.find(thread => sameThread(thread?.id, threadId));
  if (listed) listed.status = status;
  // Keep any ambiguous submission and its recovery record. The operation's
  // own handler is responsible for restoring drafts rejected before acceptance.
  renderThreads();
  renderWriteControls();
  updateStatus();
}
const respond=(id,result)=>api('/api/respond',{method:'POST',body:JSON.stringify({id,result})});
const respondError=(id,error)=>api('/api/respond',{method:'POST',body:JSON.stringify({id,error})});
const hasRequest=m=>Boolean(state.methods?.requests?.some(x=>x.method===m));
const hasRequestField=(method,field)=>Boolean(state.methods?.requests?.find(x=>x.method===method)?.parameterNames?.includes(field));
setMcpAppContextReader(()=>({threadId:state.currentThread?.id||'',navigationGeneration:state.navigationGeneration,renderSerial:state.threadRenderSerial,homeView:state.homeView}));
function toast(text,kind='',action=null,options=null){
  const region=$('toastRegion');
  if(!region)return null;
  const opts=options&&typeof options==='object'?options:{};
  if(opts.singletonClass){
    for(const prev of region.querySelectorAll(`.toast.${CSS.escape(opts.singletonClass)}`))prev.remove();
  }
  if(!kind&&!action&&!opts.title){for(const prev of region.querySelectorAll('.toast:not(.error):not(.warning)'))if(!prev.querySelector('.toast-action'))prev.remove()}
  const classes=['toast',kind,opts.title?'toast-rich':'',opts.singletonClass||''].filter(Boolean).join(' ');
  const node=el('div',classes);
  node.setAttribute('role',kind==='error'?'alert':'status');
  const close=el('button','toast-close','×');
  close.type='button';
  close.setAttribute('aria-label',state.lang==='zh'?'关闭提示':'Dismiss notification');
  let dismissTimer=null,remaining=Math.max(1500,Number(opts.durationMs||(action?10_000:kind==='error'?8000:kind==='warning'?5000:2600))),startedAt=Date.now();
  const clearTimer=()=>{if(dismissTimer){clearTimeout(dismissTimer);dismissTimer=null}};
  const removeNode=()=>{clearTimer();node.remove()};
  const armTimer=()=>{clearTimer();startedAt=Date.now();dismissTimer=setTimeout(removeNode,remaining)};
  const pauseTimer=()=>{if(!dismissTimer)return;remaining=Math.max(1600,remaining-(Date.now()-startedAt));clearTimer()};
  close.onclick=removeNode;
  const buildAction=(spec,cls,removeOnComplete=true)=>{
    if(!spec?.run)return null;
    const button=el('button',cls,spec.label);
    button.type='button';
    button.onclick=async()=>{
      if(button.disabled)return;
      button.disabled=true;
      try{await spec.run();if(removeOnComplete)removeNode();else button.disabled=false}
      catch(error){button.disabled=false;toast(error.message,'error')}
    };
    return button;
  };
  const controls=el('div','toast-controls');
  const secondaryBtn=buildAction(opts.secondaryAction,'toast-secondary-action',Boolean(opts.secondaryAction?.dismiss));
  const primaryBtn=buildAction(action,'toast-action',action?.dismiss!==false);
  if(secondaryBtn)controls.append(secondaryBtn);
  if(primaryBtn)controls.append(primaryBtn);
  controls.append(close);
  if(opts.title){
    const head=el('div','toast-head'),headLeft=el('div','toast-head-left');
    const titleEl=el('strong','toast-title',opts.title);
    headLeft.append(titleEl);
    if(opts.meta)headLeft.append(el('span','toast-meta',opts.meta));
    head.append(headLeft,controls);
    const copy=el('span','toast-copy',text);
    node.append(head,copy);
  }else{
    node.append(el('span','toast-copy',text),controls);
  }
  node.addEventListener('mouseenter',pauseTimer);
  node.addEventListener('mouseleave',armTimer);
  node.addEventListener('focusin',pauseTimer);
  node.addEventListener('focusout',()=>{if(!node.contains(document.activeElement))armTimer()});
  region.append(node);
  armTimer();
  return node;
}
function shortDate(v){if(!v)return'';const ms=v>1e10?v:v*1000;try{return new Intl.DateTimeFormat(state.lang==='zh'?'zh-CN':'en',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(ms))}catch{return''}}
function threadTitle(t){return t?.name||t?.title||t?.preview||tr('newThread')}
function threadStatus(t){return String(t?.status?.type||t?.status||'').toLowerCase()}
function threadStatusLabel(t){const raw=threadStatus(t);return statusLabel(raw)||raw}
function workspacePathDisplay(value){const full=String(value||'').trim();if(!full)return{full:'',label:'—'};const normalized=full.replace(/[\\/]+$/,'');const parts=normalized.split(/[\\/]/).filter(Boolean);return{full,label:parts.at(-1)||normalized||full}}
function collectionContextName(){
  if(!state.homeView&&state.currentThread?.collectionId){
    return String(state.currentThread.collectionName||window.__cwebCollectionNames?.[state.currentThread.collectionId]||'').trim();
  }
  return '';
}
function setWorkspaceHeader(value){
  const node=$('workspaceHeader');if(!node)return;
  const activeColId=!state.homeView&&state.currentThread?.collectionId?String(state.currentThread.collectionId):'';
  const collectionName=collectionContextName(),badge=$('collectionContextBadge');
  if(badge){
    const label=activeColId?(collectionName||tr('collectionScopeLabel')):'';
    badge.textContent=label?`📁 ${label}`:'';
    badge.dataset.collectionId=activeColId;
    badge.title=activeColId?(state.lang==='zh'?`项目集合：${label}（点击编辑指令与记忆）`:`Collection: ${label} (click to edit instructions & memory)`):'';
    badge.classList.toggle('hidden',!label);
    badge.classList.toggle('is-clickable',Boolean(activeColId));
    badge.setAttribute('aria-hidden',String(!label));
    if(activeColId)badge.setAttribute('aria-label',`${tr('collectionScopeLabel')}: ${label}`);
    else badge.removeAttribute('aria-label');
    if(!badge.__cwebClickBound){
      badge.__cwebClickBound=true;
      badge.addEventListener('click',()=>{
        const cid=String(badge.dataset.collectionId||'').trim();
        if(cid)window.dispatchEvent(new CustomEvent('cweb:open-collection-memory',{detail:{id:cid}}));
      });
    }
  }
  node.classList.remove('hidden');node.removeAttribute('aria-hidden');const display=workspacePathDisplay(value);node.textContent=display.label;node.dataset.path=display.full;if(display.full){node.title=display.full;node.setAttribute('aria-label',`${tr('workspace')}: ${display.full}`)}else{node.removeAttribute('title');node.setAttribute('aria-label',tr('workspace'))}
}
function setHeaderStatus(value){const node=$('statusLine');if(!node)return;const human=String(value||'—');const schema=state.meta?.schema||{},technical=[schema.codexVersion,schema.experimental?tr('experimental'):tr('stable')].filter(Boolean).join(' · ');node.textContent=human;node.title=technical;node.setAttribute('aria-label',human);const dot=$('connectionDot');if(dot){dot.title=technical;dot.setAttribute('aria-label',human)}}
function isActiveOfficialStatus(value){return isOfficialActiveStatus(value)}
function normalizeThreads(r){return r?.data||r?.threads||r?.items||(Array.isArray(r)?r:[])}
state.threadListInFlight=state.threadListInFlight||null;
state.threadListRefreshQueued=Boolean(state.threadListRefreshQueued);
async function refreshThreads(){
  state.threadListSerial=(state.threadListSerial||0)+1;
  if(state.threadListInFlight){state.threadListRefreshQueued=true;return state.threadListInFlight}
  const task=(async()=>{
    let result=false;
    do{
      state.threadListRefreshQueued=false;
      const serial=state.threadListSerial,view=Boolean(state.archivedView);
      try{
        const r=await rpc('thread/list',{limit:100,archived:view,sortKey:'updated_at',sortDirection:'desc'});
        if(serial===state.threadListSerial&&view===Boolean(state.archivedView)){state.threads=normalizeThreads(r);state.threadsLoaded=true;state.threadListError=false;setCollectionSyncFailure('threads',null);renderThreads();result=true}
      }catch(error){if(serial===state.threadListSerial){state.threadListError=true;window.dispatchEvent(new CustomEvent('cweb:threads-updated'));setCollectionSyncFailure('threads',error);console.warn(error)}}
    }while(state.threadListRefreshQueued);
    return result;
  })();
  state.threadListInFlight=task;
  try{return await task}
  finally{if(state.threadListInFlight===task)state.threadListInFlight=null}
}
function renderThreads(){const root=$('threadList');if(!root)return;const q=$('threadSearch')?.value.trim().toLowerCase()||'';const list=state.threads.filter(t=>!q||threadTitle(t).toLowerCase().includes(q)||String(t.id||'').toLowerCase().includes(q)||String(t.collectionName||'').toLowerCase().includes(q));const nodes=list.map(t=>{const d=document.createElement('div');d.dataset.threadId=String(t.id);d.className='thread'+(state.currentThread?.id===t.id?' active':'');d.setAttribute('role','listitem');const title=document.createElement('div');title.className='thread-title';title.textContent=threadTitle(t);const meta=document.createElement('div');meta.className='thread-meta';const dot=document.createElement('span');dot.className='thread-status-dot'+(isActiveOfficialStatus(t?.status)?' running':'');const rawStatus=threadStatus(t),labelStatus=threadStatusLabel(t),txt=document.createElement('span');txt.textContent=[labelStatus,shortDate(t.updatedAt||t.createdAt)].filter(Boolean).join(' · ');if(rawStatus&&rawStatus!==labelStatus)txt.title=rawStatus;txt.setAttribute('aria-label',labelStatus||tr('status'));meta.append(dot,txt);const row=document.createElement('button');row.type='button';row.className='thread-row-copy';row.append(title,meta);const actions=document.createElement('div');actions.className='thread-menu-wrap';const menuButton=document.createElement('button');menuButton.type='button';menuButton.className='thread-menu-button';menuButton.textContent='···';menuButton.title=tr('threadMenu');menuButton.setAttribute('aria-label',tr('threadMenu'));const menu=document.createElement('div');menu.className='thread-menu hidden';const addAction=(key,method,handler,danger=false)=>{const button=document.createElement('button');button.type='button';button.className=danger?'thread-menu-action danger':'thread-menu-action';button.textContent=tr(key);button.disabled=!canWebWrite(t?.id)||!hasRequest(method)||state.threadOperationBusy?.has(String(t?.id||''));button.onclick=async event=>{event.stopPropagation();menu.classList.add('hidden');if(button.disabled)return;await handler(t)};menu.append(button)};if(state.archivedView)addAction('unarchiveThread','thread/unarchive',unarchiveThread);else addAction('archiveThread','thread/archive',archiveThread);addAction('renameThread','thread/name/set',renameThread);if(!state.archivedView&&!(typeof sandboxInfoForThread==='function'&&sandboxInfoForThread(t)))addAction('rolloverThread','thread/start',rolloverThread);addAction('deleteThread','thread/delete',deleteThread,true);menuButton.onclick=event=>{event.stopPropagation();document.querySelectorAll('.thread-menu:not(.hidden)').forEach(node=>{if(node!==menu)node.classList.add('hidden')});menu.classList.toggle('hidden')};actions.append(menuButton,menu);d.append(row,actions);d.onclick=()=>{closeMobileSidebar();selectThread(t.id)};return d});if(!nodes.length){const e=document.createElement('div');e.className='thread-meta';e.style.padding='12px';e.textContent=tr(state.archivedView?'noArchivedThreads':'noThreads');nodes.push(e)}root.replaceChildren(...nodes);const section=$('threadSectionLabel');if(section)section.textContent=state.archivedView?tr('archivedSection'):collectionScopeFromLocation().collection?(state.lang==='zh'?'会话':'Conversations'):tr('recents');const archiveButton=$('archivedThreads');if(archiveButton){archiveButton.setAttribute('aria-pressed',String(Boolean(state.archivedView)));archiveButton.classList.toggle('active',Boolean(state.archivedView));const label=$('archivedThreadsLabel');if(label)label.textContent=tr(state.archivedView?'backToRecents':'archivedThreads')}}
function inferActiveTurnId(thread){return inferOfficialActiveTurnId(thread)}
function turnActiveForUi(turn){const id=String(turn?.id||'');return Boolean(id&&(id===String(state.activeTurnId||'')||id===String(state.officialActiveTurnId||'')))}
function textFromContent(content){if(!Array.isArray(content))return'';return content.map(x=>typeof x==='string'?x:(x?.text||x?.input_text||x?.output_text||x?.path||'')).filter(Boolean).join('\n')}
function el(tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}
function richText(text,options={}){return renderMarkdown(text,{tr,lang:state.lang,openCodeBlocks:options?.openCodeBlocks,streaming:options?.streaming})}
function itemKey(item){return item?.id||`${item?.type||'item'}-${Math.random().toString(36).slice(2)}`}
function statusKey(status){return officialStatusKey(status)}
function statusLabel(status){const key=statusKey(status),map={completed:'completed',complete:'completed',done:'completed',success:'success',succeeded:'completed',failed:'failed',error:'failed',inprogress:'inProgress',running:'inProgress',active:'inProgress',working:'inProgress',progress:'inProgress',pending:'pending',queued:'pending',idle:'idle',ready:'ready',inactive:'idle',notloaded:'notLoaded',interrupted:'interrupted',aborted:'aborted',cancelled:'stopped',canceled:'stopped',stopped:'stopped',closed:'closed',archived:'archived'};return map[key]?tr(map[key]):String(status?.type||status||'')}
function shortText(value,max=88){const text=String(value||'').replace(/\s+/g,' ').trim();return text.length>max?`${text.slice(0,max-1)}…`:text}
function activityFact(label,value){const row=el('div','activity-fact');row.append(el('span','fact-label',label),el('span','fact-value',String(value)));return row}
function addTechnical(parent,label,node){const details=el('details','technical-details');details.append(el('summary','',label),node);parent.append(details);return details}
function addTechnicalText(parent,label,text,cls='generic-json'){return addTechnical(parent,label,el('pre',cls,String(text||'')))}
function activity(title,subtitle='',status='',options={}){const card=el('details','activity-card item');const head=el('summary','activity-head');const left=el('div','activity-title');const copy=el('span','activity-copy');if(options.kicker)copy.append(el('span','activity-kicker',options.kicker));copy.append(el('strong','activity-title-text',title));if(subtitle)copy.append(el('span','activity-subtitle',subtitle));left.append(el('span','activity-icon',options.icon||'›'),copy);const meta=el('div','activity-meta');if(status)meta.append(el('span',`status-badge ${statusKey(status)}`,statusLabel(status)));head.append(left,meta);const body=el('div','activity-body');card.append(head,body);return{card,body,meta}}
function methodInfo(item){const raw=String(item?.method||'');const named={'initialize':['初始化协议','Initialize protocol'],'thread/start':['新建会话','New thread'],'thread/read':['读取会话','Read thread'],'thread/list':['会话列表','Thread list'],'thread/turns/list':['读取任务历史','List turns'],'thread/items/list':['读取工作过程','List work items'],'thread/searchOccurrences':['搜索会话内容','Search thread occurrences'],'thread/resume':['恢复会话','Resume thread'],'thread/archive':['归档会话','Archive thread'],'thread/delete':['删除会话','Delete thread'],'thread/compact/start':['压缩上下文','Compact context'],'thread/settings/update':['更新会话设置','Update thread settings'],'turn/start':['发送任务','Start turn'],'turn/interrupt':['停止任务','Stop turn'],'turn/plan/updated':['更新官方计划','Update official plan'],'model/list':['可用模型','Available models'],'account/read':['账号状态','Account status'],'account/rateLimits/read':['读取额度','Read rate limits'],'account/usage/read':['读取用量','Read usage'],'config/read':['读取配置','Read configuration'],'config/batchWrite':['保存配置','Save configuration'],'config/value/write':['保存配置项','Write configuration value'],'mcpServer/tool/call':['调用 MCP 工具','Call MCP tool'],'mcpServer/resource/read':['读取界面资源','Read UI resource'],'mcpServerStatus/list':['MCP 服务状态','MCP server status'],'skills/list':['读取技能','List skills'],'plugin/list':['读取插件','List plugins'],'app/installed':['读取已安装 App','List installed Apps'],'fuzzyFileSearch':['模糊搜索文件','Fuzzy file search']};const scopes={thread:['会话','Thread'],threadSection:['会话分区','Thread section'],turn:['任务','Turn'],item:['条目','Item'],skills:['技能','Skills'],hooks:['Hooks','Hooks'],marketplace:['扩展市场','Marketplace'],plugin:['插件','Plugins'],app:['应用','Apps'],fs:['文件系统','File system'],model:['模型','Model'],modelProvider:['模型提供方','Model provider'],review:['审查','Review'],experimentalFeature:['实验功能','Experimental feature'],permissionProfile:['权限配置','Permission profile'],mcpServer:['MCP 服务','MCP server'],mcpServerStatus:['MCP 服务状态','MCP server status'],windowsSandbox:['Windows 沙箱','Windows sandbox'],account:['账号','Account'],feedback:['反馈','Feedback'],command:['命令','Command'],config:['配置','Configuration'],externalAgentConfig:['外部代理配置','External agent config'],configRequirements:['配置要求','Config requirements'],initialize:['协议','Protocol']};const labels={start:['启动','Start'],resume:['恢复','Resume'],fork:['复制','Fork'],archive:['归档','Archive'],delete:['删除','Delete'],unsubscribe:['取消订阅','Unsubscribe'],set:['设置','Set'],get:['获取','Get'],clear:['清除','Clear'],update:['更新','Update'],move:['移动','Move'],compact:['压缩','Compact'],shellCommand:['执行 Shell 命令','Shell command'],approveGuardianDeniedAction:['处理安全拦截','Handle guardian denial'],rollback:['回滚','Rollback'],list:['查看列表','List'],create:['创建','Create'],read:['读取','Read'],inject_items:['注入条目','Inject items'],extraRoots:['附加目录','Extra roots'],add:['添加','Add'],remove:['移除','Remove'],upgrade:['升级','Upgrade'],installed:['已安装内容','Installed items'],skill:['技能','Skill'],share:['分享','Share'],save:['保存','Save'],updateTargets:['更新目标','Update targets'],checkout:['检出','Checkout'],readFile:['读取文件','Read file'],writeFile:['写入文件','Write file'],createDirectory:['创建目录','Create directory'],getMetadata:['读取元数据','Read metadata'],readDirectory:['读取目录','Read directory'],copy:['复制','Copy'],watch:['开始监视','Watch'],unwatch:['停止监视','Unwatch'],write:['写入','Write'],install:['安装','Install'],uninstall:['卸载','Uninstall'],steer:['调整任务','Steer'],interrupt:['停止','Interrupt'],capabilities:['能力','Capabilities'],enablement:['启用状态','Enablement'],oauth:['OAuth','OAuth'],reload:['重载','Reload'],tool:['工具','Tool'],call:['调用','Call'],setupStart:['启动设置','Start setup'],readiness:['就绪状态','Readiness'],login:['登录','Log in'],cancel:['取消','Cancel'],logout:['退出登录','Log out'],rateLimits:['速率限制','Rate limits'],rateLimitResetCredit:['速率重置额度','Rate-limit reset credit'],consume:['消耗','Consume'],usage:['用量','Usage'],workspaceMessages:['工作区消息','Workspace messages'],sendAddCreditsNudgeEmail:['发送充值提醒','Send credits nudge'],upload:['上传','Upload'],exec:['执行','Execute'],terminate:['终止','Terminate'],resize:['调整大小','Resize'],detect:['探测','Detect'],import:['导入','Import'],recordHistory:['记录历史','Record history'],readHistories:['读取历史','Read histories'],value:['配置项','Value'],batchWrite:['批量写入','Batch write'],requirements:['配置要求','Requirements'],fuzzyFileSearch:['模糊搜索文件','Fuzzy file search']};const humanize=token=>{const clean=String(token||'').replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]/g,' ').trim();return[clean||'接口',clean||'API']};const parts=raw.split('/'),scope=scopes[parts[0]]||humanize(parts[0]),middle=parts.slice(1,-1).map(x=>labels[x]||humanize(x)).reduce((acc,x)=>[acc[0]?`${acc[0]}${x[0]}`:x[0],acc[1]?`${acc[1]} ${x[1]}`:x[1]],['','']),action=labels[parts.at(-1)]||humanize(parts.at(-1)),lang=state.lang==='zh'?0:1;let title=named[raw]?.[lang];if(!title){const subject=middle[lang]?`${scope[lang]}${lang===0?'':' '}${middle[lang]}`:scope[lang];title=`${subject} · ${action[lang]}`}return{raw,title,group:scope[lang]}}
function readableMethodInfo(item){const base=methodInfo(item);if(state.lang!=='zh')return base;const replacements={name:'名称',goal:'目标',metadata:'元数据',section:'分区',loaded:'加载状态',unarchive:'取消归档',clear:'清除',move:'移动',shellCommand:'Shell 命令',approveGuardianDeniedAction:'安全拦截处理',rollback:'回滚',inject_items:'注入条目'};let title=base.title;for(const [from,to] of Object.entries(replacements))title=title.replaceAll(from,to);return{...base,title}}
function itemLabel(type){const keys={commandExecution:'command',fileChange:'files',mcpToolCall:'tool',dynamicToolCall:'dynamicTool',hookPrompt:'hookPrompt',collabAgentToolCall:'collaboration',subAgentActivity:'subAgent',webSearch:'webSearch',imageView:'imageView',imageGeneration:'imageGeneration',sleep:'sleeping',enteredReviewMode:'reviewMode',exitedReviewMode:'reviewMode',contextCompaction:'compacted',functionCallOutput:'functionCallOutput'};return keys[type]?tr(keys[type]):String(type||'Item')}
function changeLabel(kind){const key=String(kind?.type||kind||'').toLowerCase();return key.includes('add')||key==='create'?tr('added'):key.includes('delete')||key.includes('remove')?tr('deleted'):tr('modified')}
function setStreamText(id,kind,text){if(id)state.streamText.set(`${id}:${kind}`,String(text||''))}
function getStreamText(id,kind,fallback=''){return state.streamText.get(`${id}:${kind}`)??String(fallback||'')}
Object.assign(T.zh,{copyMessage:'复制消息',copyCode:'复制代码',copySuccess:'已复制',copyFailure:'复制失败，请允许剪贴板访问，或选中文字手动复制。',copyNoText:'暂无可复制的文字',copyImages:'[图片 ×{count}]'});
Object.assign(T.en,{copyMessage:'Copy message',copyCode:'Copy code',copySuccess:'Copied',copyFailure:'Copy failed. Allow clipboard access, or select the text and copy manually.',copyNoText:'No text to copy',copyImages:'[Images ×{count}]'});
function messageCopyActions(){const actions=el('div','message-actions'),button=el('button','message-copy',tr('copy'));button.type='button';button.dataset.copyMessage='1';button.dataset.i18n='copy';button.dataset.i18nTitle='copyMessage';button.title=tr('copyMessage');actions.append(button);return actions}
function messageCopyText(node){if(node?.classList.contains('agent'))return getStreamText(node.dataset.itemId,'agent','');const text=node?.dataset.rawUserText||node?.querySelector('.message-text')?.textContent||'',count=node?.querySelectorAll('.message-image').length||0;return text||(count?tr('copyImages').replace('{count}',String(count)):'')}
function loadedConversationCopyText(turn=null){if(!state.currentThread?.id||state.homeView||$('timeline').classList.contains('hidden'))return'';const nodes=[...$('timeline').querySelectorAll('.turn-block > .message.item')].filter(node=>!turn?.id||String(node.closest('.turn-block').dataset.turnId)===String(turn.id));return conversationText(nodes.map(node=>({role:node.classList.contains('user')?'user':'assistant',text:messageCopyText(node)})),{user:tr('user'),assistant:tr('agent')})}
async function copyLoadedConversation(turn=null){const text=loadedConversationCopyText(turn);if(!text)throw new Error(tr('copyNoText'));try{await copyText(text)}catch{throw new Error(tr('copyFailure'))}toast(tr('copySuccess'));return true}
// Delegation also covers cloned optimistic bubbles and lazy/streamed content.
$('timeline').addEventListener('click',async event=>{
  const button=event.target.closest?.('[data-copy-message],[data-copy-code]');if(!button||!$('timeline').contains(button))return;
  event.preventDefault();event.stopPropagation();if(button.dataset.copying)return;
  const text=button.hasAttribute('data-copy-code')?button.closest('.code-block')?.querySelector('code')?.textContent||'':messageCopyText(button.closest('.message'));
  if(!text){toast(tr('copyNoText'),'warning');return}button.dataset.copying='1';button.setAttribute('aria-busy','true');
  try{await copyText(text);const feedback={};button._copyFeedback=feedback;button.textContent=tr('copySuccess');window.setTimeout(()=>{if(button._copyFeedback===feedback){button.textContent=tr('copy');delete button._copyFeedback}},1800)}catch{toast(tr('copyFailure'),'error')}finally{delete button.dataset.copying;button.removeAttribute('aria-busy')}
});
function userImageUrl(value){const url=String(value||'');return /^\/api\/history-assets\/[a-f0-9]{64}\.(?:png|jpeg|webp|gif|bmp)(?:\?|$)/.test(url)?url:/^(data:image\/(?:png|jpe?g|webp|gif|bmp);|blob:|https?:\/\/)/i.test(url)?url:''}
function userContent(item){
  const content=Array.isArray(item?.content)?item.content:[],text=[],images=[];
  for(const value of content){
    if(typeof value==='string'){text.push(value);continue}
    const type=String(value?.type||'').toLowerCase();
    if(type==='localimage'&&typeof value.path==='string'&&value.path&&value.path.length<=32768){
      images.push({localPath:value.path});
      continue;
    }
    const url=userImageUrl(value?.image_url||value?.url);
    if(url&&(type==='input_image'||type==='image')){images.push(url);continue}
    const part=value?.text||value?.input_text||value?.output_text;
    if(part)text.push(part);else if(value?.path&&type!=='localimage')text.push(value.path);
  }
  return{text:text.join('\n')||item?.text||'',images};
}
// Native events carry localImage paths. Match HistoryAssets.localReference
// without exposing the path in the URL or waiting for a history reload.
async function loadLocalUserImage(image,filePath){
  const scope=collectionScopeFromLocation();
  image.addEventListener('error',()=>image.remove(),{once:true});
  try{
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(filePath));
    const key=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
    image.src=appendCollectionScope('/api/history-assets/local-'+key,scope);
  }catch{image.remove()}
}
function renderVoiceDelegationBubble(bubble,delegation){
  bubble.classList.add('voice-delegation-bubble');
  const isEn=state.lang==='en';
  const badge=el('div','voice-delegation-badge');
  badge.innerHTML='<svg class="voice-inline-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 10v4"/><path d="M9 6v12"/><path d="M13 3v18"/><path d="M17 7v10"/><path d="M21 10v4"/></svg>';
  const badgeLabel=el('span','voice-delegation-badge-label',isEn?'Voice handoff':'语音转交');
  badgeLabel.dataset.uiZh='语音转交';
  badgeLabel.dataset.uiEn='Voice handoff';
  badge.append(badgeLabel);
  bubble.append(badge);
  if(delegation.input){
    bubble.append(el('div','message-text voice-delegation-input',delegation.input));
  }
  if(delegation.entries.length||delegation.transcriptRaw){
    const ctx=el('details','voice-delegation-context');
    const summary=el('summary','voice-delegation-context-summary');
    const count=delegation.entries.length;
    const zhLabel=count?`语音上下文 · ${count} 条`:'语音上下文';
    const enLabel=count?`Voice context · ${count} ${count===1?'line':'lines'}`:'Voice context';
    const summaryLabel=el('span','voice-delegation-context-label',isEn?enLabel:zhLabel);
    summaryLabel.dataset.uiZh=zhLabel;
    summaryLabel.dataset.uiEn=enLabel;
    summary.append(summaryLabel);
    const list=el('div','voice-transcript-list');
    if(delegation.entries.length){
      for(const entry of delegation.entries){
        const row=el('div',`voice-transcript-row is-${entry.role}`);
        const isUser=entry.role==='user';
        const roleLabel=isUser?(isEn?'You':'你'):(entry.role==='assistant'?'Codex':(entry.label||(isEn?'Note':'记录')));
        const roleNode=el('span','voice-transcript-role',roleLabel);
        if(isUser){roleNode.dataset.uiZh='你';roleNode.dataset.uiEn='You'}
        row.append(roleNode,el('span','voice-transcript-text',entry.text));
        list.append(row);
      }
    }else{
      list.append(el('div','voice-transcript-raw',delegation.transcriptRaw));
    }
    ctx.append(summary,list);
    bubble.append(ctx);
  }
}
function renderUser(item) {
  const n = el('div','message user item'), bubble = el('div','message-bubble');
  n.dataset.itemId = itemKey(item);
  const content = userContent(item);
  if (content.text) n.dataset.rawUserText = content.text;
  const { text, files } = splitUploadFooter(content.text);
  const delegation = text ? parseRealtimeDelegation(text) : null;
  if (delegation) {
    n.classList.add('is-voice-delegation');
    renderVoiceDelegationBubble(bubble, delegation);
  } else if (text) bubble.append(el('div','message-text',text));
  if (content.images.length || files.length) {
    const gallery = new ConversationGallery(document, state.lang);
    // A single upload can be present both in the prompt footer and as a
    // native localImage (or its authenticated history URL after reloading).
    const images = [...content.images];
    for (const file of files) {
      let fallback = '';
      if (fileType(file.name).kind === 'image') {
        let index = images.findIndex(image => image.localPath === file.path);
        if (index < 0) index = images.findIndex(image => typeof image === 'string' && /^(?:data:image\/|blob:|\/api\/history-assets\/)/i.test(image));
        if (index >= 0) {
          const [image] = images.splice(index, 1);
          if (typeof image === 'string') fallback = image;
        }
      }
      gallery.add(file, file.name, fallback);
    }
    const cards = gallery.cards();
    if (cards) bubble.append(cards);
    for (const url of images) {
      const image = document.createElement('img');
      image.className = 'message-image';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.alt = tr('attachImage');
      gallery.enableImage(image, image.alt);
      bubble.append(image);
      if (typeof url === 'string') image.src = url;
      else loadLocalUserImage(image, url.localPath);
    }
  }
  n.append(el('div','message-label',tr('user')), bubble, messageCopyActions());
  return n;
}
function companionLocalize(zh,en){return state.lang==='zh'?zh:en}
function companionProviderDisplay(provider){return companions[provider]?.name||String(provider||'')}
function renderAgent(item){
  const id=itemKey(item), n=el('div','message agent item');
  n.dataset.itemId=id;
  if(item?.phase)n.dataset.phase=String(item.phase);
  if(item?.companion && Object.hasOwn(companions,item.companion)){
    renderTaskReply(n,item);
    return n;
  }
  if(item?.streaming)n.classList.add('is-streaming');
  const body=el('div','message-body');
  body.dataset.streamTarget='agent';
  setStreamText(id,'agent',item.text||'');
  body.replaceChildren(richText(item.text||'',{streaming:Boolean(item?.streaming)}));
  n.append(el('div','message-label',tr('agent')),body,messageCopyActions());
  return n;
}

function bindTaskTurn(node,item){
  node.dataset.companion=item.companion;
  node.dataset.remoteThread=item.remoteThreadId||item.run?.thread_id||'';
  node.dataset.remoteTurn=item.remoteTurnId||item.run?.turn_id||'';
}

function sameTaskTurn(node,source){
  return source.dataset.remoteTurn && source.dataset.remoteThread &&
    node.dataset.companion===source.dataset.companion &&
    node.dataset.remoteThread===source.dataset.remoteThread && node.dataset.remoteTurn===source.dataset.remoteTurn;
}

function syncTaskDraft(card,item){
  bindTaskTurn(card,item);
  const waiting=!item.done&&isAwaitingCompanionReply(item.companion,item.run);
  card.dataset.awaitingReply=String(waiting);
  for(const reply of card.parentElement?.querySelectorAll(':scope > .agent.is-streaming')||[]){
    if(sameTaskTurn(reply,card))setReplyWaiting(reply,waiting,companionLocalize);
  }
}

// Insert the follow-up before the live response. Do not move the mounted
// review controls, which may have focus or a pointer press in progress.
function appendTaskMessage(block,node,item){
  bindTaskTurn(node,item);
  if(item.type==='userMessage'&&item.companionEvent==='steer'){
    const anchor=[...block.children].find(el=>sameTaskTurn(el,node)&&
      el.matches('.companion-task-run-card,.agent'));
    if(anchor){anchor.before(node);return}
  }
  block.append(node);
  if(item.type==='agentMessage'&&item.streaming){
    const card=[...block.children].find(el=>sameTaskTurn(el,node)&&el.dataset.awaitingReply==='true');
    if(card)setReplyWaiting(node,true,companionLocalize);
  }
}

function renderTaskReply(node,item){
  bindTaskTurn(node,item);
  const content=String(item.text||'').slice(0,item.contentLength);
  const waiting=[...(node.parentElement?.children||[])].some(el=>sameTaskTurn(el,node)&&el.dataset.awaitingReply==='true');
  const text=renderCompanionReply(node,{...item,content,turn_status:item.turnStatus},{
    provider:item.companion,tr:companionLocalize,lang:state.lang,cloudBrowserUrl:state.meta?.cloudBrowserUrl,
    waiting,copyActions:messageCopyActions,markdownOptions:{tr},
    onFollowup:overrideText=>sendPrompt({overrideText,attachments:[],preserveComposer:true}),
  });
  setStreamText(item.id,'agent',text);
}

function patchCompanionAgentNode(oldNode,item){
  if(!oldNode.querySelector('.message-body'))return false;
  if(item.companion&&Object.hasOwn(companions,item.companion)){
    renderTaskReply(oldNode,item);
    return true;
  }
  return false;
}
function patchCompanionRunNode(card,item){
  syncTaskDraft(card,item);
  const provider=String(item?.companion||'').toLowerCase();
  const run={
    ...item.run,
    thread_id:String(item.remoteThreadId||item.run?.thread_id||''),
    turn_id:String(item.remoteTurnId||item.run?.turn_id||''),
  };
  const done=Boolean(item.done||['done','completed'].includes(run.state));
  card.dataset.companion=provider;
  card.dataset.companionDone=done?'1':'0';
  if(provider&&run.thread_id)syncCompanionReview(provider,run.thread_id,done?{...run,state:'done'}:run);
  const summary=Array.isArray(item.summary)?item.summary.filter(Boolean):[];
  card.hidden=done&&item.finalStatus==='completed';
  if(done){
    card.className='companion-task-run-card item is-done';
    card.replaceChildren();
    if(!card.hidden)card.append(el('div','companion-run-settled',summary.join(' · ')||companionRunLabel(provider,run,companionLocalize)));
  }else{
    card.classList.remove('is-done');
    patchCompanionRunCard(card,provider,run,{
      tr:companionLocalize,summary,timelineScroll,
      onStop:()=>{
        const ownerTurn=card.closest('.turn-block')?.dataset.turnId;
        if(ownerTurn&&ownerTurn!==currentInterruptTarget()?.turnId)return;
        return interrupt();
      },
    });
  }
  return card;
}
function renderCompanionRun(item){
  const id=itemKey(item),card=el('div','companion-task-run-card item');
  card.dataset.itemId=id;
  return patchCompanionRunNode(card,item);
}
function renderReasoning(item){const id=itemKey(item),d=el('details','reasoning-card item');d.dataset.itemId=id;d._reasoningItem=mergeReasoningItem(state.liveItemRecords?.get(String(id)),item);const s=el('summary','',tr('thinking')),body=el('div','reasoning-content');body.dataset.streamTarget='reasoning';const text=reasoningText(d._reasoningItem);setStreamText(id,'reasoning',text);body.replaceChildren(richText(text));d.hidden=!text.trim();d.append(s,body);return d}
function planStatus(step){const raw=String(step?.status?.type||step?.status||'').toLowerCase();if(raw==='completed'||raw==='complete'||raw==='done')return'completed';if(raw==='inprogress'||raw==='in_progress'||raw==='running'||raw==='active')return'inProgress';if(raw==='skipped')return'skipped';if(raw==='failed'||raw==='error')return'failed';return'pending'}
function planStatusIcon(status){if(status==='completed')return'✓';if(status==='inProgress')return'•';if(status==='skipped')return'–';if(status==='failed')return'×';return'○'}
function planStatusLabel(status){if(status==='completed')return tr('planCompleted');if(status==='inProgress')return tr('planInProgress');if(status==='skipped')return tr('planSkipped');if(status==='failed')return tr('planFailed');return tr('planPending')}
function planProgressText(current,total){return tr('officialPlanProgress').replace('{current}',String(current)).replace('{total}',String(total))}
function renderOfficialPlan(snapshot){const node=el('section','official-plan');node.dataset.turnId=String(snapshot.turnId||'');node.dataset.officialSource='turn/plan/updated';const head=el('div','official-plan-head');const copy=el('div','official-plan-copy');copy.append(el('strong','official-plan-title',tr('officialPlan')));const activeIndex=snapshot.plan.findIndex(step=>planStatus(step)==='inProgress');const pendingIndex=snapshot.plan.findIndex(step=>planStatus(step)==='pending');const current=activeIndex>=0?activeIndex+1:pendingIndex>=0?pendingIndex+1:snapshot.plan.length;const completed=snapshot.plan.filter(step=>planStatus(step)==='completed').length;const detail=el('small','official-plan-progress',planProgressText(Math.max(1,current),snapshot.plan.length));copy.append(detail);head.append(copy,el('span','official-plan-count',`${completed}/${snapshot.plan.length}`));node.append(head);if(snapshot.explanation)node.append(el('p','official-plan-explanation',snapshot.explanation));const list=el('ol','official-plan-steps');snapshot.plan.forEach((step,index)=>{const status=planStatus(step),row=el('li',`official-plan-step ${status}`),icon=el('span','official-plan-step-icon',status==='completed'?'✓':status==='inProgress'?'•':'○'),label=String(step?.step||step?.title||step?.text||'').trim();if(!label)return;row.append(icon,el('span','official-plan-step-label',label));row.setAttribute('data-status',status);row.setAttribute('aria-label',`${index+1}. ${label} · ${tr(status==='completed'?'planCompleted':status==='inProgress'?'planInProgress':'planPending')}`);list.append(row)});node.append(list);return node}
function officialPlanSnapshot(turnId,payload){const plan=Array.isArray(payload?.plan)?payload.plan.filter(step=>step&&typeof step==='object'&&String(step.step||step.title||step.text||'').trim()):[];if(!turnId||!plan.length)return null;return{turnId:String(turnId),explanation:String(payload?.explanation||'').trim(),plan}}
function upsertOfficialPlan(turnId,payload){const snapshot=officialPlanSnapshot(turnId,payload);if(!snapshot)return;state.officialPlans.set(snapshot.turnId,snapshot);const block=$('timeline')?.querySelector('[data-turn-id="'+CSS.escape(snapshot.turnId)+'"]');if(!block)return;const node=renderOfficialPlan(snapshot),old=block.querySelector('.official-plan');if(old){old.replaceWith(node);return}const anchor=block.querySelector('.work-group');if(anchor)block.insertBefore(node,anchor);else block.append(node)}
function restoreOfficialPlan(turnId,block){const snapshot=state.officialPlans.get(String(turnId||''));if(!snapshot||!block)return;const old=block.querySelector('.official-plan');if(old)old.replaceWith(renderOfficialPlan(snapshot));else{const anchor=block.querySelector('.work-group');if(anchor)block.insertBefore(renderOfficialPlan(snapshot),anchor);else block.append(renderOfficialPlan(snapshot))}}
function renderPlan(item){const id=itemKey(item),n=el('div','plan-card item');n.dataset.itemId=id;n.dataset.streamTarget='plan';setStreamText(id,'plan',item.text||'');n.textContent=item.text||'';return n}
function formatAutoReviewFact(ar){if(!ar||typeof ar!=='object')return'';const decision=ar.approved===true||ar.decision==='approved'?tr('autoReviewApproved'):tr('autoReviewEscalated');const trig=ar.trigger&&(ar.trigger.reason||ar.trigger.message||ar.trigger.rule||ar.trigger.type)||'';return[decision,ar.mode||'',trig].filter(Boolean).join(' · ')}
// Large outputs are only requested when their own technical disclosure opens.
// Keep them in the disclosure DOM rather than the shared thread / turn cache.
function bindHistoryOutput(details,target,item,format){
  const cursor=item.cwebOutput?.cursor;
  if(!cursor)return;
  const summary=details.querySelector('summary');
  summary.textContent+=' · '+formatFootprintBytes(item.cwebOutput.bytes);
  let pending,loaded=false;
  details.addEventListener('toggle',async()=>{
    if(!details.open){pending?.abort();pending=null;return}
    if(loaded||pending||!details.isConnected)return;
    const turnId=details.closest('.turn-block')?.dataset.turnId,threadId=state.currentThread?.id;
    if(!turnId||!threadId)return;
    const controller=pending=new AbortController();
    const navigation=state.historyHydrationController?.signal;
    const abort=()=>controller.abort();
    navigation?.addEventListener('abort',abort,{once:true});
    target.textContent=tr('historyOutputLoading');
    try{
      const page=await officialHistoryPage('thread/items/list',{threadId,turnId,cursor,limit:1,sortDirection:'desc'},
        {historyDetail:'interactive',signal:controller.signal,timeoutMs:30_000});
      if(!details.isConnected||!details.open||controller.signal.aborted||threadId!==state.currentThread?.id)return;
      const [full]=sealedHistoryItemRows(page,turnId);
      if(!full||full.id!==item.id||full.type!==item.type||full.cwebOutput)throw Error('Missing history output');
      target.textContent=format(full);
      loaded=true;
    }catch(error){
      if(!controller.signal.aborted)target.textContent=tr(error.code==='CWEB_HISTORY_TOO_LARGE'?'historyDetailsTooLarge':'historyOutputFailed');
    }finally{
      navigation?.removeEventListener('abort',abort);
      if(controller===pending)pending=null;
    }
  });
}
function toolOutputText(item){
  return JSON.stringify({arguments:item.arguments,result:item.result,error:item.error,contentItems:item.contentItems},null,2);
}
function renderCommand(item){const id=itemKey(item),status=item.status?.type||item.status||'',command=String(item.command||''),a=activity(tr('command'),shortText(command),status,{icon:'⌘',kicker:tr('execution')});a.card.dataset.itemId=id;const summary=el('div','activity-summary');summary.append(el('strong','',statusLabel(status)||tr('inProgress')),command?document.createTextNode(` · ${shortText(command,120)}`):'');const facts=el('div','activity-facts');if(item.cwd)facts.append(activityFact(tr('workspace'),item.cwd));if(item.exitCode!=null)facts.append(activityFact(tr('exitCode'),item.exitCode));if(item.durationMs!=null)facts.append(activityFact(tr('duration'),`${item.durationMs}ms`));if(item.autoReview)facts.append(activityFact(tr('autoReview'),formatAutoReviewFact(item.autoReview)));a.body.append(summary);if(facts.childElementCount)a.body.append(facts);const technical=el('div','technical-stack');technical.append(el('div','technical-code-label',tr('command')),el('pre','command-line',command));if(item.cwd)technical.append(el('div','technical-code-label',tr('workspace')),el('pre','generic-json',item.cwd));const out=el('pre','terminal-output',item.aggregatedOutput||'');out.dataset.streamTarget='command';setStreamText(id,'command',item.aggregatedOutput||'');technical.append(el('div','technical-code-label',tr('rawResponse')),out);const details=addTechnical(a.body,tr('viewCommand'),technical);bindHistoryOutput(details,out,item,full=>full.aggregatedOutput||'');return a.card}
function renderFileChange(item){const changes=item.changes||[],a=activity(tr('files'),`${changes.length} ${tr('filesChanged')}`,item.status,{icon:'✎',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);a.body.dataset.streamTarget='file';a.body.append(el('div','activity-summary',changes.length?`${changes.length} ${tr('filesChanged')}`:tr('modified')));if(item.autoReview){const facts=el('div','activity-facts');facts.append(activityFact(tr('autoReview'),formatAutoReviewFact(item.autoReview)));a.body.append(facts)}for(const c of changes){const row=el('div','file-row');const head=el('div','file-row-head');const kindLabel=changeLabel(c.kind)+(Number(c.hunkCount)>1?` · ${c.hunkCount} ${state.lang==='zh'?'处修改':'hunks'}`:'');head.append(el('div','file-path',c.path||''),el('div','file-kind',kindLabel));row.append(head);if(c.diff)addTechnical(row,tr('viewDiff'),el('pre','diff-output',c.diff));a.body.append(row)}return a.card}
function renderTool(item){const title=item.type==='mcpToolCall'?`${item.server||'MCP'} · ${item.tool||''}`:`${item.namespace?item.namespace+' · ':''}${item.tool||tr('tool')}`,a=activity(tr('tool'),shortText(title),item.status,{icon:'◈',kicker:item.type==='mcpToolCall'?'MCP':tr('execution')});a.card.dataset.itemId=itemKey(item);a.body.append(el('div','activity-summary',item.error?String(item.error):item.result||item.cwebOutput?.hasResult?tr('success'):tr('available')));const facts=el('div','activity-facts');facts.append(activityFact(tr('path'),title));if(item.status)facts.append(activityFact(tr('status'),statusLabel(item.status)));if(item.autoReview)facts.append(activityFact(tr('autoReview'),formatAutoReviewFact(item.autoReview)));a.body.append(facts);const details=addTechnicalText(a.body,tr('viewRawData'),item.cwebOutput?'':toolOutputText(item));bindHistoryOutput(details,details.lastElementChild,item,toolOutputText);return a.card}
function renderHookPrompt(item){const fragments=(item.fragments||[]).map(x=>x?.text||x?.content||'').filter(Boolean),a=activity(tr('hookPrompt'),fragments.length?shortText(fragments.join(' ')):tr('summary'),'',{icon:'⌁',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);if(fragments.length)a.body.append(richText(fragments.join('\n')));addTechnicalText(a.body,tr('viewRawData'),JSON.stringify(item.fragments||[],null,2));return a.card}
function renderCollab(item){return renderNativeWorkerActivity(item)}
function renderSubAgent(item){return renderNativeWorkerActivity(item)}
function renderWebSearch(item){const query=String(item.query||''),results=(item.results||[]).slice(0,20),a=activity(tr('webSearch'),shortText(query),item.status,{icon:'⌕',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);a.body.append(el('div','activity-summary',query?`${tr('query')}: ${query}`:tr('available')));if(results.length)a.body.append(el('div','activity-facts',`${results.length} ${state.lang==='zh'?'条结果':'results'}`));for(const r of results){const row=el('div','search-result'),title=String(r?.title||r?.name||r?.url||'Result');if(typeof r?.url==='string'&&/^https?:\/\//.test(r.url)){const link=el('a','search-result-title',title);link.href=r.url;link.target='_blank';link.rel='noopener noreferrer';row.append(link)}else row.append(el('div','search-result-title',title));if(r?.snippet||r?.description||r?.text)row.append(el('div','muted',String(r.snippet||r.description||r.text)));a.body.append(row)}if(item.action)addTechnicalText(a.body,tr('viewRawData'),JSON.stringify(item.action,null,2));return a.card}
function renderImageView(item){const path=String(item.path||''),a=activity(tr('imageView'),shortText(path),item.status,{icon:'▧',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);a.body.append(el('div','activity-summary',path?`${tr('path')}: ${path}`:tr('available')));if(path)a.body.append(activityFact(tr('path'),path));return a.card}
function renderSleep(item){const duration=item.durationMs!=null?`${item.durationMs}ms`:'',a=activity(tr('sleeping'),duration,'',{icon:'◷',kicker:tr('execution')});a.card.dataset.itemId=itemKey(item);a.body.append(el('div','activity-summary',duration?`${tr('duration')}: ${duration}`:tr('sleeping')));return a.card}
function renderImageGeneration(item){const a=activity(tr('imageGeneration'),shortText(item.savedPath||item.revisedPrompt||''),item.status||'',{icon:'✦',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);if(item.revisedPrompt)a.body.append(richText(item.revisedPrompt));if(typeof item.result==='string'&&item.result.startsWith('data:image/')){const image=document.createElement('img');image.className='generated-image';image.src=item.result;image.alt=item.revisedPrompt||'Generated image';new ConversationGallery(document,state.lang).enableImage(image, tr('imageGeneration'));a.body.append(image)}else if(item.result)addTechnicalText(a.body,tr('viewRawData'),String(item.result).slice(0,4000));if(item.savedPath)a.body.append(activityFact(tr('path'),item.savedPath));if(item.failure)addTechnicalText(a.body,tr('viewRawData'),JSON.stringify(item.failure,null,2),'tool-error');return a.card}
function renderReviewMode(item){const entered=item.type==='enteredReviewMode',a=activity(tr('reviewMode'),entered?(state.lang==='zh'?'已进入':'Entered'):(state.lang==='zh'?'已退出':'Exited'),'',{icon:'✓',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);if(item.review)a.body.append(richText(item.review));return a.card}
function renderContextCompaction(item){const running=Boolean(state.compacting&&(!state.compactionItemId||String(item?.id||'')===state.compactionItemId)),a=activity(running?tr('contextCompacting'):tr('contextCompactDone'),running?tr('contextCompactionNote'):'',running?'inProgress':'completed',{icon:'≋',kicker:tr('execution')});a.card.classList.add('context-compaction');a.card.dataset.itemId=itemKey(item);a.body.append(el('div','activity-summary',running?tr('contextCompactionNote'):tr('contextCompactDone')));return a.card}
function renderGeneric(item){const type=itemLabel(item.type),a=activity(type,'',item.status?.type||item.status||'',{icon:'•',kicker:tr('summary')});a.card.dataset.itemId=itemKey(item);a.body.append(el('div','activity-summary',type));addTechnicalText(a.body,tr('viewRawData'),JSON.stringify(item,null,2));return a.card}
function renderFunctionCallOutput(item){const card=renderGeneric(item);card.classList.add('function-call-output');return card}
function renderItem(item){if(!item||typeof item!=='object')return el('div','item',String(item));switch(item.type){case'userMessage':return renderUser(item);case'hookPrompt':return renderHookPrompt(item);case'agentMessage':return renderAgent(item);case'companionRun':return renderCompanionRun(item);case'plan':return renderPlan(item);case'reasoning':return renderReasoning(item);case'commandExecution':return renderCommand(item);case'fileChange':return renderFileChange(item);case'mcpToolCall':case'dynamicToolCall':return renderTool(item);case'collabAgentToolCall':return renderCollab(item);case'subAgentActivity':return renderSubAgent(item);case'webSearch':return renderWebSearch(item);case'imageView':return renderImageView(item);case'sleep':return renderSleep(item);case'imageGeneration':return renderImageGeneration(item);case'enteredReviewMode':case'exitedReviewMode':return renderReviewMode(item);case'contextCompaction':return renderContextCompaction(item);case'functionCallOutput':return renderFunctionCallOutput(item);default:return renderGeneric(item)}}
function rememberLive(node,item){if(item?.id){const id=String(item.id);state.liveItems.set(id,node);const queued=state.pendingDeltas.get(id);if(queued){for(const x of queued)applyDelta(node,id,x.kind,x.delta,x.params);state.pendingDeltas.delete(id)}}}
function isConversationMessage(item){return item?.type==='userMessage'||item?.type==='agentMessage'}
function isTopLevelTimelineItem(item){return isConversationMessage(item)||item?.type==='contextCompaction'||item?.type==='companionRun'}
function humanDuration(ms){const value=Number(ms);if(!Number.isFinite(value)||value<1000)return'';const seconds=Math.round(value/1000),minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60);if(hours)return`${hours}h ${minutes%60}m`;if(minutes)return`${minutes}m ${seconds%60}s`;return`${seconds}s`}
function turnDuration(turn){return humanDuration(turn?.durationMs??(turn?.completedAt&&turn?.startedAt?new Date(turn.completedAt).getTime()-new Date(turn.startedAt).getTime():0))}
const conversationActions=createThreadActions({
  snapshot:()=>({
    threadId:state.currentThread?.id||'', navigationGeneration:state.navigationGeneration,
    scope:composerKey(), lang:state.lang, bootId:state.meta?.runtime?.bootId||'',
    active:Boolean(state.activeTurnId||state.officialThreadActive||state.preparingSubmission||state.pendingSubmission||state.composerSelectionPending),
  }),
  writable:canWebWrite, has:hasRequest, hasField:hasRequestField,
  copy:copyLoadedConversation,
  prepare:id=>ensureThreadLoaded(id), rpc:(...args)=>rpc(...args), isActive:isOfficialActiveStatus,
  uuid:makeClientUserMessageId, dialog:actionDialog, toast, invalidate:invalidateThreadHistory,
  refresh:(...args)=>selectThread(...args), refreshList:()=>refreshThreads(),
  reviewStarted:(threadId,turnId)=>{
    if(sameThread(threadId,state.currentThread?.id)){
      rememberLocalTurn(threadId,turnId); state.activeTurnId=turnId; updateStatus();
    }
  },
  reverted:()=>{
    state.currentThread={...state.currentThread,turns:[]};
    state.activeTurnId=null; state.officialActiveTurnId=null; state.officialThreadActive=false; state.tokenUsage=null;
    state.liveItems.clear(); state.pendingDeltas.clear(); state.streamText.clear(); state.officialPlans.clear();
    $('timeline').replaceChildren();
  },
  changed:()=>{
    const node=$('conversationActions');
    if(node)node.disabled=!state.currentThread?.id||conversationActions.busy(state.currentThread.id);
  },
});

Object.assign(T.zh,{turnUnconfirmed:'任务状态待确认'});Object.assign(T.en,{turnUnconfirmed:'Turn status unconfirmed'});
function turnHeaderStatusLabel(status){return status==='inprogress'?tr('workInProgress'):status==='completed'?tr('turnComplete'):status==='unknown'?tr('turnUnconfirmed'):statusLabel(status)}
function renderTurnHeader(turn){const header=el('div','turn-header');const copy=el('div','turn-header-copy');const status=turnStatusForDisplay(turn,turnActiveForUi(turn)),active=status==='inprogress';const title=el('strong','turn-header-title',active?tr('turnActive'):tr('processed'));const detail=el('span','turn-header-detail',turnDuration(turn));copy.append(title,detail);header.append(copy,el('span',`turn-header-state ${active?'active':status}`,turnHeaderStatusLabel(status)));if(turn?.id&&!active&&(hasRequest('thread/fork')&&hasRequestField('thread/fork','lastTurnId')||hasRequest('thread/revert'))){const button=el('button','tiny-button turn-actions','⑂');button.type='button';button.setAttribute('aria-label',state.lang==='zh'?'从此处分支或回退':'Fork or revert at this turn');button.title=button.getAttribute('aria-label');button.onclick=()=>conversationActions.choose(turn);header.append(button)}return header}
function renderPendingWorkItems(group){const pending=group?._pendingItems;if(!Array.isArray(pending))return;group._pendingItems=null;const target=group.querySelector('.work-group-items');for(const item of pending){const node=renderItem(item);rememberLive(node,item);target.append(node)}updateWorkGroup(group)}
function workGroupItemIds(group){return [...new Set([...(group?._pendingItems||[]).map(item=>String(item?.id||'')),...Array.from(group?.querySelectorAll?.('.item[data-item-id]')||[],node=>String(node.dataset.itemId||''))].filter(Boolean))]}
function workGroupChoiceKey(group,turnId=''){const id=String(group?.closest?.('.turn-block')?.dataset?.turnId||turnId||''),anchor=String(group?.dataset?.workItemId||workGroupItemIds(group)[0]||'');return id&&anchor?`${id}#item:${anchor}`:''}
function matchWorkGroupChoices(previous,groups){const used=new Set();return groups.map(ids=>{const wanted=new Set(ids);let best=-1,score=0;previous.forEach((saved,index)=>{if(used.has(index))return;const overlap=saved.ids.reduce((count,id)=>count+Number(wanted.has(id)),0);if(overlap>score){best=index;score=overlap}});if(best<0)return null;used.add(best);return previous[best]})}
function createWorkGroup(turn,open=false){
  const group=el('details','work-group');group.dataset.workItemId=String(turn?._wgItemId||'');
  const initKey=workGroupChoiceKey(group,turn?.id),userCollapsed=Boolean(initKey&&state.workGroupUserCollapsed?.has(initKey)),userExpanded=Boolean(initKey&&state.workGroupUserExpanded?.has(initKey)),initialOpen=userCollapsed?false:(userExpanded?true:Boolean(open));
  if(initialOpen){group._progOpen=true;group.open=true}group.dataset.autoOpen=!userCollapsed&&!userExpanded&&initialOpen?'1':'0';if(userCollapsed)group.dataset.userCollapsed='1';if(userExpanded)group.dataset.userExpanded='1';group._pendingItems=[];
  const markUserChoice=willOpen=>{const key=workGroupChoiceKey(group,turn?.id);group.dataset.autoOpen='0';if(willOpen){delete group.dataset.userCollapsed;group.dataset.userExpanded='1';if(key){state.workGroupUserCollapsed?.delete(key);(state.workGroupUserExpanded||(state.workGroupUserExpanded=new Set())).add(key)}}else{delete group.dataset.userExpanded;group.dataset.userCollapsed='1';if(key){(state.workGroupUserCollapsed||(state.workGroupUserCollapsed=new Set())).add(key);state.workGroupUserExpanded?.delete(key)}}};
  const summary=el('summary','work-group-summary');summary.addEventListener('click',()=>markUserChoice(!group.open));const copy=el('span','work-group-copy');copy.append(el('strong','work-group-title',tr('workingProcess')),el('small','work-group-count','0 '+tr('workItems')));const stateNode=el('span','work-group-state',initialOpen?tr('workInProgress'):tr('workCompleted'));summary.append(el('span','work-group-icon','›'),copy,stateNode);const items=el('div','work-group-items');group.append(summary,items);
  group.addEventListener('toggle',()=>{if(group._progOpen===group.open){group._progOpen=undefined;if(group.open)renderPendingWorkItems(group);return}group._progOpen=undefined;if(group.open){renderPendingWorkItems(group)}markUserChoice(group.open)});return group;
}
function isCountedWorkItem(value){if(value?.type==='reasoning')return reasoningVisible()&&Boolean(reasoningText(mergeReasoningItem(state.liveItemRecords?.get(String(value.id)),value)).trim());if(value?.classList?.contains?.('reasoning-card'))return reasoningVisible()&&!value.hidden;return true}
function isWorkGroupTrailingInActiveTurn(group){const block=group?.closest?.('.turn-block');if(!block)return false;const headerState=block.querySelector(':scope > .turn-header .turn-header-state');const turnRunning=headerState?headerState.classList.contains('active'):Boolean(block.dataset.pendingTurn==='1'||(block.dataset.turnId&&String(state.activeTurnId||'')===String(block.dataset.turnId)));if(!turnRunning)return false;for(let sib=group.nextElementSibling;sib;sib=sib.nextElementSibling){if(sib.classList?.contains('message')||sib.classList?.contains('work-group')||sib.classList?.contains('context-compaction'))return false}return true}
function updateWorkGroup(group){if(!group)return;const pending=Array.isArray(group._pendingItems)?group._pendingItems:[],rendered=[...group.querySelectorAll(':scope > .work-group-items > .item')],count=rendered.filter(isCountedWorkItem).length+pending.filter(isCountedWorkItem).length,hasAnyItem=rendered.length>0||pending.length>0,itemActive=rendered.some(node=>node.querySelector('.status-badge.inprogress,.status-badge.running'))||pending.some(item=>['inprogress','running','active','working'].includes(statusKey(item?.status))),active=itemActive||(hasAnyItem&&isWorkGroupTrailingInActiveTurn(group));const title=group.querySelector('.work-group-count'),stateNode=group.querySelector('.work-group-state');if(title)title.textContent=`${count} ${tr('workItems')}`;if(stateNode)stateNode.textContent=active?tr('workInProgress'):tr('workCompleted');group.classList.toggle('active',active);group.classList.toggle('empty-work-group',count===0&&!active);const all=[...pending,...rendered];group.classList.toggle('reasoning-only',all.length>0&&all.every(item=>item?.type==='reasoning'||item?.classList?.contains?.('reasoning-card')))}
function appendToTimelineBlock(block,item,node){if(isTopLevelTimelineItem(item)){if(item.companion)appendTaskMessage(block,node,item);else block.append(node);if(item.type==='agentMessage'){const holder=block.querySelector('.history-items-placeholder');if(holder)sealedPlaceHistoryControls(block,holder)}block.querySelectorAll(':scope > .work-group').forEach(updateWorkGroup);return}let group=block.lastElementChild;if(!group?.classList.contains('work-group')){group=createWorkGroup({id:block.dataset.turnId,_wgItemId:item?.id},false);block.append(group);block.querySelectorAll(':scope > .work-group').forEach(updateWorkGroup)}renderPendingWorkItems(group);group.querySelector('.work-group-items').append(node);updateWorkGroup(group)}
function renderTurnChecklist(plan){
  const steps=Array.isArray(plan)?plan.filter(s=>s&&typeof s==='object'&&String(s.step||s.title||s.text||'').trim()):[];
  if(!steps.length)return null;
  const completed=steps.filter(s=>planStatus(s)==='completed').length;
  const failed=steps.filter(s=>planStatus(s)==='failed').length;
  const skipped=steps.filter(s=>planStatus(s)==='skipped').length;
  const allDone=(completed+skipped+failed)===steps.length&&failed===0;
  const details=el('details','turn-checklist');
  details.dataset.checklistCount=String(steps.length);
  const summary=el('summary','turn-checklist-summary');
  const dot=el('span',`turn-checklist-dot${failed?' is-failed':allDone?' is-done':' is-partial'}`);
  dot.setAttribute('aria-hidden','true');
  const labelText=tr('planStepsCount').replace('{done}',String(completed)).replace('{total}',String(steps.length));
  const extraParts=[];
  if(skipped)extraParts.push(`${skipped} ${tr('planSkipped')}`);
  if(failed)extraParts.push(`${failed} ${tr('planFailed')}`);
  const countNode=el('span','turn-checklist-count',extraParts.length?`${labelText} · ${extraParts.join(' · ')}`:labelText);
  const chev=el('span','turn-checklist-chevron','›');
  chev.setAttribute('aria-hidden','true');
  summary.append(dot,countNode,chev);
  const list=el('ol','official-plan-steps turn-checklist-steps');
  steps.forEach((step,index)=>{
    const status=planStatus(step),label=String(step?.step||step?.title||step?.text||'').trim();
    const row=el('li',`official-plan-step ${status}`),icon=el('span','official-plan-step-icon',planStatusIcon(status));
    row.append(icon,el('span','official-plan-step-label',label));
    row.dataset.status=status;
    row.setAttribute('aria-label',`${index+1}. ${label} · ${planStatusLabel(status)}`);
    list.append(row);
  });
  details.append(summary,list);
  return details;
}
function upsertTurnChecklistNode(block,plan){
  if(!block)return;
  const existing=block.querySelector(':scope > .turn-checklist');
  const next=renderTurnChecklist(plan);
  if(!next){existing?.remove();return}
  if(existing){
    const wasOpen=existing.open;
    existing.replaceWith(next);
    if(wasOpen)next.open=true;
    return;
  }
  const header=block.querySelector(':scope > .turn-header');
  const firstUser=block.querySelector(':scope > .message.user');
  const anchor=firstUser||header;
  if(anchor&&anchor.nextSibling)block.insertBefore(next,anchor.nextSibling);
  else block.append(next);
}
// Large running turns can hold thousands of completed tool calls. Closed
// groups keep their data, and a live update to a specific item can still
// materialize just its group via findLiveItemNode.
const MAX_EAGER_LIVE_ITEMS=128;
function renderTurnBlock(turn){const block=el('section','turn-block');block.dataset.turnId=turn?.id||'';const startedAtMs=turnTimestamp(turn);if(startedAtMs!==null)block.dataset.turnStartedAt=String(startedAtMs);const activeTurn=Boolean(turnActiveForUi(turn)||isOfficialActiveStatus(turn?.status));block.append(renderTurnHeader(turn));let group=null,groupItems=[];
  const eager=activeTurn&&(turn?.items?.length||0)<=MAX_EAGER_LIVE_ITEMS;
  const finishGroup=()=>{if(!group)return;group._pendingItems=groupItems;updateWorkGroup(group);if(group.open||eager)renderPendingWorkItems(group);group=null;groupItems=[]};
  for(const item of turn?.items||[]){if(isTopLevelTimelineItem(item)){finishGroup();const node=renderItem(item);rememberLive(node,item);if(item.companion)appendTaskMessage(block,node,item);else block.append(node)}else{if(!group){group=createWorkGroup({id:turn?.id,_wgItemId:item?.id},false);block.append(group)}groupItems.push(item)}}finishGroup();if(!activeTurn&&Array.isArray(turn?.planChecklist)&&turn.planChecklist.length)upsertTurnChecklistNode(block,turn.planChecklist);restoreOfficialPlan(turn?.id,block);pruneEmptyWorkGroups(block);return block}
function adoptPendingTurnBlock(turnId){if(!turnId)return;const root=$('timeline'),id=String(turnId),pending=root?.querySelector('.turn-block[data-pending-turn="1"]');if(!pending)return;const existing=root?.querySelector(`.turn-block[data-turn-id="${CSS.escape(id)}"]`);if(existing&&existing!==pending){for(const opt of [...pending.querySelectorAll('.message.user.item[data-optimistic-user="1"]')]){const text=String(opt.dataset.optimisticText||opt.querySelector('.message-text')?.textContent||'').trim(),cid=String(opt.dataset.clientUserMessageId||'');const dup=[...existing.querySelectorAll('.message.user.item')].some(n=>(cid&&n.dataset.clientUserMessageId===cid)||(text&&String(n.querySelector('.message-text')?.textContent||'').trim()===text));if(!dup)insertPreservedUserMessage(existing,opt,optimisticUserPlacement(opt))}pending.remove();updateTurnHeaderState(id,true);return}pending.dataset.turnId=id;pending.removeAttribute('data-pending-turn');updateTurnHeaderState(id,true)}
window.addEventListener('cweb:reasoning-visibility',()=>document.querySelectorAll('.work-group').forEach(updateWorkGroup));
function closeAutomaticWorkGroups(turnId){const block=$('timeline').querySelector('[data-turn-id="'+CSS.escape(String(turnId||''))+'"]');if(!block)return;updateTurnHeaderState(turnId,false);block.querySelectorAll(':scope > .work-group').forEach(group=>{if(group.dataset.autoOpen==='1'){if(group.open){group._progOpen=false;group.open=false}group.dataset.autoOpen='0'}updateWorkGroup(group)})}
function finiteTokenCount(value){if(value===null||value===undefined||value==='')return null;const n=Number(value);return Number.isFinite(n)&&n>=0?n:null}
function formatTokenCount(value){const n=finiteTokenCount(value);if(n===null)return'—';try{return new Intl.NumberFormat(state.lang==='zh'?'zh-CN':'en-US').format(n)}catch{return String(n)}}
window.addEventListener('cweb:colab-updated', () => {
  if (qwenColabMode(state.tokenUsage?.model)) renderContextUsage();
});
function contextUsageSnapshot(tokenUsage){
  const mode=qwenColabMode(tokenUsage?.model);
  const runtime=mode && window.__cwebColabControl?.getState?.()?.data;
  const runtimeActive=mode && runtime?.mode===mode && ['running','booting'].includes(runtime.state);
  const contextWindow=runtimeActive ? colabWindow(runtime,mode) : finiteTokenCount(tokenUsage?.modelContextWindow);
  const last=tokenUsage?.last||{},total=tokenUsage?.total||{},used=finiteTokenCount(last.inputTokens);if(used===null)return null;const remaining=contextWindow===null?null:Math.max(0,contextWindow-used),percent=contextWindow===null?null:Math.min(100,Math.max(0,used/contextWindow*100));return{used,contextWindow,remaining,percent,total:tokenUsage?.cumulativeVerified===false?null:finiteTokenCount(total.totalTokens)}}
function syncContextUsagePanel(){positionUsagePanel('contextUsage')}
function renderContextUsage(){const root=$('contextUsage');if(!root)return;const snapshot=contextUsageSnapshot(state.tokenUsage);root.classList.toggle('hidden',!snapshot);if(!snapshot)return;const percent=snapshot.percent===null?null:Math.round(snapshot.percent);const used= formatTokenCount(snapshot.used),remaining=formatTokenCount(snapshot.remaining),limit=formatTokenCount(snapshot.contextWindow);const summary=$('contextUsageSummary'),percentNode=$('contextUsagePercent'),usedNode=$('contextUsageUsed'),remainingNode=$('contextUsageRemainingValue'),limitNode=$('contextUsageLimitValue'),note=$('contextUsageNote'),bar=$('contextUsageFill');if(summary)summary.textContent=percent===null?`${tr('contextUsageUsed')} ${used} · ${tr('contextUsageWindow')} ${tr('contextUsageUnknown')}`:`${tr('contextUsageUsed')} ${used} · ${tr('contextUsageRemaining')} ${remaining}`;if(percentNode)percentNode.textContent=percent===null?'—':`${percent}%`;if(usedNode)usedNode.textContent=used;if(remainingNode)remainingNode.textContent=remaining;if(limitNode)limitNode.textContent=limit;if(note)note.textContent=state.tokenUsage?.estimated?(state.lang==='zh'?'本地文本粗估，不代表官方用量或额度；上下文上限未知。':'Local text estimate, not official usage or quota; context limit unknown.'):(percent===null?tr('contextUsageUnknown'):(state.tokenUsage?.source==='agy-acp-usage'?(state.lang==='zh'?'Antigravity 会话用量 · 当前模型窗口':'Antigravity session usage · model window'):tr('contextUsageSource')));if(bar)bar.style.width=percent===null?'0%':`${percent}%`;root.classList.toggle('unknown',percent===null);root.classList.toggle('warning',percent!==null&&percent>=70&&percent<90);root.classList.toggle('danger',percent!==null&&percent>=90);root.setAttribute('aria-label',summary?.textContent||tr('contextUsageLabel'));if(snapshot.total!==null){const totalNode=$('contextUsageTotal');if(totalNode)totalNode.textContent=`${tr('contextUsageCumulative')}: ${formatTokenCount(snapshot.total)}`}}
function isCompanionWorkspaceActive(){const sh=document.querySelector('.shell');return Boolean(sh&&(sh.classList.contains('jarvis-mode')||sh.classList.contains('dots-mode')||sh.classList.contains('gemini-mode')))}
function rememberSelectedThread(id){const s=String(id||'');if(s&&!isCompanionThreadId(s)){localStorage.setItem(scopedStorageKey(LAST_THREAD_KEY),s);if(!isCompanionWorkspaceActive()){try{localStorage.setItem('cweb_last_workspace','codex')}catch{}}}}
function clearRememberedThread(){localStorage.removeItem(scopedStorageKey(LAST_THREAD_KEY))}
function invalidateThreadSelection(){state.navigationGeneration=(state.navigationGeneration||0)+1;state.threadSelectionSerial=(state.threadSelectionSerial||0)+1;const controller=state.threadSelectionController;state.threadSelectionController=null;controller?.abort()}
async function restoreLastThread(){const notificationUrl=new URL(location.href),urlNotificationThread=notificationUrl.searchParams.get('notificationThread')||'',notificationThread=urlNotificationThread||String(window.__cwebBootNotificationThread||'');if(notificationThread==='colab:usage'){if(urlNotificationThread){notificationUrl.searchParams.delete('notificationThread');history.replaceState(history.state,'',notificationUrl.pathname+notificationUrl.search+notificationUrl.hash)}window.__cwebBootNotificationThread='';window.dispatchEvent(new CustomEvent('cweb:open-usage',{detail:{tab:'overview'}}));}const effectiveNotif=notificationThread==='colab:usage'?'':notificationThread;const storedId=localStorage.getItem(scopedStorageKey(LAST_THREAD_KEY));if(storedId&&(isCompanionThreadId(storedId)||storedId==='colab:usage'))clearRememberedThread();if(isCompanionThreadId(effectiveNotif))return false;if(effectiveNotif&&effectiveNotif.length<=200){state.homeView=false;localStorage.setItem(scopedStorageKey(LAST_THREAD_KEY),effectiveNotif);try{localStorage.setItem('cweb_last_workspace','codex')}catch{}if(urlNotificationThread){notificationUrl.searchParams.delete('notificationThread');history.replaceState(history.state,'',notificationUrl.pathname+notificationUrl.search+notificationUrl.hash)}}else if(isCompanionHash()){return false}else{const lastWs=(()=>{try{return localStorage.getItem('cweb_last_workspace')||''}catch{return ''}})();if(!location.hash&&(lastWs==='jarvis'||lastWs==='dots'||lastWs==='gemini'))return false}if(state.homeView)return false;const navigationGeneration=state.navigationGeneration,id=localStorage.getItem(scopedStorageKey(LAST_THREAD_KEY));if(!id||isCompanionThreadId(id)||id==='colab:usage'){if(id)clearRememberedThread();return false}if(state.homeView||navigationGeneration!==state.navigationGeneration)return false;await selectThread(id,{quiet:true});if(state.homeView||navigationGeneration!==state.navigationGeneration)return false;if(state.currentThread?.id===id){if(!state.threads.some(thread=>String(thread?.id||'')===String(id))){state.threads.unshift(state.currentThread);renderThreads()}return true}return false}
function mergePreservedTurn(current,incoming){if(!current)return incoming;if(!incoming)return current;const cStatus=String(current.status?.type||current.status||'').toLowerCase().replace(/[\s_-]/g,''),iStatus=String(incoming.status?.type||incoming.status||'').toLowerCase().replace(/[\s_-]/g,''),staleActive=['completed','complete','success','succeeded','done','failed','error','interrupted','aborted','cancelled','canceled','stopped'].includes(cStatus)&&['active','running','inprogress','working','progress'].includes(iStatus);if(staleActive)incoming={...incoming,status:current.status,error:current.error??null,completedAt:current.completedAt,durationMs:current.durationMs};else if(cStatus==='completed'&&!current.error&&iStatus==='interrupted'&&String(incoming.error?.message||'').includes('服务重启后任务已停止'))incoming={...incoming,status:current.status,error:null,completedAt:current.completedAt||incoming.completedAt,durationMs:current.durationMs??incoming.durationMs};else if(iStatus==='completed'&&!incoming.error&&current.error)current={...current,error:null};const incomingView=String(incoming.itemsView||'').toLowerCase(),currentItems=Array.isArray(current.items)?current.items:[],incomingItems=Array.isArray(incoming.items)?incoming.items:[],preserveItems=currentItems.length>0&&(staleActive||!Array.isArray(incoming.items)||!incomingItems.length||incomingView==='summary'||incomingView==='notloaded');if(!preserveItems)return{...current,...incoming};const items=mergeTurnItems(incomingItems,currentItems,{renumbered:true,preferUpdateIds:true,preferSnapshotFields:!staleActive,unanchoredBeforeId:incomingItems.findLast(item=>item.type==='agentMessage')?.id||''});return{...current,...incoming,items,itemsView:current.itemsView||'full'}}
function mergePreservedTurns(currentTurns,incomingTurns){const current=Array.isArray(currentTurns)?currentTurns:[];if(!Array.isArray(incomingTurns))return current;const incoming=incomingTurns,incomingById=new Map(incoming.filter(turn=>turn?.id).map(turn=>[String(turn.id),turn])),currentById=new Map(current.filter(turn=>turn?.id).map(turn=>[String(turn.id),turn])),full=Boolean(state.fullHistoryMode),activeIds=new Set([state.activeTurnId,state.localTurnId,state.officialActiveTurnId,state.pendingSubmission?.turnId].filter(Boolean).map(String)),keepOutsidePage=turn=>{const id=String(turn?.id||'');return Boolean(id&&(activeIds.has(id)||isActiveOfficialStatus(turn?.status)))};const merged=full?current.map(turn=>{const id=String(turn?.id||'');return id&&incomingById.has(id)?mergePreservedTurn(turn,incomingById.get(id)):turn}):[];for(const turn of incoming){const id=String(turn?.id||'');if(!id){if(full)merged.push(turn);continue}if(currentById.has(id)){if(!merged.some(item=>String(item?.id||'')===id))merged.push(mergePreservedTurn(currentById.get(id),turn))}else if(full){const at=incoming.indexOf(turn),next=incoming.slice(at+1).find(candidate=>merged.some(known=>String(known?.id||'')===String(candidate?.id||''))),position=next?merged.findIndex(known=>String(known?.id||'')===String(next.id)):-1;if(position>=0)merged.splice(position,0,turn);else merged.push(turn)}else merged.push(turn)}if(!full)for(const turn of current)if(keepOutsidePage(turn)&&!merged.some(item=>String(item?.id||'')===String(turn?.id||'')))merged.push(turn);return merged}
function preserveLiveTimeline(thread){const current=state.currentThread,root=$('timeline'),incomingTurns=Array.isArray(thread?.turns)?thread.turns:null;if(!current||!root||root.classList.contains('hidden')||current.id!==thread?.id)return false;if(state.renderedHistoryMode&&state.renderedHistoryMode!==historyViewKey())return false;const visibleBlocks=[...root.querySelectorAll(':scope > .turn-block')],visibleTurns=visibleBlocks.length;if(!visibleTurns)return false;const incomingIds=new Set((incomingTurns||[]).map(turn=>String(turn?.id||''))),incomingById=new Map((incomingTurns||[]).filter(turn=>turn?.id).map(turn=>[String(turn.id),turn])),pending=visibleBlocks.some(block=>block.dataset.pendingTurn==='1'),activeIds=[state.activeTurnId,state.officialActiveTurnId].filter(Boolean).map(String),activeBlock=activeIds.some(id=>visibleBlocks.some(block=>String(block.dataset.turnId||'')===id)),staleActive=visibleBlocks.some(block=>{if(!block.querySelector('.turn-header-state.active'))return false;const turn=incomingById.get(String(block.dataset.turnId||''));return Boolean(turn&&!isActiveOfficialStatus(turn?.status))});if(staleActive)return false;if(pending||activeBlock)return true;const sameWindow=Boolean(incomingTurns?.length===visibleTurns&&incomingTurns.every(turn=>incomingIds.has(String(turn?.id||'')))&&visibleBlocks.every(block=>!block.dataset.turnId||incomingIds.has(String(block.dataset.turnId))));return sameWindow||!incomingTurns||incomingTurns.length<visibleTurns||visibleBlocks.some(block=>block.dataset.turnId&&!incomingIds.has(String(block.dataset.turnId)))}
function pruneEmptyWorkGroups(root=$('timeline')){root?.querySelectorAll('.work-group').forEach(group=>{const pending=Array.isArray(group._pendingItems)?group._pendingItems.filter(item=>!isProtocolNoiseItem(item)):[],rendered=[...group.querySelectorAll(':scope > .work-group-items > .item')],meaningful=rendered.some(isCountedWorkItem)||pending.some(isCountedWorkItem);if(Array.isArray(group._pendingItems))group._pendingItems=pending;const retainedReasoning=rendered.some(node=>node.classList.contains('reasoning-card'))||pending.some(item=>item?.type==='reasoning');if(!meaningful&&!retainedReasoning&&!group.classList.contains('active'))group.remove();else updateWorkGroup(group)})}
function removeIgnoredProtocolEvents(root=$('timeline')){root?.querySelectorAll('.system-event').forEach(node=>{const method=node.querySelector('summary')?.textContent?.trim();if(method&&TIMELINE_DELTA_NOTIFICATIONS[method]==='ignore')node.remove()});pruneEmptyWorkGroups(root)}
const THREAD_CACHE_TTL_MS=120_000;
const MAX_THREAD_CACHE_ENTRIES=8;
const HISTORY_INITIAL_ITEM_BUDGET=240;
const HISTORY_BATCH_ITEM_BUDGET=180;
function invalidateThreadCache(id){if(id)state.threadCache.delete(String(id))}
function invalidateThreadHistory(id){const key=String(id||'');if(!key)return;invalidateThreadCache(key);state.historyPagerByThread?.delete(key);state.historyPagerByThread?.delete(`recent:${key}`);state.historyPagerByThread?.delete(`full:${key}`);for(const itemKey of state.historyTurnItemsCache?.keys()||[])if(itemKey.startsWith(`${key}:`))state.historyTurnItemsCache.delete(itemKey);for(const itemKey of state.historyTurnItemVersions?.keys()||[])if(itemKey.startsWith(`${key}:`))state.historyTurnItemVersions.delete(itemKey);if(sameThread(state.currentThread?.id,key))state.historyPager=null}
function cachedThreadResponse(id){const key=String(id||''),entry=state.threadCache.get(key);if(!entry)return null;if(Date.now()-entry.cachedAt>THREAD_CACHE_TTL_MS){state.threadCache.delete(key);return null}state.threadCache.touch(key);return entry.value}
function rememberThreadResponse(id,value){const thread=value?.thread||value;if(!id||!thread||!Array.isArray(thread.turns))return;const key=String(id);state.threadCache.delete(key);state.threadCache.set(key,{value,cachedAt:Date.now()});while(state.threadCache.size>MAX_THREAD_CACHE_ENTRIES)state.threadCache.delete(state.threadCache.keys().next().value)}
function turnItemCount(turn){return Array.isArray(turn?.items)?turn.items.length:0}
function historyStartForBudget(turns,end,budget){let start=Math.min(Math.max(0,end),turns.length),total=0;while(start>0){const count=turnItemCount(turns[start-1]);if(total>0&&total+count>budget)break;start-=1;total+=count}return start}
function scheduleHistoryWork(task){if(typeof window.requestIdleCallback==='function')window.requestIdleCallback(task,{timeout:120});else window.requestAnimationFrame(()=>window.setTimeout(task,0))}
function renderHistoryBatches(thread,turns,cursor,serial){
  // The quick-history reconciler and streaming events also create turn blocks.
  // Keep one owner for deferred rows and recheck the DOM after every idle wait.
  const pending=new Set(turns.slice(0,cursor).map(turn=>String(turn.id||'')));
  state.deferredHistory={serial,pending};
  const renderNext=()=>{
    if(serial!==state.threadRenderSerial||state.currentThread?.id!==thread?.id)return;
    const timeline=$('timeline'),start=historyStartForBudget(turns,cursor,HISTORY_BATCH_ITEM_BUDGET);
    const existing=new Set([...timeline.querySelectorAll(':scope > .turn-block')].map(block=>block.dataset.turnId));
    const fragment=document.createDocumentFragment(),beforeHeight=timeline.scrollHeight,stickToBottom=nearBottom();
    for(const turn of turns.slice(start,cursor)){
      const id=String(turn.id||'');
      pending.delete(id);
      if(id&&existing.has(id))continue;
      fragment.append(renderTurnBlock(sealedHistoryTurn(thread.id,id)||turn));
      existing.add(id);
    }
    const olderControl=timeline.querySelector('.history-older-control');
    timeline.insertBefore(fragment,historyInsertPoint(timeline,olderControl));
    if(stickToBottom)timelineScroll.syncScrollPosition(timeline.scrollTop+(timeline.scrollHeight-beforeHeight));
    cursor=start;
    if(start>0)scheduleHistoryWork(renderNext);
    else{
      state.deferredHistory=null;
      timeline.setAttribute('aria-busy','false');
      sealedEnsureQuickTurnBlocks(state.currentThread);
      updateStatus();
      if(!state.activeTurnId&&state.meta?.status==='ready')$('statusLine').textContent=tr('historyLoaded');
    }
  };
  scheduleHistoryWork(renderNext)
}
function showThreadLoading(id){const summary=state.threads.find(thread=>String(thread?.id||'')===String(id||''))||{id:String(id),turns:[]};renderThread({...summary,turns:[],cwebHistoryPending:true});state.threadRenderSerial++;$('threadTitle').textContent=threadTitle(summary);setWorkspaceHeader(summary.cwd||state.meta?.workspace);$('emptyState').classList.add('hidden');const timeline=$('timeline');timeline.classList.remove('hidden');timeline.setAttribute('aria-busy','true');timeline.replaceChildren(el('div','history-loading',tr('historyLoading')))}
function showThreadLoadError(id,message){if(!sameThread(id,state.currentThread?.id)||!state.currentThread?.cwebHistoryPending)return;const timeline=$('timeline'),box=el('div','history-load-error'),copy=el('div','history-load-error-text',message),retry=el('button','history-retry-control',tr('composerReload'));retry.type='button';retry.dataset.historyRetry='1';retry.onclick=()=>selectThread(id,{force:true});box.append(copy,retry);timeline.setAttribute('aria-busy','false');timeline.replaceChildren(box)}
function autonomousPolicyFields(method){const fields=state.meta?.autonomous?.methods?.[method];return Array.isArray(fields)?fields:null}
function supportsAutonomousPolicyField(method,field){const fields=autonomousPolicyFields(method);return !fields||fields.includes(field)}
function autonomousUiModeEnabled(){if(state.control?.effectiveAutonomousMode!==undefined)return state.control.effectiveAutonomousMode===true;return state.control?.autonomousMode===true&&state.control?.webWriteEnabled!==false&&state.meta?.access?.profile!=='read'}
function autonomousParams(method,params){const next={...params};if(!autonomousUiModeEnabled()||state.meta?.autonomous?.supported===false)return next;if(['thread/start','thread/resume','thread/fork'].includes(method)){if(supportsAutonomousPolicyField(method,'approvalPolicy'))next.approvalPolicy='never';if(supportsAutonomousPolicyField(method,'sandbox'))next.sandbox='danger-full-access';delete next.permissions}else if(['thread/settings/update','turn/start'].includes(method)){if(supportsAutonomousPolicyField(method,'approvalPolicy'))next.approvalPolicy='never';if(supportsAutonomousPolicyField(method,'sandboxPolicy'))next.sandboxPolicy={type:'dangerFullAccess'};delete next.permissions}else if(method==='command/exec'){if(supportsAutonomousPolicyField(method,'sandboxPolicy'))next.sandboxPolicy={type:'dangerFullAccess'};delete next.permissionProfile}return next}
function renderThread(thread){if(thread?.cwebHistoryPending!==true){thread={...thread,cwebHistoryPending:false};$('timeline')?.querySelectorAll('.history-loading,.history-load-error,.history-retry-control').forEach(node=>node.remove());$('timeline')?.setAttribute('aria-busy','false')}removeIgnoredProtocolEvents();const nextThreadId=thread?.id||null;if(nextThreadId!==state.tokenUsageThreadId){state.tokenUsage=null;state.tokenUsageThreadId=null}if(preserveLiveTimeline(thread)){state.currentThread={...state.currentThread,...thread,turns:mergePreservedTurns(state.currentThread.turns,thread.turns)};rememberSelectedThread(state.currentThread.id);state.activeTurnId=inferActiveTurnId(thread)||state.activeTurnId;$('threadTitle').textContent=threadTitle(state.currentThread);setWorkspaceHeader(state.currentThread.cwd||state.meta?.workspace);renderThreads();renderApprovals();updateStatus();return}state.currentThread=thread;rememberSelectedThread(nextThreadId);state.activeTurnId=inferActiveTurnId(thread);state.liveItems.clear();state.pendingDeltas.clear();state.streamText.clear();$('threadTitle').textContent=threadTitle(thread);setWorkspaceHeader(thread.cwd||state.meta?.workspace);$('emptyState').classList.add('hidden');const timeline=$('timeline');timeline.classList.remove('hidden');const turns=Array.isArray(thread?.turns)?thread.turns:[],serial=++state.threadRenderSerial,pagedSummary=turns.some(turn=>['summary','notloaded'].includes(String(turn?.itemsView||'').toLowerCase())),start=pagedSummary?0:historyStartForBudget(turns,turns.length,HISTORY_INITIAL_ITEM_BUDGET);timeline.replaceChildren(...turns.slice(start).map(renderTurnBlock));timelineScroll.resetPinned();timelineScroll.syncScrollPosition(timeline.scrollHeight);timeline.setAttribute('aria-busy',String(start>0));scrollBottom(true);renderThreads();renderApprovals();updateStatus();if(start>0){$('statusLine').textContent=tr('historyLoading');renderHistoryBatches(thread,turns,start,serial)}}
async function readThreadForUi(id,{force=false,signal}={}){if(!force){const cached=cachedThreadResponse(id);if(cached)return cached}let value;if(!historyPagingAvailable())value=await rpc('thread/read',{threadId:id,includeTurns:true},{signal});else{const summary=await rpc('thread/read',{threadId:id,includeTurns:false},{signal}),turns=[];let cursor=null;const seenCursors=new Set();for(;;){const params={threadId:id,limit:20,sortDirection:'asc',itemsView:'full'};if(cursor)params.cursor=cursor;const page=await rpc('thread/turns/list',params,{signal}),rows=page?.data||page?.turns||page?.items||[];if(!Array.isArray(rows))break;turns.push(...rows);const next=page?.nextCursor||page?.next_cursor||page?.cursor?.next||null;if(!next)break;const key=String(next);if(key===String(cursor||'')||seenCursors.has(key))break;seenCursors.add(key);cursor=next}value={...summary,thread:{...(summary?.thread||{}),turns}}}rememberThreadResponse(id,value);return value}
function historyFrameError(error){const text=String(error?.body?.message||error?.message||'').toLowerCase();return text.includes('jsonl')||text.includes('message too large')||text.includes('larger than')||text.includes('line too large')}
function selectionStillCurrent(id,serial){return serial===state.threadSelectionSerial&&!state.homeView&&sameThread(id,state.currentThread?.id)}
const SELECT_THREAD_RETRY_DELAYS=[500,1200,2500];
async function selectThread(id,{quiet=false,retry=true,retryAttempt=0,force=false}={}){const explicitSelection=!quiet;if(explicitSelection){state.homeView=false;state.navigationGeneration=(state.navigationGeneration||0)+1}const navigationGeneration=state.navigationGeneration,serial=++state.threadSelectionSerial;state.threadSelectionController?.abort();const controller=new AbortController();state.threadSelectionController=controller;const timeout=window.setTimeout(()=>{controller.cwebTimedOut=true;controller.abort()},30000),cached=!force&&cachedThreadResponse(id);if(cached&&explicitSelection){renderThread(cached.thread||cached);updateStatus()}if(!quiet||!state.currentThread){$('statusLine').textContent='…';if(!cached)showThreadLoading(id)}try{const r=cached&&!explicitSelection?cached:await readThreadForUi(id,{force,refresh:explicitSelection,signal:controller.signal});if(serial!==state.threadSelectionSerial||navigationGeneration!==state.navigationGeneration||state.homeView)return;renderThread(r.thread||r)}catch(e){if(serial!==state.threadSelectionSerial||navigationGeneration!==state.navigationGeneration||state.homeView)return;if(e?.name==='AbortError'){const message=controller.cwebTimedOut?tr('historyTimeout'):tr('reconnect');$('statusLine').textContent=message;showThreadLoadError(id,message);if(controller.cwebTimedOut)toast(message,'error');return}if(retry&&isTransientGatewayError(e)&&retryAttempt<SELECT_THREAD_RETRY_DELAYS.length){const delay=SELECT_THREAD_RETRY_DELAYS[retryAttempt];showRestoringStatus();await new Promise(resolve=>setTimeout(resolve,delay));if(serial===state.threadSelectionSerial&&navigationGeneration===state.navigationGeneration&&!state.homeView)return selectThread(id,{quiet:true,retry:true,retryAttempt:retryAttempt+1,force:true});return}const message=historyFrameError(e)?tr('historyTooLarge'):friendlyGatewayError(e);$('statusLine').textContent=message;showThreadLoadError(id,message);if(!isCompanionWorkspaceActive())toast(message,'error')}finally{window.clearTimeout(timeout);if(state.threadSelectionController===controller)state.threadSelectionController=null}}
function renderCollectionHome(collectionName,inCollection){
  const empty=$('emptyState');if(!empty)return;empty.classList.toggle('collection-home',inCollection);
  const eyebrow=empty.querySelector?.('.home-eyebrow'),title=empty.querySelector?.('h2'),body=empty.querySelector?.('p'),footnote=empty.querySelector?.('.home-footnote'),create=$('homeCreateCollection'),start=$('emptyNewThread');
  if(inCollection){
    const name=collectionName||tr('collectionScopeLabel');
    if(eyebrow){const zh=T.zh.collectionHomeEyebrow,en=T.en.collectionHomeEyebrow;eyebrow.dataset.uiZh=zh;eyebrow.dataset.uiEn=en;eyebrow.textContent=state.lang==='zh'?zh:en}
    if(title)title.textContent=tr('collectionEmptyTitle').replace('{name}',name);
    if(body)body.textContent=tr('collectionEmptyBody');
    if(footnote){footnote.dataset.uiZh=T.zh.collectionHomeFootnote;footnote.dataset.uiEn=T.en.collectionHomeFootnote;footnote.textContent=tr('collectionHomeFootnote')}
    if(create){create.hidden=true;create.setAttribute('aria-hidden','true')}
    if(start){start.classList.remove('secondary-button');start.classList.add('primary-button');start.textContent=tr('collectionStartConversation');start.setAttribute('aria-label',tr('collectionStartConversation'))}
    return;
  }
  if(eyebrow){eyebrow.dataset.uiZh='你的开发工作台';eyebrow.dataset.uiEn='YOUR DEVELOPMENT WORKSPACE';eyebrow.textContent=state.lang==='zh'?eyebrow.dataset.uiZh:eyebrow.dataset.uiEn}
  if(title)title.textContent=tr('emptyTitle');
  if(body)body.textContent=tr('emptyBody');
  if(footnote){footnote.dataset.uiZh='项目文件 · 专属记忆 · 连续对话';footnote.dataset.uiEn='Project files · Shared context · Connected conversations';footnote.textContent=state.lang==='zh'?footnote.dataset.uiZh:footnote.dataset.uiEn}
  if(create){create.hidden=false;create.setAttribute('aria-hidden','false')}
  if(start){start.classList.remove('primary-button');start.classList.add('secondary-button');start.textContent=tr('startCoding');start.removeAttribute('aria-label')}
}
function renderCollectionContext(){
  const inCollection=Boolean(collectionScopeFromLocation().collection),collectionName=collectionContextName(),help=$('newThreadHelp'),empty=$('emptyState'),emptyVisible=Boolean(empty&&!empty.classList.contains('hidden'));
  if(help){if(inCollection&&collectionName)help.textContent=state.lang==='zh'?`在「${collectionName}」中新建会话，文件保存在当前集合内。`:`Start a conversation in “${collectionName}”; files stay inside this collection.`;else help.textContent=tr('workspaceHelp')}
  if($('conversationRootShortcut'))$('conversationRootShortcut').hidden=inCollection;
  if($('newSandboxThread')){$('newSandboxThread').hidden=inCollection;$('newSandboxThread').setAttribute('aria-hidden',String(inCollection))}
  renderCollectionHome(collectionName,inCollection);
  if(emptyVisible&&!state.currentThread)$('threadTitle').textContent=inCollection?(collectionName||tr('collectionScopeLabel')):tr('welcome');
  setWorkspaceHeader(state.currentThread?.cwd||state.meta?.workspace);
  renderThreads();
}
function mountThreadSection(host,{hidden=false}={}){
  const section=$('threadSection'),home=$('threadSectionHome');if(!section||!home)return;
  if(host && ($('sidebarToolkit')?.dataset.toolkitMode==='popover' || ($('collectionNavigation') && !$('collectionNavigation').open))){host=null;hidden=false}
  const target=host||home;if(section.parentNode!==target)target.append(section);
  section.hidden=hidden;section.setAttribute('aria-hidden',String(hidden));
}
function collectionWorkspace(){return String(window.__cwebCollectionContext?.projectPath||state.meta?.project?.path||'').trim()}
function openNewThreadModal(pending=null){
  if(state.managedThreadCreation)return state.managedThreadCreation;
  state.newThreadResolver=pending&&typeof pending.text==='string'?pending:null;
  $('newThreadError').textContent='';renderCollectionContext();
  return startManagedConversation(collectionWorkspace(),state.newThreadResolver);
}
function openExistingDirectoryConversation(){
  if(collectionScopeFromLocation().collection||state.managedThreadCreation)return;
  state.newThreadResolver=null;$('newThreadError').textContent='';renderCollectionContext();
  $('newThreadCwd').value=state.currentThread?.cwd||state.meta?.workspace||'';$('newThreadCwd').readOnly=false;$('newThreadCwd').setAttribute('aria-readonly','false');
  $('newThreadModal').classList.remove('hidden');$('newThreadModal').setAttribute('aria-hidden','false');requestAnimationFrame(()=>$('newThreadCwd').focus());
}
function startManagedConversation(workspace,pending=null){
  if(state.managedThreadCreation)return state.managedThreadCreation;
  invalidateThreadSelection();
  const navigationGeneration=state.navigationGeneration;
  const task=(async()=>{
    // Yield once so the single-flight guard is installed even on immediate failure.
    await Promise.resolve();
    try{
      if(!requireWebWrite()||navigationGeneration!==state.navigationGeneration)return null;
      const thread=await createThread(workspace,{navigationGeneration,dedicatedWorkspace:!collectionScopeFromLocation().collection});if(!thread)return null;
      closeMobileSidebar();$('prompt')?.focus();
      if(navigationGeneration!==state.navigationGeneration||state.currentThread?.id!==thread.id)return null;
      // The composer now belongs to this thread; its first submission may proceed.
      state.managedThreadCreation=null;
      if(pending&&(pending.text||state.attachments.length)){
        const currentText=$('prompt').value;
        if(pending.text&&currentText&&currentText.trim()!==pending.text.trim()){saveComposerDraft();toast(state.lang==='zh'?'会话已创建，新的草稿已保留，请确认后发送。':'Conversation created. Your updated draft is preserved; send it when ready.');return thread}
        if(pending.text)$('prompt').value=pending.text;await sendPrompt();
      }
      return thread;
    }finally{if(state.managedThreadCreation===task)state.managedThreadCreation=null}
  })();
  state.managedThreadCreation=task;return task;
}
function closeNewThreadModal(){$('newThreadModal').classList.add('hidden');$('newThreadModal').setAttribute('aria-hidden','true');state.newThreadResolver=null}
async function createThread(cwd,{navigationGeneration,dedicatedWorkspace=false,collectionId=''}={}){const targetCollectionId=String(collectionId||'').trim(),useDedicated=Boolean(dedicatedWorkspace&&!targetCollectionId),workspace=(cwd||'').trim()||state.meta?.workspace;if(!workspace&&!useDedicated&&!targetCollectionId)return null;try{const p=useDedicated?{}:{cwd:workspace};if(targetCollectionId)p.collectionId=targetCollectionId;const scopeDefault=typeof resolveScopeDefaultModelChoice==='function'?resolveScopeDefaultModelChoice():{model:'',effort:''},fromExistingThread=Boolean(!state.homeView&&state.currentThread?.id),model=fromExistingThread?(scopeDefault.model||$('modelSelect').value):$('modelSelect').value;if(model)p.model=model;if(historyPagingAvailable())p.historyMode='paginated';const params=autonomousParams('thread/start',p),r=useDedicated?(await api('/api/conversations',{method:'POST',body:JSON.stringify({method:'thread/start',params})})).result:await rpc('thread/start',params);const thread=r.thread||r;if(thread&&model&&!thread.model)thread.model=model;if(navigationGeneration!==undefined&&navigationGeneration!==state.navigationGeneration){await refreshThreads();return null}state.homeView=false;closeNewThreadModal();await refreshThreads();if(navigationGeneration!==undefined&&navigationGeneration!==state.navigationGeneration)return null;renderThread(thread);return thread}catch(e){$('newThreadError').textContent=`${tr('threadCreateFailed')}: ${e.message}`;toast(e.message,'error');return null}}
function loadedIds(r){const v=r?.data||r?.threadIds||r?.threads||r;return Array.isArray(v)?v.map(x=>typeof x==='string'?x:x?.id).filter(Boolean):[]}
async function ensureThreadLoaded(id){const key=String(id||'');if(!key)return null;if(hasRequest('thread/loaded/list')){const r=await rpc('thread/loaded/list',{});if(loadedIds(r).map(String).includes(key))return null}if(hasRequest('thread/resume')){const t=sameThread(key,state.currentThread?.id)?state.currentThread:(state.threads||[]).find(x=>sameThread(x?.id,key)),m=hasRequestField('thread/resume','model')?String(t?.model||'').trim():'';return rpc('thread/resume',autonomousParams('thread/resume',{threadId:key,...(hasRequestField('thread/resume','excludeTurns')?{excludeTurns:true}:{}),...(m&&!/^(agy|dsh|custom|cweb)\//i.test(m)?{model:m}:{})}))}return null}
const MAX_ATTACHMENTS=10;
function isImageAttachment(item){return /^image\//i.test(String(item?.type||item?.file?.type||''))}
function attachmentToken(prefix){const random=globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`;return `${prefix}-${random}`.replace(/[^A-Za-z0-9_-]/g,'-').slice(0,120)}
function attachmentName(file){const name=String(file?.name||'').trim();if(name)return name;const type=String(file?.type||'').toLowerCase(),extension=type.startsWith('image/')?`.${type.slice(6).replace('jpeg','jpg')||'bin'}`:'';return`${type.startsWith('image/')?tr('pastedImage'):tr('pastedFile')}-${Date.now()}${extension}`}
function makeAttachment(file){const image=isImageAttachment({file}),item={id:'attachment-'+attachmentToken('item'),uploadId:attachmentToken('file'),file,name:attachmentName(file),type:String(file?.type||'application/octet-stream'),size:Number(file?.size||0),isImage:image,previewUrl:'',dataUrl:'',width:0,height:0,remotePath:''};if(image&&globalThis.URL?.createObjectURL){try{item.previewUrl=URL.createObjectURL(file)}catch{/* preview is optional */}}return item}
function ensureAttachmentPreview(item){if(item?.previewUrl||!item?.file||!item.isImage||!globalThis.URL?.createObjectURL)return item;try{item.previewUrl=URL.createObjectURL(item.file)}catch{/* preview is optional */}return item}
function disposeAttachment(item){if(item?.previewUrl?.startsWith?.('blob:')){try{URL.revokeObjectURL(item.previewUrl)}catch{/* ignore */}}}
function imageFileData(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(new Error(tr('imageReadFailed')));reader.onload=()=>{const original=String(reader.result||''),image=new Image();image.onerror=()=>resolve({dataUrl:'',width:0,height:0});image.onload=()=>{try{const maxSide=1600,scale=Math.min(1,maxSide/Math.max(image.naturalWidth||image.width,image.naturalHeight||image.height)),fileType=String(file?.type||''),isRaster=/^image\/(png|jpe?g|webp|gif)$/i.test(fileType);let data=original;if(scale<1||data.length>1100000||!isRaster){const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round((image.naturalWidth||image.width)*scale));canvas.height=Math.max(1,Math.round((image.naturalHeight||image.height)*scale));canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);const format=!/^image\/jpe?g$/i.test(fileType)&&data.length<=1100000?'image/png':'image/jpeg';data=canvas.toDataURL(format,0.82);if(data.length>1100000&&format!=='image/jpeg')data=canvas.toDataURL('image/jpeg',0.82)}resolve({dataUrl:data.length<=1100000?data:'',width:image.naturalWidth||image.width,height:image.naturalHeight||image.height})}catch{resolve({dataUrl:'',width:image.naturalWidth||image.width,height:image.naturalHeight||image.height})}};image.src=original};reader.readAsDataURL(file)})}
function attachmentSize(bytes){const value=Number(bytes)||0;return value<1024?`${value} B`:value<1024*1024?`${(value/1024).toFixed(0)} KB`:`${(value/1024/1024).toFixed(1)} MB`}
function renderAttachments(){
  const tray=$('attachmentTray');if(!tray)return;tray.classList.toggle('hidden',!state.attachments.length);
  tray.replaceChildren(...state.attachments.map(item=>{
    ensureAttachmentPreview(item);const chip=el('div','attachment-chip'),visual=item.dataUrl||item.previewUrl;chip.dataset.attachmentId=item.id;chip.dataset.status=item.uploadStatus||(item.remotePath?'uploaded':'pending');
    if(visual){const image=document.createElement('img');image.src=visual;image.alt='';chip.append(image)}else chip.append(el('span','attachment-file-icon','▧'));
    const copy=el('span','attachment-copy'),meta=el('small','attachment-meta',attachmentStatusText(item));copy.append(el('strong','',item.name),meta);item.progressMeta=meta;
    if(['uploading','queued'].includes(item.uploadStatus)){const track=el('span','attachment-progress'),fill=el('span','attachment-progress-fill');fill.style.width=`${Math.round((item.uploadProgress||0)*100)}%`;track.append(fill);copy.append(track);item.progressFill=fill}
    if(item.uploadError){const error=el('small','attachment-error',item.uploadError);error.setAttribute('role','status');copy.append(error)}
    if(item.uploadStatus==='error'&&item.file){const retry=el('button','attachment-retry',state.lang==='zh'?'重试':'Retry');retry.type='button';retry.onclick=()=>{void uploadAttachmentFile(item,item.uploadContext?.workspace||currentAttachmentWorkspace(),attachmentToken('upload')).catch(()=>{})};chip.append(retry)}
    const remove=el('button','attachment-remove','×');remove.type='button';remove.setAttribute('aria-label',`${tr('removeAttachment')}: ${item.name}`);remove.title=tr('removeAttachment');
    remove.onclick=()=>{item.cancelled=true;editComposerRevision();disposeAttachment(item);state.attachments=state.attachments.filter(value=>value.id!==item.id);renderAttachments();saveComposerDraft()};chip.append(copy,remove);return chip;
  }));
}
async function handleAttachmentFiles(files){
  if(!canWebWrite(state.currentThread?.id))return;
  const key=activeComposerScope||composerKey(),record=attachmentDrafts.get(key)||state.attachments,workspace=currentAttachmentWorkspace(),scope=collectionScopeFromLocation(),canUpload=Boolean(state.currentThread?.id&&state.meta?.capabilities?.fileUploads?.supported);
  const candidates=[...files].filter(Boolean);
  const selected=companionKeyForModel($('modelSelect')?.value)
    ? selectCompanionFiles(candidates,record,companionLocalize,toast)
    : candidates.slice(0,Math.max(0,MAX_ATTACHMENTS-record.length));
  if(!selected.length){$('attachmentInput').value='';return}
  editComposerRevision(key);
  for(const file of selected){
    const item=makeAttachment(file);if(canUpload)item.uploadContext={scopeKey:key,workspace,scope,threadId:state.currentThread.id};
    record.push(item);attachmentDrafts.set(key,record);
    if(composerKey()===key){state.attachments=record;renderAttachments();saveComposerDraft()}
    if(canUpload)void uploadAttachmentFile(item,workspace,attachmentToken('upload')).catch(()=>{});
    if(item.isImage)item.previewPromise=imageFileData(file).then(data=>{Object.assign(item,data);if(state.attachments.includes(item))renderAttachments()}).catch(()=>{});
  }
  $('attachmentInput').value='';
}
function handleClipboardPaste(event){const data=event.clipboardData;if(!data)return;const items=[...(data.items||[])],fromItems=items.filter(item=>item.kind==='file').map(item=>item.getAsFile()).filter(Boolean),fromFiles=[...(data.files||[])].filter(Boolean),selected=fromItems.length?fromItems:fromFiles;if(!selected.length)return;event.preventDefault();const before=state.attachments.length;handleAttachmentFiles(selected).then(()=>{if(state.attachments.length>before)toast(tr('filePasted'))})}
function attachmentPromptText(text,attachments=[]){const paths=attachments.map(item=>item.remotePath).filter(Boolean);if(!paths.length)return String(text||'');const scope=collectionScopeFromLocation(),label=scope.collection?tr('attachmentCollectionPathPrompt'):tr('attachmentPathPrompt');return`${String(text||'').trim()}${text?'\n\n':''}${label}\n${paths.map(item=>`- ${item}`).join('\n')}`}
function buildTurnInput(text,attachments=[],{model=''}={}){const input=[],prompt=attachmentPromptText(text,attachments),localImages=state.meta?.capabilities?.fileUploads?.localImageInput===true&&!isExternalModelValue(model);if(prompt)input.push({type:'text',text:prompt,text_elements:[]});for(const item of attachments){if(localImages&&item.localImagePreviewReady===true&&(item.isImage||isImageAttachment(item))&&typeof item.remotePath==='string'&&item.remotePath.trim())input.push({type:'localImage',path:item.remotePath,detail:'auto'});else if(item.dataUrl)input.push({type:'image',url:item.dataUrl,detail:'auto'})}return input}
function currentAttachmentWorkspace(){return String(state.currentThread?.cwd||state.meta?.workspace||'').trim()}
async function uploadAttachmentFile(item,workspace,batchId){
  if(item.remotePath)return item;if(item.uploadPromise)return item.uploadPromise;if(!item.file)throw new Error(tr('uploadFileFailed'));
  const limit=state.meta?.capabilities?.fileUploads?.sizeLimit;
  if(Number.isFinite(limit)&&item.file.size>limit){item.uploadStatus='error';item.uploadError=`${tr('uploadFileTooLarge')} (${attachmentSize(limit)})`;renderAttachments();throw new Error(item.uploadError)}
  const context=item.uploadContext||{scopeKey:activeComposerScope||composerKey(),workspace,scope:collectionScopeFromLocation(),threadId:state.currentThread?.id};item.uploadContext=context;
  const controller=new AbortController();item.uploadController=controller;item.uploadStatus='queued';item.uploadProgress=0;item.uploadError='';renderAttachments();
  const task=fileUploadQueue.run(async()=>{
    item.uploadStatus='uploading';if(state.attachments.includes(item))renderAttachments();
    const body=await uploadFile({url:appendCollectionScope('/api/attachments',context.scope),file:item.file,signal:controller.signal,
      headers:{'Content-Type':item.type||'application/octet-stream','X-CWEB-Workspace':encodeURIComponent(context.workspace),'X-CWEB-Batch':encodeURIComponent(batchId),'X-CWEB-File':encodeURIComponent(item.uploadId),'X-CWEB-Filename':encodeURIComponent(item.name),...(context.threadId?{'X-CWEB-Thread-Id':encodeURIComponent(context.threadId)}:{})},
      onProgress:fraction=>{item.uploadProgress=fraction;if(state.attachments.includes(item)){if(item.progressFill)item.progressFill.style.width=`${Math.round(fraction*100)}%`;if(item.progressMeta)item.progressMeta.textContent=attachmentStatusText(item)}}});
    if(!body.attachment?.path)throw new Error(tr('uploadFileFailed'));
    if(item.cancelled)return item;
    item.remotePath=String(body.attachment.path);item.localImagePreviewReady=body.attachment.localImagePreviewReady===true;item.size=Number(body.attachment.bytes??item.size);item.uploadStatus='uploaded';item.uploadProgress=1;
    const scopedDraft=attachmentDrafts.get(context.scopeKey)||(composerKey()===context.scopeKey?state.attachments:null);
    if(Array.isArray(scopedDraft)&&scopedDraft.includes(item))composerDrafts.saveAttachments(context.scopeKey,scopedDraft);
    return item;
  }).catch(error=>{item.uploadStatus='error';item.uploadError=error.name==='AbortError'?(state.lang==='zh'?'上传已取消':'Upload cancelled'):`${tr('uploadFileFailed')}: ${error.message||error}`;throw error}).finally(()=>{item.uploadPromise=null;item.uploadController=null;if(state.attachments.includes(item))renderAttachments()});
  item.uploadPromise=task;return task;
}
async function uploadAttachments(attachments,workspace){const pending=attachments.filter(item=>!item.remotePath);if(!pending.length)return attachments;const supported=Boolean(state.meta?.capabilities?.fileUploads?.supported||hasRequest('fs/createDirectory')&&hasRequest('fs/writeFile'));if(!supported)await Promise.all(pending.filter(item=>item.isImage).map(item=>item.previewPromise));const canStayNative=pending.every(item=>item.isImage&&item.dataUrl);if(!supported){if(canStayNative)return attachments;throw new Error(tr('fileUploadUnsupported'))}const batchId=attachmentToken('upload');for(const item of pending)await uploadAttachmentFile(item,workspace,batchId);renderAttachments();return attachments}
function clearComposer(){const previous=state.attachments;state.attachments=[];previous.forEach(disposeAttachment);$('prompt').value='';renderAttachments();resizePrompt()}
function optimisticUser(text,attachments=[],mode='prompt'){if(!$('timeline').classList.contains('hidden')){const content=[],prompt=attachmentPromptText(text,attachments);if(prompt)content.push({type:'text',text:prompt,text_elements:[]});for(const item of attachments){if(item.dataUrl)content.push({type:'image',url:item.dataUrl,detail:'auto'});else if(item.localImagePreviewReady&&item.remotePath)content.push({type:'localImage',path:item.remotePath})}const n=renderUser({type:'userMessage',id:`local-${Date.now()}-${Math.random().toString(36).slice(2)}`,content});n.classList.add('pending');if(mode==='steer')n.classList.add('steering-message');if(mode==='prompt'||mode==='steer'){n.dataset.optimisticUser='1';n.dataset.optimisticMode=mode;n.dataset.optimisticText=prompt.trim();if(state.pendingSubmission?.clientUserMessageId)n.dataset.clientUserMessageId=String(state.pendingSubmission.clientUserMessageId)}let block=$('timeline').querySelector('[data-turn-id="'+CSS.escape(String(state.activeTurnId||''))+'"]');if(!block){block=renderTurnBlock({id:state.activeTurnId||`local-turn-${Date.now()}`});if(!state.activeTurnId)block.dataset.pendingTurn='1';$('timeline').append(block)}appendToTimelineBlock(block,{type:'userMessage'},n);scrollBottom(true);return n}return null}
async function steerPrompt(text,attachments,options=null){
  const preserveComposer=Boolean(options&&options.preserveComposer);
  if(!state.currentThread?.id||!state.activeTurnId&&!state.preparingSubmission?.expectedTurnId)return;
  if(!hasRequest('turn/steer')){toast(tr('noSteerSupport'),'warning');return}
  if(state.steeringBusy||!requireWebWrite(state.currentThread.id))return;
  const prepared=preserveComposer?null:state.preparingSubmission,submittedScope=composerKey(),workspace=currentAttachmentWorkspace(),threadId=state.currentThread.id,turnModel=state.currentThread.model||$('modelSelect')?.value||'';
  const startRev=typeof composerRevisions!=='undefined'?(composerRevisions.get(submittedScope)||0):0;
  const clientUserMessageId=prepared?.clientUserMessageId||makeClientUserMessageId(),expectedTurnId=prepared?.expectedTurnId||state.activeTurnId,draft={text,attachments:attachments.slice()};
  state.steeringBusy=true;state.queuedDirections+=1;$('send').disabled=true;updateStatus();
  let attempt=null;
  try{
    await ensureThreadLoaded(threadId);await uploadAttachments(attachments,workspace);
    if(composerKey()!==submittedScope)return;
    attempt=Object.assign(prepared||{},{...draft,scopeKey:submittedScope,threadId,clientUserMessageId,expectedTurnId,method:'turn/steer',status:'sending',sentAt:prepared?.sentAt||Date.now(),attachmentsCount:attachments.length,preserveComposer,composerEpoch:prepared?.composerEpoch||(typeof composerEpoch!=='undefined'?composerEpoch:''),composerRevision:prepared?.composerRevision??startRev});
    state.pendingSubmission=attempt;state.delivery={status:'sending',threadId,clientUserMessageId};
    persistPendingSubmission(attempt,'confirming');renderDeliveryState();
    attempt.optimisticNode=optimisticUser(text,attachments,'steer');
    const request=rpc('turn/steer',{threadId,expectedTurnId,input:buildTurnInput(text,attachments,{model:turnModel}),clientUserMessageId});
    const canClearSteer=!preserveComposer&&composerKey()===submittedScope&&(typeof deliveryComposerMatches!=='function'||deliveryComposerMatches(attempt))&&(typeof deliveryDraftUnedited!=='function'||deliveryDraftUnedited(attempt));
    if(!preserveComposer&&composerKey()===submittedScope&&!canClearSteer&&attachments.length){const keys=new Set(attachments.flatMap(item=>[item?.id,item?.uploadId,item?.remotePath]).filter(Boolean).map(String)),drop=item=>[item?.id,item?.uploadId,item?.remotePath].some(v=>v&&keys.has(String(v))),removed=state.attachments.filter(drop);if(removed.length){state.attachments=state.attachments.filter(item=>!drop(item));if(typeof disposeAttachment==='function')removed.forEach(disposeAttachment);renderAttachments();if(typeof composerDrafts!=='undefined')composerDrafts.saveAttachments(submittedScope,state.attachments)}}
    if(canClearSteer)clearComposer();const result=await request;
    // Steering appends to the existing turn: its RPC acknowledgment is final;
    // there is no new turn/started event to clear the delivery indicator later.
    if(!result?.turnId){markWebTurnStartUnknown(attempt,new Error(tr('sendConfirming')));return}
    confirmWebSubmission(attempt,result.turnId);toast(tr('queuedDirection'));
  }catch(error){
    if(attempt&&isUncertainSendError(error))markWebTurnStartUnknown(attempt,error);
    else{
      if(attempt){removeOptimisticUser(attempt);clearPendingSubmission(attempt)}
      if(!preserveComposer&&composerKey()===submittedScope)restoreComposerFromAttempt(draft);
      toast(`${tr('sendFailed')}: ${error.message}`,'error');
    }
  }finally{
    state.queuedDirections=Math.max(0,state.queuedDirections-1);state.steeringBusy=false;
    $('send').disabled=false;updateStatus();renderDeliveryState();
  }
}
async function sendPrompt(options=null){
  if(companionKeyForModel($('modelSelect')?.value)==='dots' && (dotsSubscriptions?.bound===false || $('modelSelect').selectedOptions[0]?.disabled)){
    toast(state.lang==='zh'?'Dots 未绑定，请切换模型或重新绑定。':'Choose another model or reconnect Dots.','warning');
    return;
  }
  const preserveComposer=Boolean(options&&options.preserveComposer);if(state.colabPreflightThreadId&&state.colabPreflightThreadId===state.currentThread?.id)return;if(state.managedThreadCreation){const creation=state.managedThreadCreation,generation=state.navigationGeneration,thread=await creation;if(!thread||generation!==state.navigationGeneration||state.currentThread?.id!==thread.id)return;return sendPrompt(options)}const text=preserveComposer?String(options.overrideText||'').trim():$('prompt').value.trim(),attachments=preserveComposer?(Array.isArray(options.attachments)?options.attachments.slice():[]):state.attachments.slice();if(!text&&!attachments.length)return;const unresolved=state.pendingSubmission&&sameThread(state.pendingSubmission.threadId,state.currentThread?.id)&&['sending','confirming','unknown'].includes(state.pendingSubmission.status);if(unresolved){toast(tr('sendConfirming'),'warning');return}const deliveryForThread=state.delivery&&sameThread(state.delivery.threadId,state.currentThread?.id)?state.delivery:null;if(deliveryForThread?.status==='confirming'||deliveryForThread?.status==='unknown'){toast(tr('sendConfirming'),'warning');return}if(state.preparingSubmission?.method==='turn/steer'||localWebTurnActive()&&deliveryForThread?.status!=='retryable'){await steerPrompt(text,attachments,{preserveComposer});return}if(!state.currentThread){await openNewThreadModal({text});return}const submittedNavigation=state.navigationGeneration,submittedScope=composerKey(),workspace=currentAttachmentWorkspace(),threadId=state.currentThread.id,turnModel=$('modelSelect').value,turnEffort=$('effortSelect').value,turnTier=selectedTurnTier(turnModel);if(state.webTurnStartAttempts?.has(String(threadId)))return;$('send').disabled=true;let startAttempt=null,turnStartDispatched=false;const externalTurn=typeof isExternalModelValue==='function'&&isExternalModelValue(turnModel),needsUpload=attachments.some(item=>!item?.remotePath),retryId=!preserveComposer&&deliveryForThread?.status==='retryable'&&deliveryComposerMatches(deliveryForThread)?String(deliveryForThread.clientUserMessageId||''):'',clientUserMessageId=retryId||(!preserveComposer&&state.preparingSubmission?.clientUserMessageId)||makeClientUserMessageId();try{if(qwenColabMode(turnModel)){state.colabPreflightThreadId=threadId;try{await requireColabReady(turnModel,{lang:document.documentElement.lang})}finally{if(state.colabPreflightThreadId===threadId)state.colabPreflightThreadId=null}if(state.navigationGeneration!==submittedNavigation||composerKey()!==submittedScope||$('modelSelect').value!==turnModel||(!preserveComposer&&($('prompt').value.trim()!==text||state.attachments.length!==attachments.length||state.attachments.some((item,index)=>item!==attachments[index]))))return}if(!needsUpload){startAttempt=beginWebTurnStart(threadId,{clientUserMessageId,text,attachmentsCount:attachments.length,attachments,preserveComposer});startAttempt.optimisticNode=optimisticUser(text,attachments);if(!preserveComposer)clearComposer()}if(!externalTurn)await ensureThreadLoaded(threadId);if(needsUpload){$('statusLine').textContent=tr('uploadingAttachments');await uploadAttachments(attachments,workspace)}if(composerKey()!==submittedScope){if(startAttempt&&!turnStartDispatched){removeOptimisticUser(startAttempt);clearWebTurnStartAttempt(threadId);clearPendingSubmission(startAttempt);if(!preserveComposer){composerDrafts.save(submittedScope,text);composerDrafts.saveAttachments(submittedScope,attachments)}}return}if(!startAttempt){startAttempt=beginWebTurnStart(threadId,{clientUserMessageId,text,attachmentsCount:attachments.length,attachments,preserveComposer});startAttempt.optimisticNode=optimisticUser(text,attachments)}const p={threadId,input:buildTurnInput(text,attachments,{model:turnModel}),clientUserMessageId};const model=turnModel,effort=turnEffort;if(model)p.model=model;if(effort)p.effort=effort;if(turnTier)p.serviceTierForTurn=turnTier;if(reasoningVisible()&&hasRequestField('turn/start','summary'))p.summary='auto';turnStartDispatched=true;const request=rpc('turn/start',autonomousParams('turn/start',p));const canClearUpload=!preserveComposer&&needsUpload&&composerKey()===submittedScope&&(typeof deliveryComposerMatches!=='function'||deliveryComposerMatches(startAttempt))&&(typeof deliveryDraftUnedited!=='function'||deliveryDraftUnedited(startAttempt));if(!preserveComposer&&needsUpload&&composerKey()===submittedScope&&!canClearUpload&&attachments.length){const keys=new Set(attachments.flatMap(item=>[item?.id,item?.uploadId,item?.remotePath]).filter(Boolean).map(String)),drop=item=>[item?.id,item?.uploadId,item?.remotePath].some(v=>v&&keys.has(String(v))),removed=state.attachments.filter(drop);if(removed.length){state.attachments=state.attachments.filter(item=>!drop(item));if(typeof disposeAttachment==='function')removed.forEach(disposeAttachment);renderAttachments();if(typeof composerDrafts!=='undefined')composerDrafts.saveAttachments(submittedScope,state.attachments)}}if(canClearUpload)clearComposer();const r=await request,turnId=r?.turn?.id||r?.id||'';noteWebTurnStartResult(threadId,turnId);if(!turnId){markWebTurnStartUnknown(startAttempt,new Error(tr('sendConfirming')));return}if(turnId&&String(state.currentThread?.id)===String(threadId)&&(!state.officialActiveTurnId||String(state.officialActiveTurnId)===String(turnId)))rememberLocalTurn(threadId,turnId);if(turnId&&localWebTurnActive()&&String(state.localTurnId||'')===String(turnId))adoptPendingTurnBlock(turnId);confirmWebSubmission(startAttempt,turnId);updateStatus();setTimeout(()=>{if(state.navigationGeneration===submittedNavigation&&state.currentThread?.id===threadId&&!state.homeView)selectThread(threadId,{quiet:true})},400)}catch(e){const uncertain=Boolean(startAttempt&&turnStartDispatched)&&isUncertainSendError(e);if(startAttempt){if(uncertain)markWebTurnStartUnknown(startAttempt,e);else{removeOptimisticUser(startAttempt);clearWebTurnStartAttempt(threadId);clearPendingSubmission(startAttempt);state.delivery=null;if(!preserveComposer&&composerKey()===submittedScope)restoreComposerFromAttempt(startAttempt);renderDeliveryState()}}if(!uncertain)toast(`${tr('sendFailed')}: ${e.message}`,'error')}finally{$('send').disabled=false;renderDeliveryState()}
}
function currentInterruptTarget(){return interruptTurnTarget({thread:state.currentThread,localTurnId:localWebTurnActive()?state.activeTurnId:null,officialTurnId:state.officialThreadActive?state.officialActiveTurnId:null,writable:canWebWrite(state.currentThread?.id),navigating:Boolean(state.composerSelectionPending||state.homeView)})}
async function interrupt(){const target=currentInterruptTarget();if(!target||state.interruptPending)return;state.interruptPending=target;updateStatus();try{await rpc('turn/interrupt',target)}catch(e){toast(e.message,'error')}finally{state.interruptPending=null;updateStatus()}}
async function compactCurrentThread(){if(!state.currentThread?.id||!hasRequest('thread/compact/start'))return;showContextCompaction();try{await rpc('thread/compact/start',{threadId:state.currentThread.id});toast(tr('contextCompactDone'))}catch(e){resetContextCompaction();updateStatus();toast(`${tr('sendFailed')}: ${e.message}`,'error')}}
function findItem(id,turnId=''){
  if(!id)return null;
  const key=String(id),tid=String(turnId||'');
  const matches=node=>node?.isConnected&&(!tid||node.closest('.turn-block')?.dataset.turnId===tid);
  const cached=state.liveItems.get(key);
  if(matches(cached))return cached;
  if(cached&&!cached.isConnected)state.liveItems.delete(key);
  const timeline=$('timeline'),root=tid?timeline?.querySelector('.turn-block[data-turn-id="'+CSS.escape(tid)+'"]'):timeline;
  if(!root)return null;
  // Reconstructed ids such as item-1 can belong to several different turns.
  const existing=root.querySelector('.item[data-item-id="'+CSS.escape(key)+'"]');
  if(existing)return existing;
  const pendingGroup=[...root.querySelectorAll('.work-group')].find(g=>g._pendingItems?.some(it=>String(it?.id||'')===key));
  if(!pendingGroup)return null;
  renderPendingWorkItems(pendingGroup);
  const rendered=state.liveItems.get(key);
  return matches(rendered)?rendered:null;
}
// Completion can follow a read of the same message. Reuse the position
// in this turn even after the pre-read live record was retired.
function findLiveItemNode(item,params,method){
  const turnId=params.turnId||params.turn?.id;
  const direct=findItem(item.id,turnId);
  if(direct||!turnId||method!=='item/completed'||!isConversationMessage(item))return direct;
  const threadId=state.currentThread?.id,turn=sealedHistoryTurn(threadId,turnId);
  if(!turn?.items?.length)return null;
  const retained=state.liveTurnItems.get(liveTurnKey(threadId,turnId));
  const alias=turnItemAliases(turn.items,retained?[...retained.values()]:[item]).get(String(item.id));
  if(!alias)return null;
  const node=findItem(alias,turnId);
  if(node&&state.liveItems.get(alias)===node)state.liveItems.delete(alias);
  return node;
}
function streamTarget(node,kind){if(!node)return null;if(kind==='plan')return node.matches('[data-stream-target="plan"]')?node:null;return node.querySelector('[data-stream-target="'+CSS.escape(kind)+'"]')}
function applyDelta(node,id,kind,delta,params={}){if(kind==='file-patch'){const t=streamTarget(node,'file');if(!t)return false;const patch=params.patch||params.diff||params.delta||delta;if(patch){let pre=t.querySelector('[data-live-patch="1"]');if(!pre){pre=el('pre','diff-output');pre.dataset.livePatch='1';t.append(pre)}pre.textContent=String(patch)}return true}const t=streamTarget(node,kind);if(!t)return false;if(kind==='reasoning'){const retained=state.liveItemRecords?.get(String(id));node._reasoningItem=params.reasoningCaptured&&retained?mergeReasoningItem(node._reasoningItem,retained):appendReasoningDelta(node._reasoningItem,delta,params);if(retained){const record={...retained,...node._reasoningItem};state.liveItemRecords.set(String(id),record);state.liveTurnItems.get(liveTurnKey(record.threadId,record.turnId))?.set(String(id),record)}const text=reasoningText(node._reasoningItem);setStreamText(id,kind,text);const openCodeBlocks=captureOpenCodeBlockIndices(t);t.replaceChildren(richText(text,{openCodeBlocks}));node.hidden=!text.trim();const group=node.closest('.work-group');if(group)updateWorkGroup(group);return true}const next=getStreamText(id,kind,t.textContent)+String(delta||'');setStreamText(id,kind,next);if(kind==='agent'){const openCodeBlocks=captureOpenCodeBlockIndices(t);t.replaceChildren(richText(next,{openCodeBlocks,streaming:true}))}else t.textContent=next;return true}
function queueDelta(id,kind,delta,params={}){if(!id)return;const key=String(id),node=findItem(key,params.turnId||params.turn?.id),context=kind==='reasoning'?{...params,reasoningCaptured:state.liveItemRecords?.has(key)}:params;if(node&&applyDelta(node,key,kind,delta,context))return;const q=state.pendingDeltas.get(key)||[];q.push({kind,delta:String(delta||''),params:context});if(q.length>256)q.splice(0,q.length-256);state.pendingDeltas.set(key,q)}
function notificationItemId(p){return p?.itemId||p?.item?.id||p?.id||null}
function belongsHere(p){const id=p?.threadId||p?.thread?.id||p?.turn?.threadId;if(id)return!state.currentThread||String(id)===String(state.currentThread.id);if(!state.currentThread)return Boolean(p?.tokenUsage||p?.usage);const turnId=p?.turnId||p?.turn?.id;if(turnId){if(String(turnId)===String(state.activeTurnId))return true;if(state.currentThread.turns?.some(turn=>String(turn?.id||'')===String(turnId)))return true;return Boolean($('timeline')?.querySelector('[data-turn-id="'+CSS.escape(String(turnId))+'"]'))}const itemId=p?.itemId||p?.item?.id;if(itemId){if(state.liveItems.has(String(itemId)))return true;return Boolean(state.currentThread.turns?.some(turn=>turn?.items?.some(item=>String(item?.id||'')===String(itemId))))}return Boolean(p?.tokenUsage||p?.usage)}
function appendLiveLegacy(message){const p=message?.params||{};if(!belongsHere(p))return;const m=message.method;if(m==='turn/diff/updated'){removeIgnoredProtocolEvents();return}if(m==='turn/plan/updated'){upsertOfficialPlan(p.turnId||p.turn?.id||state.activeTurnId,p);return}if(m==='turn/started'){state.activeTurnId=p.turn?.id||p.turnId||state.activeTurnId;adoptPendingTurnBlock(state.activeTurnId);updateStatus();return}if(m==='turn/completed'){const completedId=p.turnId||p.turn?.id||state.activeTurnId;if(String(state.activeTurnId||'')===String(completedId||''))state.activeTurnId=null;closeAutomaticWorkGroups(completedId);updateStatus();queueTerminalThreadRefresh(p.threadId||state.currentThread?.id,{turnId:completedId});refreshThreads();return}const blockFor=()=>{let b=$('timeline').querySelector('[data-turn-id="'+CSS.escape(String(p.turnId||''))+'"]');if(!b){b=el('div','turn-block');b.dataset.turnId=p.turnId||'';$('timeline').append(b)}return b};if(m==='item/started'||m==='item/completed'){const item=p.item;if(!item)return;const old=item.id?findLiveItemNode(item,p,m):null,node=renderItem(item);rememberLive(node,item);if(old){const wasOpen=old instanceof HTMLDetailsElement&&old.open;const openCodeBlocks=captureOpenCodeBlockIndices(old);old.replaceWith(node);if(wasOpen&&node instanceof HTMLDetailsElement)node.open=true;if(openCodeBlocks.size)applyOpenCodeBlockIndices(node,openCodeBlocks)}else blockFor().append(node);scrollBottom();return}const kind=TIMELINE_DELTA_NOTIFICATIONS[m];if(kind){queueDelta(notificationItemId(p),kind,p.delta??p.textDelta??p.outputDelta??p.message??'',p);scrollBottom();return}if(m==='item/reasoning/summaryPartAdded'){queueDelta(notificationItemId(p),'reasoning','\n',p);return}if(m==='thread/tokenUsage/updated'){state.tokenUsage=p.tokenUsage||p.usage||p;updateStatus();return}if(m==='serverRequest/resolved'){const rid=p.requestId??p.id;if(rid!==undefined){state.pendingRequests.delete(String(rid));renderApprovals()}return}if(m==='thread/name/updated'){if(state.currentThread&&p.threadId===state.currentThread.id){state.currentThread.name=p.name;$('threadTitle').textContent=threadTitle(state.currentThread)}refreshThreads();return}if(/^thread\/(archived|unarchived|deleted|closed|started)$/.test(m)||m==='thread/status/changed'){refreshThreads();return}if(['error','warning','configWarning','guardianWarning','deprecationNotice'].includes(m)){toast(p.message||p.error?.message||m,m==='error'?'error':'warning');return}if(p.turnId||p.itemId){const b=blockFor(),d=el('details','system-event item');d.append(el('summary','',m),el('pre','generic-json',JSON.stringify(p,null,2)));b.append(d)}}
// Only actual, current-thread compaction events may show a completion badge.
// Terminal turn reconciliation and navigation clear transient status instead.
const completedCompactionEvents=new Set();
function resetContextCompaction(){
  clearTimeout(state.compactionTimer);clearTimeout(state.compactedDoneTimer);
  state.compactionTimer=null;state.compactedDoneTimer=null;
  state.compacting=false;state.compactedRecently=false;state.compactionItemId=null;
  state.compactionThreadId=null;
}
function showContextCompaction(itemId=''){
  resetContextCompaction();state.compacting=true;
  state.compactionThreadId=String(state.currentThread?.id||'');
  state.compactionItemId=String(itemId||'')||null;
  updateStatus();
  // A missing completion event is not evidence of success.
  state.compactionTimer=setTimeout(()=>{resetContextCompaction();updateStatus()},30000);
}
function finishContextCompaction(itemId=''){
  if(itemId&&state.compactionItemId&&String(itemId)!==state.compactionItemId)return;
  if(!state.compacting&&state.compactedRecently)return;
  resetContextCompaction();state.compactedRecently=true;
  state.compactionThreadId=String(state.currentThread?.id||'');
  state.compactedDoneTimer=setTimeout(()=>{resetContextCompaction();updateStatus()},2600);
  updateStatus();
}
function renderContextCompactionIndicator(){
  if(state.compactionThreadId&&state.compactionThreadId!==String(state.currentThread?.id||''))resetContextCompaction();
  const indicator=$('contextIndicator');if(!indicator)return;
  const visible=Boolean(state.compacting||state.compactedRecently);
  indicator.textContent=visible?(state.compacting?tr('contextCompacting'):tr('contextCompactDone')):'';
  indicator.classList.toggle('hidden',!visible);
  indicator.classList.toggle('compacting',Boolean(state.compacting));
}
function updateTurnHeaderState(turnId,active){const block=$('timeline')?.querySelector('[data-turn-id="'+CSS.escape(String(turnId||''))+'"]'),header=block?.querySelector('.turn-header');if(!header)return;const turn=state.currentThread?.turns?.find(turn=>String(turn?.id||'')===String(turnId||''));if(!active&&turn&&isActiveOfficialStatus(turn.status)&&String(state.activeTurnId||'')!==String(turnId||'')&&String(state.officialActiveTurnId||'')!==String(turnId||''))turn.status='completed';const status=turnStatusForDisplay(turn,active),running=status==='inprogress';const title=header.querySelector('.turn-header-title'),stateNode=header.querySelector('.turn-header-state');if(title)title.textContent=running?tr('turnActive'):tr('processed');if(stateNode){stateNode.textContent=turnHeaderStatusLabel(status);stateNode.className=`turn-header-state ${running?'active':status}`}block.querySelectorAll(':scope > .work-group').forEach(updateWorkGroup)}
function updateStatus(){if(!state.meta)return;const ready=state.meta.status==='ready';$('connectionDot').className='connection-dot '+(ready?'ready':'error');const status=[ready?tr('ready'):tr('degraded')];if(state.compacting)status.push(tr('contextCompacting'));else if(state.queuedDirections)status.push(`${state.queuedDirections} ${tr('workQueued')}`);setHeaderStatus(status.filter(Boolean).join(' · '));$('workingDot').classList.toggle('hidden',!state.activeTurnId);$('interrupt').classList.toggle('hidden',!state.activeTurnId);const compactButton=$('compactThread');if(compactButton)compactButton.classList.toggle('hidden',!state.currentThread?.id||!hasRequest('thread/compact/start'));renderContextCompactionIndicator();if(state.tokenUsage&&!state.tokenUsageThreadId)state.tokenUsageThreadId=state.currentThread?.id||null;renderContextUsage();const mode=$('composerMode');if(mode){mode.textContent=state.activeTurnId?tr('steerLabel'):'';mode.classList.toggle('hidden',!state.activeTurnId)}const hint=$('composerHint');if(hint)hint.textContent=state.activeTurnId?tr('steerHint'):tr('sendHint');const send=$('send');if(send)send.setAttribute('aria-label',state.activeTurnId?tr('steerLabel'):tr('send'))}
function appendLive(message){const p=message?.params||{};if(!belongsHere(p))return;const m=message.method;if(m==='turn/diff/updated'){removeIgnoredProtocolEvents();return}if(m==='turn/plan/updated'){upsertOfficialPlan(p.turnId||p.turn?.id||state.activeTurnId,p);return}if(m==='turn/started'){state.activeTurnId=p.turn?.id||p.turnId||state.activeTurnId;adoptPendingTurnBlock(state.activeTurnId);for(const other of $('timeline')?.querySelectorAll(':scope > .turn-block')||[]){const oid=String(other.dataset.turnId||'');if(oid&&oid!==String(state.activeTurnId||'')&&other.querySelector('.turn-header-state.active')){if(String(state.officialActiveTurnId||'')===oid)state.officialActiveTurnId=null;closeAutomaticWorkGroups(oid)}}updateTurnHeaderState(state.activeTurnId,true);updateStatus();return}if(m==='turn/completed'){const completedId=p.turnId||p.turn?.id||state.activeTurnId;if(String(state.activeTurnId||'')===String(completedId||''))state.activeTurnId=null;closeAutomaticWorkGroups(completedId);updateStatus();queueTerminalThreadRefresh(p.threadId||state.currentThread?.id,{turnId:completedId});refreshThreads();return}if(m==='thread/compacted')return;if(m==='thread/queue/changed'){updateStatus();return}const blockFor=()=>{const tid=String(p.turnId||p.turn?.id||'');if(tid&&$('timeline')?.querySelector('.turn-block[data-pending-turn="1"]'))adoptPendingTurnBlock(tid);let b=$('timeline').querySelector('[data-turn-id="'+CSS.escape(tid)+'"]');if(!b){b=renderTurnBlock({id:tid||`live-turn-${Date.now()}`});$('timeline').append(b)}return b};if(m==='item/started'||m==='item/completed'){const item=p.item;if(!item)return;let old=item.id?findLiveItemNode(item,p,m):null;const block=old?null:blockFor();if(!old&&item.id){old=findItem(item.id,p.turnId||p.turn?.id);if(old){scrollBottom();return}}if(old&&item.type==='companionRun'&&old.classList.contains('companion-task-run-card')){patchCompanionRunNode(old,item);rememberLive(old,item);scrollBottom();return}const node=renderItem(item);rememberLive(node,item);if(old){const parent=old.parentElement;const wasOpen=old instanceof HTMLDetailsElement&&old.open;const openCodeBlocks=captureOpenCodeBlockIndices(old);old.replaceWith(node);if(wasOpen&&node instanceof HTMLDetailsElement)node.open=true;if(openCodeBlocks.size)applyOpenCodeBlockIndices(node,openCodeBlocks);if(parent?.classList.contains('work-group-items'))updateWorkGroup(parent.parentElement)}else appendToTimelineBlock(block,item,node);scrollBottom();return}const kind=TIMELINE_DELTA_NOTIFICATIONS[m];if(kind){queueDelta(notificationItemId(p),kind,p.delta??p.textDelta??p.outputDelta??p.message??'',p);scrollBottom();return}if(m==='item/reasoning/summaryPartAdded'){queueDelta(notificationItemId(p),'reasoning','\n',p);return}if(m==='thread/tokenUsage/updated'){state.tokenUsage=p.tokenUsage||p.usage||p;updateStatus();return}if(m==='serverRequest/resolved'){const rid=p.requestId??p.id;if(rid!==undefined){state.pendingRequests.delete(String(rid));renderApprovals()}return}if(m==='thread/name/updated'){if(state.currentThread&&p.threadId===state.currentThread.id){state.currentThread.name=p.name;$('threadTitle').textContent=threadTitle(state.currentThread)}refreshThreads();return}if(/^thread\/(archived|unarchived|deleted|closed|started)$/.test(m)||m==='thread/status/changed'){refreshThreads();return}if(['error','warning','configWarning','guardianWarning','deprecationNotice'].includes(m)){toast(p.message||p.error?.message||m,m==='error'?'error':'warning');return}if(p.turnId||p.itemId){const b=blockFor(),d=el('details','system-event item');d.append(el('summary','',m),el('pre','generic-json',JSON.stringify(p,null,2)));b.querySelector('.work-group-items')?.append(d)||b.append(d)}}
function syncContextCompactionLifecycle(message){
  const params=message?.params||{},method=message?.method,item=params.item;
  if(method!=='thread/compacted'&&item?.type!=='contextCompaction')return;
  if(!state.currentThread?.id||!belongsHere(params))return;
  const activeTurnId=String(state.activeTurnId||state.officialActiveTurnId||''),eventTurnId=String(protocolTurnId(params)||'');
  if(activeTurnId&&eventTurnId&&activeTurnId!==eventTurnId)return;
  const threadId=String(state.currentThread.id),turnId=eventTurnId||activeTurnId,itemId=String(item?.id||params.itemId||'');
  const key=`${threadId}:${turnId}:${itemId||'thread'}`;
  if(completedCompactionEvents.has(key))return;
  if(method==='item/started'){completedCompactionEvents.delete(`${threadId}:${turnId}:thread`);showContextCompaction(itemId);return}
  if(method!=='item/completed'&&method!=='thread/compacted')return;
  completedCompactionEvents.add(key);
  while(completedCompactionEvents.size>256)completedCompactionEvents.delete(completedCompactionEvents.values().next().value);
  finishContextCompaction(itemId);
}
const appendLiveLegacyHandler=appendLiveLegacy;appendLiveLegacy=message=>{syncContextCompactionLifecycle(message);appendLiveLegacyHandler(message)};
const appendLiveHandler=appendLive;appendLive=message=>{syncContextCompactionLifecycle(message);appendLiveHandler(message)};
let authoritativeResync=null;
async function resyncAuthoritativeState(){
  if(authoritativeResync)return authoritativeResync;
  authoritativeResync=(async()=>{
    $('statusLine').textContent=tr('resyncing');
    const navigationGeneration=state.navigationGeneration,rawRemembered=state.homeView?'':String(state.currentThread?.id||localStorage.getItem(scopedStorageKey(LAST_THREAD_KEY))||''),remembered=(rawRemembered.startsWith('jarvis:')||rawRemembered.startsWith('dots:')||rawRemembered.startsWith('gemini:'))?'':rawRemembered;
    await refreshMeta();
    void loadModels();
    await refreshThreads();
    if(state.homeView||navigationGeneration!==state.navigationGeneration)return;
    if(isCompanionWorkspaceActive())return;
    const target=remembered||String(state.currentThread?.id||'');
    if(target)await selectThread(target,{quiet:true,force:true});
    else if(!state.currentThread?.id&&!state.homeView&&navigationGeneration===state.navigationGeneration)await restoreLastThread();
  })();
  try{return await authoritativeResync}finally{authoritativeResync=null}
}
function recordOfficialNotification(message){state.officialEvents=appendOfficialEvent(state.officialEvents,message)}
function connectEvents(){state.eventSource?.close();const es=new EventSource(collectionScopedPath('/api/events'),{withCredentials:true});state.eventSource=es;es.onmessage=async ev=>{let e;try{e=JSON.parse(ev.data)}catch{return}if(e.type==='connected'){const reconnecting=state.eventConnectedOnce;state.pendingRequests.clear();for(const r of e.payload?.pendingServerRequests||[])state.pendingRequests.set(String(r.id),r);replayOfficialPlanNotifications(e.payload?.activePlans);renderApprovals();state.eventConnectedOnce=true;hideBanner();window.__cwebJarvisActiveRun=e.payload?.jarvisActiveRun||null;window.__cwebJarvisInteractions=Array.isArray(e.payload?.jarvisInteractions)?e.payload.jarvisInteractions:[];window.dispatchEvent(new CustomEvent('cweb:jarvis-connected',{detail:{activeRun:window.__cwebJarvisActiveRun,interactions:window.__cwebJarvisInteractions,reconnecting}}));window.__cwebDotsSnapshot=e.payload?.dotsSnapshot||null;window.dispatchEvent(new CustomEvent('cweb:dots-connected',{detail:{snapshot:window.__cwebDotsSnapshot,reconnecting}}));window.__cwebGeminiSnapshot=e.payload?.geminiSnapshot||null;window.dispatchEvent(new CustomEvent('cweb:gemini-connected',{detail:{snapshot:window.__cwebGeminiSnapshot,reconnecting}}));if(reconnecting||(state.currentThread?.cwebHistoryPending&&!state.threadSelectionController))await resyncAuthoritativeState();return}if(e.type==='jarvisEvent'){if(e.payload?.type==='started'||e.payload?.type==='sync')window.__cwebJarvisActiveRun=e.payload.run||null;else if(e.payload?.type==='done')window.__cwebJarvisActiveRun=null;else if(e.payload?.type==='interactions'&&Array.isArray(e.payload.interactions))window.__cwebJarvisInteractions=e.payload.interactions;window.dispatchEvent(new CustomEvent('cweb:jarvis-event',{detail:e.payload}));return}if(e.type==='jarvisProactive'){window.dispatchEvent(new CustomEvent('cweb:jarvis-proactive',{detail:e.payload}));return}if(e.type==='dotsEvent'){window.dispatchEvent(new CustomEvent('cweb:dots-event',{detail:e.payload}));return}if(e.type==='geminiEvent'){window.dispatchEvent(new CustomEvent('cweb:gemini-event',{detail:e.payload}));return}if(e.type==='serverRequest'){state.pendingRequests.set(String(e.payload.id),e.payload);renderApprovals();return}if(e.type==='serverRequestsCleared'){for(const id of e.payload?.ids||[])state.pendingRequests.delete(String(id));renderApprovals();return}if(e.type==='notification'&&e.payload?.method==='cweb/planReady'){const pp=e.payload.params||{},ptid=String(pp.threadId||''),zh=state.lang!=='en';if(ptid&&sameThread(state.currentThread?.id,ptid)&&planModeEnabledForThread(ptid)){toast(zh?'计划已就绪，确认后可直接切回执行':'Plan ready — approve to switch into execution','info',{label:zh?'批准并执行':'Approve & Execute',run:async()=>{if(!sameThread(state.currentThread?.id,ptid))return;if(planModeEnabledForThread(ptid))await toggleOfficialPlanMode();if(planModeEnabledForThread(ptid))return;const el=$('prompt');if(!el)return;el.value=zh?'同意计划，按计划直接执行并验证':'Approved — execute and verify the plan.';resizePrompt();void sendPrompt()}})}return}if(e.type==='notification'){recordOfficialNotification(e.payload);appendLive(e.payload)}if(e.type==='notification'&&e.payload?.method==='turn/started')window.dispatchEvent(new CustomEvent('cweb:turn-started',{detail:e.payload?.params}));if(e.type==='notification'&&String(e.payload?.method||'').startsWith('thread/realtime/'))window.dispatchEvent(new CustomEvent('cweb:realtime-event',{detail:e.payload}));if(e.type==='rateLimitsChanged')window.dispatchEvent(new CustomEvent('cweb:rate-limits',{detail:e.payload}));if(e.type==='colabStatusChanged')window.dispatchEvent(new CustomEvent('cweb:colab-status',{detail:e.payload}));if(e.type==='agyAvailableCommands'&&Array.isArray(e.payload?.commands)){state.agyAvailableCommands=e.payload.commands;if(state.meta)state.meta.agyAvailableCommands=e.payload.commands;if(!$('composerPalette')?.classList.contains('hidden')&&composerPaletteContext()?.trigger==='/'){composerPaletteState().items=paletteFiltered(slashItems(),composerPaletteContext().query);renderComposerPalette()}return}if(e.type==='protocolMismatch'&&!e.payload?.accepted)showBanner(tr('protocolMismatch'));if(e.type==='codexReady'){state.codexReconnecting=false;hideBanner();updateStatus();await resyncAuthoritativeState();return}if(e.type==='eventOversize'){if(e.payload?.originalType==='notification')recordOfficialNotification({method:e.payload?.method||'unknown',params:{transportOversize:true,payloadBytes:e.payload?.bytes||0}});await resyncAuthoritativeState();return}if(e.type==='serverRequestUnsupported'){toast(e.payload?.message||e.payload?.method||tr('degraded'),'warning');return}if(e.type==='codexError'||e.type==='codexRestartFailed'){
    if(e.payload?.code==='CODEX_WEBSOCKET_DISCONNECTED'||/^Codex App Server WebSocket (?:error|closed|is unavailable)/i.test(e.payload?.message||'')){
      state.codexReconnecting=true;
      showRestoringStatus();
    }else showBanner(e.payload?.message||e.payload?.method||tr('degraded'));
  }};
  es.onerror=showRestoringStatus;
}
function showRestoringStatus(){
  const dot=$('connectionDot');
  if(dot)dot.className='connection-dot reconnecting';
  setHeaderStatus(tr('connectionRestoring'));
}
function renderConnectionBanner(){const root=$('connectionBanner');if(!root)return;root.replaceChildren();if(state.collectionSyncError&&collectionScopeFromLocation().collection){root.classList.add('collection-sync-error');root.setAttribute('role','alert');const message=document.createElement('span');message.textContent=tr('collectionSyncFailed');message.dataset.i18n='collectionSyncFailed';const retry=document.createElement('button');retry.type='button';retry.className='connection-banner-retry';retry.textContent=tr('collectionSyncRetry');retry.dataset.i18n='collectionSyncRetry';retry.disabled=Boolean(state.collectionSyncRetrying);retry.onclick=()=>void retryCollectionSync();root.append(message,retry);root.classList.remove('hidden');return}root.classList.remove('collection-sync-error');root.setAttribute('role','status');if(state.genericBannerMessage){root.textContent=state.genericBannerMessage;root.classList.remove('hidden')}else{root.classList.add('hidden')}}
function setCollectionSyncFailure(key,error){if(!collectionScopeFromLocation().collection)return;const failures=state.collectionSyncFailures||(state.collectionSyncFailures={});if(error)failures[key]=error;else delete failures[key];state.collectionSyncError=Object.values(failures)[0]||null;renderConnectionBanner()}
function reportCollectionStartupFailure(error){if(!collectionScopeFromLocation().collection)return;setCollectionSyncFailure('startup',error);setConfigSyncStatus('configSyncFailed');renderModelControls();$('connectionDot').className='connection-dot error';$('statusLine').textContent=tr('degraded')}
async function retryCollectionSync(){if(state.collectionSyncRetrying)return;state.collectionSyncRetrying=true;state.configLoaded=false;setConfigSyncStatus('configSyncing');renderModelControls();renderConnectionBanner();try{if(!state.methods||state.collectionSyncFailures?.startup)await afterLogin();else await Promise.all([refreshThreads(),loadModels(),loadModelSettings(true),loadCodexConfig()])}catch(error){reportCollectionStartupFailure(error)}finally{state.collectionSyncRetrying=false;renderConnectionBanner()}}
function showBanner(t){state.genericBannerMessage=String(t||'');renderConnectionBanner()}function hideBanner(){state.genericBannerMessage='';renderConnectionBanner()}
function requestSummary(r){const p=r.params||{};if(r.method.includes('commandExecution')||r.method==='execCommandApproval')return p.reason||p.command||p.cwd||tr('approvalCommandSummary');if(r.method.includes('fileChange')||r.method==='applyPatchApproval')return p.reason||p.grantRoot||tr('approvalFileSummary');if(r.method==='item/tool/requestUserInput')return p.message||tr('approvalInputSummary');if(r.method==='mcpServer/elicitation/request')return p.message||p.serverName||tr('approvalMcpSummary');if(r.method==='item/permissions/requestApproval')return p.reason||tr('approvalPermissionSummary');if(r.method==='item/tool/call')return (p.namespace?p.namespace+' · ':'')+(p.tool||tr('approvalToolTitle'));return tr('approvalUnknownSummary')}
function actionButton(label,cls,fn){const b=el('button',cls,label);b.type='button';b.onclick=fn;return b}
function supportLabel(s){if(String(s).startsWith('native'))return tr('supportNative');if(s==='manual-tool-host')return tr('supportManual');if(s==='platform-only')return tr('supportPlatform');return s}
function approvalInfo(r){const p=r.params||{},m=String(r.method||'');if((m.includes('commandExecution')||m==='execCommandApproval')&&p.networkApprovalContext)return{title:tr('approvalNetworkTitle'),summary:p.reason||tr('approvalNetworkSummary'),icon:'⌁'};if(m.includes('commandExecution')||m==='execCommandApproval')return{title:tr('approvalCommandTitle'),summary:p.reason||tr('approvalCommandSummary'),icon:'⌘'};if(m.includes('fileChange')||m==='applyPatchApproval')return{title:tr('approvalFileTitle'),summary:p.reason||tr('approvalFileSummary'),icon:'✎'};if(m==='item/tool/requestUserInput')return{title:tr('approvalInputTitle'),summary:p.message||tr('approvalInputSummary'),icon:'?'};if(m==='mcpServer/elicitation/request')return{title:tr('approvalMcpTitle'),summary:p.message||tr('approvalMcpSummary'),icon:'◈'};if(m==='item/permissions/requestApproval')return{title:tr('approvalPermissionTitle'),summary:p.reason||tr('approvalPermissionSummary'),icon:'+'};if(m==='item/tool/call')return{title:tr('approvalToolTitle'),summary:tr('approvalToolSummary'),icon:'◌'};return{title:tr('approvalUnknownTitle'),summary:tr('approvalUnknownSummary'),icon:'!'}}
function baseApproval(r,title=approvalInfo(r).title,summary=approvalInfo(r).summary,icon=approvalInfo(r).icon){const card=el('section','approval-card');card.dataset.method=String(r.method||'');const head=el('div','approval-card-head'),copy=el('div','approval-card-copy');copy.append(el('small','approval-kicker',tr('approvalOfficial')),el('h4','approval-heading',title));head.append(el('span','approval-icon',icon),copy,el('span','support-badge '+serverRequestSupport(r.method),supportLabel(serverRequestSupport(r.method))));card.append(head);if(summary)card.append(el('p','approval-summary',shortText(summary,260)));return card}
function approvalTechnical(r,extra={}){const details=el('details','approval-technical');details.append(el('summary','',tr('approvalTechnical')));let value;try{value=JSON.stringify({method:r.method,params:r.params,...extra},null,2)}catch{value=String(r.method||'')}details.append(el('pre','generic-json',value));return details}
function approvalFactGrid(entries){const grid=el('div','approval-facts');for(const [label,value,code=false]of entries){if(value===undefined||value===null||value==='')continue;const row=el('div','approval-fact'),valueNode=el(code?'code':'span','approval-fact-value',shortText(Array.isArray(value)?value.join('、'):typeof value==='object'?Object.entries(value).map(([k,v])=>`${k}: ${v}`).join(' · '):value,260));row.append(el('span','approval-fact-label',label),valueNode);grid.append(row)}return grid}
function commandOrFileFacts(p,isFile=false){const facts=[];if(p.reason)facts.push([tr('approvalReason'),p.reason]);if(p.autoReview)facts.push([tr('autoReview'),formatAutoReviewFact(p.autoReview)]);if(p.command&&!isFile)facts.push([tr('approvalCommandLabel'),p.command,true]);if(p.cwd)facts.push([tr('approvalWorkspace'),p.cwd]);if(p.grantRoot)facts.push([tr('approvalGrantRoot'),p.grantRoot]);if(p.networkApprovalContext){const n=p.networkApprovalContext;facts.push([tr('approvalHost'),[n.host,n.port,n.protocol].filter(Boolean).join(':')])}return approvalFactGrid(facts)}
function decisionActions(card,r,legacy=false){const p=r.params||{},actions=el('div','approval-actions');actions.append(actionButton(tr('approvalDeclineOnce'),'secondary-button',()=>answerRequest(r,legacy?{decision:{denied:{rejection:'Denied by user'}}}:{decision:'decline'})),actionButton(tr('approvalStop'),'danger-button',()=>answerRequest(r,legacy?{decision:'abort'}:{decision:'cancel'})),actionButton(tr('approvalAllowSession'),'secondary-button',()=>answerRequest(r,legacy?{decision:'approved_for_session'}:{decision:'acceptForSession'})));if(!legacy&&p.proposedExecpolicyAmendment)actions.append(actionButton(tr('allowAlways'),'secondary-button',()=>answerRequest(r,{decision:{acceptWithExecpolicyAmendment:{execpolicy_amendment:p.proposedExecpolicyAmendment}}})));for(const amendment of !legacy?p.proposedNetworkPolicyAmendments||[]:[])actions.append(actionButton(tr('allowAlways'),'secondary-button',()=>answerRequest(r,{decision:{applyNetworkPolicyAmendment:{network_policy_amendment:amendment}}})));actions.append(actionButton(tr('approvalAllowOnce'),'primary-button',()=>answerRequest(r,legacy?{decision:'approved'}:{decision:'accept'})));card.append(actions);return card}
function approvalDiffPreview(changes){if(!Array.isArray(changes)||!changes.length)return null;const wrap=el('div','approval-diffs');for(const c of changes.slice(0,12)){if(!c||typeof c!=='object')continue;const row=el('div','file-row approval-diff-row');const head=el('div','file-row-head');const kindLabel=changeLabel(c.kind)+(Number(c.hunkCount)>1?` · ${c.hunkCount} ${state.lang==='zh'?'处修改':'hunks'}`:'');head.append(el('div','file-path',String(c.path||'')),el('div','file-kind',kindLabel));row.append(head);if(c.diff)row.append(el('pre','diff-output approval-diff-pre',String(c.diff)));wrap.append(row)}return wrap.childElementCount?wrap:null}
function decisionCard(r){const p=r.params||{},info=approvalInfo(r),card=baseApproval(r,info.title,info.summary,info.icon),isFile=!String(r.method).includes('commandExecution')&&!String(r.method).includes('execCommandApproval');card.append(commandOrFileFacts(p,isFile));if(isFile){const diffNode=approvalDiffPreview(p.changes);if(diffNode)card.append(diffNode)}card.append(approvalTechnical(r));return decisionActions(card,r,false)}
function companionApprovalCard(r){
  const {provider,target,threadId,turnId,verified}=r.params.companionApproval;
  const q=r.params.questions?.[0]||{};
  const card=el('section','approval-card companion-approval-card');
  card.dataset.method=String(r.method||'');
  const head=el('div','approval-card-head'),copy=el('div','approval-card-copy');
  const info=companions[provider];
  const iconWrap=el('span','approval-icon companion-approval-icon');
  if(info?.avatar){
    const img=document.createElement('img');
    img.src=info.avatar;img.alt='';
    if(provider==='gemini')img.className='gemini-agent-avatar';
    iconWrap.append(img);
  }else iconWrap.textContent='↗';
  copy.append(el('small','approval-kicker',companionLocalize(`${companionProviderDisplay(provider)} 伴侣审批`,`${companionProviderDisplay(provider)} companion review`)),el('h4','approval-heading',q.header||companionProviderDisplay(provider)));
  head.append(iconWrap,copy);
  card.append(head);
  if(q.question)card.append(el('p','approval-summary',shortText(q.question,260)));
  const actions=el('div','approval-actions');
  const localize=(zh,en)=>state.lang==='zh'?zh:en;
  const link=el('a','primary-button',localize('查看原网页','View website'));
  appendInlineReview(card, provider, { thread_id: threadId, turn_id: turnId }, localize);
  bindCompanionReview(link, provider, { thread_id: threadId, turn_id: turnId, approval_target: target, approval_hint: true, approval_confirmed: true, approval_card: verified }, localize);
  const locateBtn=actionButton(localize('定位到对话','Jump to card'),'secondary-button',()=>{
    if(!focusInlineReview($('timeline'),{thread_id:threadId,turn_id:turnId}))timelineScroll.scrollToBottom({force:true,immediate:true});
  });
  actions.append(link,locateBtn,actionButton(localize('关闭提醒','Dismiss reminder'),'secondary-button',
    ()=>answerRequest(r,{answers:{}})));
  card.append(el('div','approval-plan-preview',localize('可在此核对请求或查看原网页。关闭提醒不会授权。','Review here or check the original site. Dismissing grants no permission.')),actions);
  return card;
}
const interactionCards = createInteractionCards(companionLocalize, (...args) => toast(...args));
function companionInteractionCard(r) {
  const { threadId, turnId, companionInteraction: item } = r.params;
  return interactionCards.card({
    provider: item.provider, item, threadId, turnId, requestId: r.id, viewerUrl: state.meta?.cloudBrowserUrl,
    onChoose({ interaction_id, action_id, label, note }) {
      const answer = { answers: [label] };
      if (action_id) answer.actionId = action_id;
      if (note) answer.custom = note;
      return submitAnswer(r, { answers: { [interaction_id]: answer } });
    },
  });
}
function userInputCard(r){if(String(r.id).startsWith('ext-comp-hint-')&&Object.hasOwn(companions,r.params?.companionApproval?.provider))return companionApprovalCard(r);if(String(r.id).startsWith('ext-comp-int-')&&r.params?.companionInteraction?.interactionId)return companionInteractionCard(r);const p=r.params||{},card=baseApproval(r,approvalInfo(r).title,approvalInfo(r).summary,approvalInfo(r).icon),answers={};for(const q of p.questions||[]){const wrap=el('div','approval-question');wrap.append(el('label','',q.header||q.question||q.id));if(q.question&&q.header)wrap.append(el('small','',q.question));if(q.detail){const preview=el('div','approval-plan-preview');preview.append(richText(String(q.detail)));wrap.append(preview)}if(q.options?.length){const list=el('div','option-list');for(const o of q.options){const b=el('button','option-button',o.label);b.type='button';if(o.description)b.title=o.description;b.onclick=()=>{if(q.multiSelect){b.classList.toggle('selected');const selected=[...list.querySelectorAll('.option-button.selected')].map(x=>x.textContent);answers[q.id]={...(answers[q.id]||{}),answers:selected}}else{list.querySelectorAll('.option-button').forEach(x=>x.classList.remove('selected'));b.classList.add('selected');answers[q.id]={...(answers[q.id]||{}),answers:[o.label]}}};list.append(b)}wrap.append(list);if(q.isOther){const otherInput=document.createElement('input');otherInput.type='text';otherInput.className='approval-other-input';otherInput.placeholder=state.lang==='zh'?'补充说明或修改意见（可选）…':'Additional feedback (optional)…';otherInput.oninput=()=>{answers[q.id]={...(answers[q.id]||{answers:[]}),custom:otherInput.value}};wrap.append(otherInput)}}else{const input=document.createElement(q.isOther?'textarea':'input');if(!q.isOther)input.type=q.isSecret?'password':'text';input.oninput=()=>answers[q.id]={answers:[input.value]};wrap.append(input)}card.append(wrap)}card.append(approvalTechnical(r));const actions=el('div','approval-actions',null);actions.append(actionButton(tr('approvalStop'),'secondary-button',()=>answerRequest(r,{cancelled:true,answers:{}})),actionButton(tr('approvalSubmitApproval'),'primary-button',()=>answerRequest(r,{answers})));card.append(actions);return card}
function mcpCard(r){const p=r.params||{},info=approvalInfo(r),card=baseApproval(r,info.title,info.summary,info.icon),values={},schema=p.requestedSchema||{};card.append(approvalFactGrid([[tr('approvalServer'),p.serverName||p.server||'MCP'],[tr('approvalHost'),p.url||undefined]]));if((p.mode==='form'||p.mode==='openai/form')&&schema.properties){for(const [key,s]of Object.entries(schema.properties)){const wrap=el('div','approval-question');wrap.append(el('label','',s.title||key));if(s.description)wrap.append(el('small','',s.description));const input=document.createElement(s.enum?'select':'input');if(s.enum){for(const v of s.enum)input.append(new Option(String(v),JSON.stringify(v)))}else input.type=s.type==='boolean'?'checkbox':(s.format==='password'?'password':'text');const apply=()=>{if(input.type==='checkbox')values[key]=input.checked;else if(s.enum){try{values[key]=JSON.parse(input.value)}catch{values[key]=input.value}}else values[key]=input.value};input.onchange=apply;input.oninput=apply;apply();wrap.append(input);card.append(wrap)}}else if(p.url){const link=el('a','approval-url',tr('approvalContinue'));link.href=p.url;link.target='_blank';link.rel='noopener noreferrer';card.append(link)}card.append(approvalTechnical(r));const actions=el('div','approval-actions');actions.append(actionButton(tr('approvalDeclineOnce'),'secondary-button',()=>answerRequest(r,{action:'decline',content:null,_meta:null})),actionButton(tr('approvalStop'),'danger-button',()=>answerRequest(r,{action:'cancel',content:null,_meta:null})),actionButton(tr('approvalAllowOnce'),'primary-button',()=>answerRequest(r,{action:'accept',content:p.mode==='url'?null:values,_meta:null})));card.append(actions);return card}
function legacyDecisionCard(r){const p=r.params||{},info=approvalInfo(r),card=baseApproval(r,info.title,info.summary,info.icon),isFile=String(r.method)==='applyPatchApproval';card.append(commandOrFileFacts(p,isFile));card.append(approvalTechnical(r));return decisionActions(card,r,true)}
function permissionCard(r){const p=r.params||{},permissions=p.permissions||{},card=baseApproval(r,approvalInfo(r).title,approvalInfo(r).summary,approvalInfo(r).icon),strict=document.createElement('input');card.append(approvalFactGrid([[tr('approvalNetwork'),permissions.network],[tr('approvalFiles'),permissions.fileSystem],[tr('approvalWorkspace'),p.cwd],[tr('approvalReason'),p.reason]]));card.append(approvalTechnical(r));strict.type='checkbox';const label=el('label','strict-review-toggle');label.append(strict,document.createTextNode(' '+tr('strictReview')));card.append(label);const granted=()=>{const x={};if(permissions.network!=null)x.network=permissions.network;if(permissions.fileSystem!=null)x.fileSystem=permissions.fileSystem;return x},response=(scope,grantedPermissions)=>({permissions:grantedPermissions,scope,...(strict.checked?{strictAutoReview:true}:{})}),actions=el('div','approval-actions');actions.append(actionButton(tr('denyPermission'),'secondary-button',()=>answerRequest(r,response('turn',{}))),actionButton(tr('allowTurn'),'secondary-button',()=>answerRequest(r,response('turn',granted()))),actionButton(tr('allowSession'),'primary-button',()=>answerRequest(r,response('session',granted()))));card.append(actions);return card}
function dynamicToolCard(r){const p=r.params||{},card=baseApproval(r,approvalInfo(r).title,approvalInfo(r).summary,approvalInfo(r).icon),ta=document.createElement('textarea');card.append(approvalFactGrid([[tr('approvalServer'),p.namespace||'codex_app'],[tr('approvalTool'),p.tool||tr('dynamicTool')]]));card.append(approvalTechnical(r));ta.rows=5;ta.value=JSON.stringify({contentItems:[],success:true},null,2);ta.className='approval-response';ta.setAttribute('aria-label',tr('approvalResponseLabel'));card.append(el('label','approval-response-label',tr('approvalResponseLabel')),ta);const actions=el('div','approval-actions');actions.append(actionButton(tr('approvalStop'),'danger-button',()=>respondError(r.id,{code:-32000,message:'Dynamic tool call cancelled by Web user'}).then(()=>{state.pendingRequests.delete(String(r.id));renderApprovals()})),actionButton(tr('approvalSubmitResponse'),'primary-button',()=>{try{const v=JSON.parse(ta.value);if(!Array.isArray(v.contentItems)||typeof v.success!=='boolean')throw new Error('Expected contentItems[] and success boolean');answerRequest(r,v)}catch(e){toast(e.message,'error')}}));card.append(actions);return card}
function rawCard(r){const info=readableMethodInfo({method:r.method}),card=baseApproval(r,info.title,tr('approvalUnknownSummary'),'!'),ta=document.createElement('textarea');card.append(approvalTechnical(r));ta.rows=4;ta.value='{}';ta.className='approval-response';ta.setAttribute('aria-label',tr('approvalFullResponse'));card.append(el('label','approval-response-label',tr('approvalFullResponse')),ta);const a=el('div','approval-actions');a.append(actionButton(tr('approvalSubmitResponse'),'primary-button',()=>{try{answerRequest(r,JSON.parse(ta.value))}catch{toast('Invalid JSON','error')}}));card.append(a);return card}
function isCompanionScopedRequest(r){const id=String(r?.id||'');return id.startsWith('ext-comp-int-')||id.startsWith('ext-comp-hint-')||Boolean(r?.params?.companionInteraction||r?.params?.companionApproval)}
function renderApprovals(){const root=$('approvalTray');if(!root)return;const currentTid=state.currentThread?.id||null,nodes=[];for(const r of state.pendingRequests.values()){if(isCompanionScopedRequest(r)){const reqTid=r?.params?.threadId||null;if(!currentTid||!reqTid||!sameThread(currentTid,reqTid))continue}if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(r.method))nodes.push(decisionCard(r));else if(['execCommandApproval','applyPatchApproval'].includes(r.method))nodes.push(legacyDecisionCard(r));else if(r.method==='item/tool/requestUserInput')nodes.push(userInputCard(r));else if(r.method==='mcpServer/elicitation/request')nodes.push(mcpCard(r));else if(r.method==='item/permissions/requestApproval')nodes.push(permissionCard(r));else if(r.method==='item/tool/call'){if(state.meta?.capabilities?.dynamicToolHost?.enabled===true)nodes.push(dynamicToolCard(r));}else nodes.push(rawCard(r))}interactionCards.sync(root,nodes)}
async function submitAnswer(r,result){
  await respond(r.id,result);
  state.pendingRequests.delete(String(r.id));
  renderApprovals();
}
async function answerRequest(r,result){try{await submitAnswer(r,result)}catch(e){toast(e.message,'error')}}
async function refreshMeta(){try{state.meta=await api('/api/meta');syncFlowCreditsMonitor();updateStatus()}catch(e){console.warn(e)}}
function updateStatusLegacy(){if(!state.meta)return;const ready=state.meta.status==='ready';$('connectionDot').className='connection-dot '+(ready?'ready':'error');setHeaderStatus(ready?tr('ready'):tr('degraded'));$('workingDot').classList.toggle('hidden',!state.activeTurnId);$('interrupt').classList.toggle('hidden',!state.activeTurnId)}
function normalizeModels(r){return(r?.data||r?.models||[]).filter(x=>x&&!x.hidden)}
async function loadModels(){
  if(!hasRequest('model/list')){setCollectionSyncFailure('models',null);return}
  if(state.modelLoadInFlight)return state.modelLoadInFlight;
  const task=(async()=>{try{
    const models=[],seen=new Set();let cursor=null;
    for(let page=0;page<100;page++){
      const result=await rpc('model/list',cursor?{cursor}:{});models.push(...normalizeModels(result));
      const next=result?.nextCursor;if(!next)break;
      if(seen.has(String(next)))throw new Error('model/list returned a repeated cursor');
      seen.add(String(next));cursor=next;
      if(page===99)throw new Error('model/list exceeded safe pagination limit');
    }
    state.models=[...new Map(models.map(model=>[modelId(model),model])).values()];
    state.modelLastLoadAt=Date.now();
    setCollectionSyncFailure('models',null);
    if(!hasRequest('config/read')||state.configLoaded)renderModelControls();
  }catch(e){setCollectionSyncFailure('models',e);console.warn(e)}})();
  state.modelLoadInFlight=task;
  try{return await task}finally{if(state.modelLoadInFlight===task)state.modelLoadInFlight=null}
}
function modelId(model){return String(model?.model||model?.id||'')}
function humanizeRawModelId(raw){
  const s=String(raw||'').trim();if(!s)return 'Model';
  if(/[A-Z]/.test(s)&&s.includes(' '))return s;
  return s.replace(/-maas$/i,'').replace(/[-_:]+/g,' ').replace(/\b([a-z0-9.]+)\b/gi,w=>{
    const lw=w.toLowerCase();
    if(lw==='gpt')return 'GPT';if(lw==='oss')return 'OSS';if(lw==='qwen'||lw.startsWith('qwen'))return lw.replace(/^qwen/,'Qwen ');
    if(lw==='deepseek')return 'DeepSeek';if(lw==='gemini')return 'Gemini';if(lw==='gemma')return 'Gemma';if(lw==='grok')return 'Grok';
    if(lw==='claude')return 'Claude';if(lw==='minimax')return 'MiniMax';if(lw==='it')return 'IT';if(lw==='pro')return 'Pro';
    if(lw==='max')return 'Max';if(lw==='flash')return 'Flash';if(lw==='lite')return 'Lite';if(lw==='exp')return 'Exp';
    if(/^\d+b$/i.test(lw))return lw.toUpperCase();if(/^a\d+b$/i.test(lw))return lw.toUpperCase();if(/^v\d/i.test(lw))return 'V'+lw.slice(1);
    return lw.charAt(0).toUpperCase()+lw.slice(1);
  }).replace(/\s+/g,' ').trim();
}
function modelGroupMeta(model){
  const id=modelId(model),rawDisplay=String(model?.displayName||id||'Codex').trim();
  const unauthed=/\(未登录\)|\(unauthenticated\)/i.test(rawDisplay);
  const stripped=rawDisplay.replace(/\s*\((?:Antigravity|DeepSeek|DSH|未登录|unauthenticated)\)\s*/gi,' ').replace(/\s+/g,' ').trim();
  const unauthedSuffix=unauthed?(state.lang==='zh'?' (未登录)':' (Unauthenticated)'):'';
  if(id.startsWith('agy/')){
    return{groupKey:'agy',platform:'agy',badge:'AGY',groupLabel:'Google Antigravity',cleanTitle:(stripped||humanizeRawModelId(id.slice(4))),unauthedSuffix};
  }
  if(id.startsWith('dsh/')){
    return{groupKey:'dsh',platform:'dsh',badge:'DSH',groupLabel:'DeepSeek Harness',cleanTitle:(stripped||humanizeRawModelId(id.slice(4))),unauthedSuffix};
  }
  const companionKey=companionKeyForModel(id);
  if(companionKey){
    const {name:badge,provider}=companions[companionKey];
    const title=`${badge} (${provider})`;
    const onlineTag=model?.companionOnline===false?(state.lang==='zh'?' · 离线':' · Offline'):'';
    return{groupKey:'companion',platform:'companion',badge,groupLabel:(state.lang==='zh'?'伴侣通道':'Companions'),cleanTitle:`${title}${onlineTag}`,unauthedSuffix:''};
  }
  if(id.startsWith('custom/')){
    const parts=id.split('/'),provId=parts[1]||'custom',rawSubId=parts.slice(2).join('/');
    const provMatch=rawDisplay.match(/\(([^()]+)\)\s*$/);
    const rawProv=String(model?.customProviderName||(provMatch?provMatch[1]:provId)||'Custom').trim();
    const provName=((!rawProv||/^(?:new\s*api|new[-_]?api|custom)$/i.test(rawProv))&&(!provId||/^new[-_]?api$/i.test(provId)||/^new\s*api$/i.test(rawProv)))?'Harness':rawProv;
    let title=provMatch?rawDisplay.slice(0,provMatch.index).trim():rawDisplay;
    if(!title||title===rawSubId||title===id)title=humanizeRawModelId(rawSubId||title);
    const groupSuffix=state.lang==='zh'?'第三方模型':'Custom API';
    return{groupKey:`custom:${provId}`,platform:'custom',badge:provName,groupLabel:`${provName} · ${groupSuffix}`,cleanTitle:title,unauthedSuffix};
  }
  const lower=id.toLowerCase(),named=T[state.lang].modelNames?.[lower];
  let clean=named||stripped||id||'Codex';
  if(/^gpt[- ]/i.test(id)&&!/^gpt/i.test(clean))clean='GPT-'+clean;
  return{groupKey:'codex',platform:'codex',badge:'Codex',groupLabel:'OpenAI Codex',cleanTitle:clean,unauthedSuffix};
}
function modelLabel(model){
  const meta=modelGroupMeta(model);
  if(meta.platform==='companion')return meta.cleanTitle;
  return `${meta.badge} · ${meta.cleanTitle}${meta.unauthedSuffix}`;
}
function syncModelSelectDataset(){
  const sel=$('modelSelect');if(!sel)return;
  const v=String(sel.value||'');
  sel.dataset.companion=companionKeyForModel(v);
  sel.dataset.platform=sel.selectedOptions[0]?.dataset.platform||modelGroupMeta({model:v}).platform;
}
function effortValue(value){const v=typeof value==='string'?value:value?.reasoningEffort||value?.effort||'';return String(v||'').toLowerCase()}
function effortLabel(value){const key=effortValue(value),labels={off:'effortOff',none:'effortOff',low:'effortLow',medium:'effortMedium',high:'effortHigh',xhigh:'effortXhigh',max:'effortMax',ultra:'effortUltra'};return tr(labels[key]||key||'reasoning')}
function currentModelScopeKey(scope=collectionScopeFromLocation()){const col=String(scope?.collection||'').trim();return col?`collection:${col}`:'default'}
state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
state.modelSettingsLoaded=Boolean(state.modelSettingsLoaded);
state.modelSettingsInFlight=state.modelSettingsInFlight||null;
async function loadModelSettings(silent=false){
  if(state.modelSettingsInFlight)return state.modelSettingsInFlight;
  const task=(async()=>{
    try{
      const r=await api('/api/model-settings');
      if(r&&typeof r==='object'&&(r.scopes||r.threads)){
        state.serverModelSettings={
          scopes:r.scopes&&typeof r.scopes==='object'?r.scopes:{},
          threads:r.threads&&typeof r.threads==='object'?r.threads:{},
        };
        try{localStorage.removeItem('cweb_external_model_settings_v1')}catch{}
      }
      state.modelSettingsLoaded=true;
      if(!hasRequest('config/read')||state.configLoaded)renderModelControls();
    }catch(error){
      state.modelSettingsLoaded=true;
      if(!silent)console.warn(error);
    }
  })();
  state.modelSettingsInFlight=task;
  try{return await task}finally{if(state.modelSettingsInFlight===task)state.modelSettingsInFlight=null}
}
function resolveScopeDefaultModelChoice(){
  const scopeEntry=state.serverModelSettings?.scopes?.[currentModelScopeKey()];
  if(scopeEntry?.model)return{model:String(scopeEntry.model),effort:effortValue(scopeEntry.effort)};
  if(!collectionScopeFromLocation().collection&&state.codexConfig?.model){
    return{model:String(state.codexConfig.model),effort:effortValue(state.codexConfig.model_reasoning_effort)};
  }
  return{model:'',effort:''};
}
function resolveThreadModelChoice(thread){
  if(!thread?.id)return resolveScopeDefaultModelChoice();
  const tid=String(thread.id);
  const collab=thread.collaborationMode?.settings;
  const collabModel=typeof collab?.model==='string'?collab.model.trim():'';
  const collabEffort=effortValue(collab?.reasoning_effort||collab?.effort);
  const saved=state.serverModelSettings?.threads?.[tid];
  const threadModel=typeof thread.model==='string'?thread.model.trim():'';
  const threadEffort=effortValue(thread.reasoningEffort||thread.effort);
  const threadUpdatedMs=Number(thread.updatedAt||0)>1e11?Number(thread.updatedAt):Number(thread.updatedAt||0)*1000;
  if(saved?.model&&((!threadModel&&!collabModel)||Number(saved.updatedAt||0)>=threadUpdatedMs)){
    return{model:String(saved.model),effort:effortValue(saved.effort)||collabEffort||threadEffort};
  }
  if(collabModel)return{model:collabModel,effort:collabEffort||threadEffort||effortValue(saved?.effort)};
  if(threadModel)return{model:threadModel,effort:threadEffort||effortValue(saved?.effort)};
  return resolveScopeDefaultModelChoice();
}
function resolveActiveModelChoice(){
  if(!state.homeView&&state.currentThread?.id)return resolveThreadModelChoice(state.currentThread);
  return resolveScopeDefaultModelChoice();
}
function currentModel(){return state.models.find(m=>modelId(m)===$('modelSelect').value)}
function renderSpeedTier() {
  const select=$('speedTierSelect'), control=$('speedTierControl'), model=currentModel();
  const tiers=Array.isArray(model?.serviceTiers) ? model.serviceTiers.filter(tier=>tier?.id && tier.name) : [];
  const enabled=tiers.length>0 && !isExternalModelValue(modelId(model)) && hasRequestField('turn/start','serviceTierForTurn') && !$('modelSelect').disabled;
  select.disabled=!enabled;
  control.hidden=!enabled;
  if(!enabled){select.replaceChildren();delete select.dataset.model;return}
  const zh=state.lang==='zh', modelKey=modelId(model);
  const tierName=tier=>zh ? ({priority:'快速',ultrafast:'极速'}[tier.id] || tier.name) : tier.name;
  const choices=[{value:'',text:zh?'沿用默认速度':'Use default speed'}, ...tiers.map(tier=>({
    value:tier.id,
    text:['priority','ultrafast'].includes(tier.id)
      ? tierName(tier)+(zh?' · 用量较高':' · higher usage')
      : tierName(tier),
  }))];
  // Preserve an open native picker during the periodic model/config refresh.
  if(choices.length!==select.length || choices.some(({value,text},i)=>select.options[i]?.value!==value || select.options[i]?.text!==text)){
    select.replaceChildren(...choices.map(({value,text})=>new Option(text,value)));
  }
  let preferred=select.dataset.model===modelKey ? select.value : '';
  try{preferred=localStorage.getItem(scopedStorageKey('cweb_speed_tier_v1')+':'+modelKey)||''}catch{}
  const selected=tiers.find(tier=>tier.id===preferred);
  select.dataset.model=modelKey;
  select.value=selected?.id || '';
  const label=selected ? tierName(selected) : (zh?'速度':'Speed');
  $('speedTierLabel').textContent=label;
  select.setAttribute('aria-label',zh?'生成速度':'Generation speed');
  select.title=(zh?'生成速度 · ':'Generation speed · ')+select.selectedOptions[0].text;
  control.classList.toggle('is-accelerated',Boolean(selected));
}
function selectedTurnTier(model) {
  const select=$('speedTierSelect');
  return select && !select.disabled && select.dataset.model===model ? select.value : '';
}
function renderEfforts(preferred){
  const select=$('effortSelect');
  if(!select)return;
  const model=currentModel(),values=[];
  for(const option of model?.supportedReasoningEfforts||[]){
    const value=effortValue(option);
    if(value&&!values.includes(value))values.push(value);
  }
  const previous=preferred===undefined?select.value:preferred,active=resolveActiveModelChoice();
  const configured=String(active.model||'')===modelId(model)?effortValue(active.effort):'';
  const desired=effortValue(previous)||configured||effortValue(model?.defaultReasoningEffort)||values.at(-1)||'';
  const options=values.length?values.map(v=>new Option(effortLabel(v),v)):[new Option(tr('defaultValue'),'')];
  select.replaceChildren(...options);
  select.value=options.some(o=>o.value===desired)?desired:(options.at(-1)?.value||'');
  select.dataset.empty=values.length?'0':'1';
  const unavailable=!values.length&&Boolean(companionKeyForModel(modelId(model)));
  select.disabled=unavailable||Boolean(Array.isArray(model?.supportedReasoningEfforts)&&!model.supportedReasoningEfforts.length);
  select.classList.toggle('hidden',unavailable);
}
function renderModelControls(){if(!$('modelSelect'))return;if(!state.methods||hasRequest('config/read')&&!state.configLoaded){const modelSelect=$('modelSelect'),effortSelect=$('effortSelect'),label=tr(state.collectionSyncError?'degraded':'configSyncing');modelSelect.replaceChildren(new Option(label,''));effortSelect.replaceChildren(new Option('—',''));modelSelect.disabled=true;effortSelect.disabled=true;window.dispatchEvent(new CustomEvent('cweb:models-rendered'));return}const activeChoice=resolveActiveModelChoice(),scopeChoice=resolveScopeDefaultModelChoice(),fallback=state.models.find(m=>m.isDefault)?.model||modelId(state.models.find(m=>!/未登录|unauthenticated/i.test(String(m?.displayName||''))))||modelId(state.models[0]),allOpts=[],groups=new Map();for(const m of state.models){const val=modelId(m);if(companionKeyForModel(val))continue;
  const unboundDots=companionKeyForModel(val)==='dots' && !(dotsSubscriptions?.bound ?? m.companionOnline ?? true);
  // Keep the selected engine until the user chooses another. Never send a draft to a fallback engine.
  if(unboundDots&&val!==activeChoice.model)continue;
  const meta=modelGroupMeta(m),opt=new Option(modelLabel(m),val);
  if(unboundDots){opt.hidden=true;opt.disabled=true;opt.textContent=state.lang==='zh'?'Dots · 未绑定':'Dots · Unbound'}
  opt.dataset.cleanTitle=meta.cleanTitle;opt.dataset.platform=meta.platform;opt.dataset.badge=meta.badge;allOpts.push(opt);let grp=groups.get(meta.groupKey);if(!grp){grp=document.createElement('optgroup');grp.label=meta.groupLabel;groups.set(meta.groupKey,grp)}grp.appendChild(opt)}if(!allOpts.length){const emptyOpt=new Option(state.lang==='zh'?'暂无可用模型':'No models available','');allOpts.push(emptyOpt);$('modelSelect').replaceChildren(emptyOpt)}else if(groups.size>1){$('modelSelect').replaceChildren(...groups.values())}else{$('modelSelect').replaceChildren(...allOpts)}const candidates=[activeChoice.model,scopeChoice.model,fallback].filter(Boolean),target=candidates.find(val=>allOpts.some(o=>o.value===val))||allOpts[0]?.value||'';$('modelSelect').value=target;$('modelSelect').disabled=false;syncModelSelectDataset();const preferredEffort=target===activeChoice.model&&activeChoice.effort?activeChoice.effort:(target===scopeChoice.model&&scopeChoice.effort?scopeChoice.effort:'');renderEfforts(preferredEffort);window.dispatchEvent(new CustomEvent('cweb:models-rendered'))}
function setConfigSyncStatus(key){state.configSyncStatus=key;const node=$('configSyncStatus');if(node){const label=tr(key),synced=key==='configSynced';node.textContent=synced?'':label;node.dataset.state=key;node.classList.toggle('is-synced',synced);node.classList.toggle('is-attention',!synced);node.title=label;node.setAttribute('role','status');node.setAttribute('aria-label',label);node.setAttribute('aria-live',synced?'off':'polite')}}
state.configReadInFlight=state.configReadInFlight||null;
async function loadCodexConfig(silent=false){
  if(!hasRequest('config/read')){setCollectionSyncFailure('config',null);return}
  if(state.configReadInFlight)return state.configReadInFlight;
  const task=(async()=>{try{if(!silent)setConfigSyncStatus('configSyncing');const r=await rpc('config/read',{cwd:state.meta?.workspace||null,includeLayers:false});state.codexConfig=r?.config||r||null;state.configLoaded=true;renderModelControls();setConfigSyncStatus('configSynced');setCollectionSyncFailure('config',null)}
  catch(error){console.warn(error);state.configLoaded=true;renderModelControls();setConfigSyncStatus('configSyncFailed');setCollectionSyncFailure('config',error)}})();
  state.configReadInFlight=task;
  try{return await task}finally{if(state.configReadInFlight===task)state.configReadInFlight=null}
}
async function persistModelSettings(){
  const model=$('modelSelect').value,effort=$('effortSelect').value;if(!model)return;
  state.controlChangeAt=Date.now();
  const scopeKey=currentModelScopeKey(),activeThreadId=!state.homeView&&state.currentThread?.id?String(state.currentThread.id):'',now=Date.now();
  const isCompanionOnly=/^(dots|muse|gemini)\//i.test(String(model||''));
  const entry={model:String(model),effort:String(effort||''),updatedAt:now};
  state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
  if(!isCompanionOnly)state.serverModelSettings.scopes[scopeKey]=entry;
  if(activeThreadId){
    state.serverModelSettings.threads[activeThreadId]={...entry};
    const isTargetMatch=id=>typeof sameThread==='function'?sameThread(id,activeThreadId):String(id||'')===String(activeThreadId||'');
    const listed=state.threads.find(item=>isTargetMatch(item?.id));
    const cachedEntry=state.threadCache?.get?.(String(activeThreadId));
    const cachedThread=cachedEntry?.value?.thread||(cachedEntry?.value?.turns?cachedEntry.value:null);
    const companionModel=/^(dots|muse|gemini)\//i.test(String(model||''));
    for(const target of [state.currentThread&&(!state.currentThread.id||isTargetMatch(state.currentThread.id))?state.currentThread:null,listed,cachedThread]){
      if(!target)continue;
      target.model=model;
      if(effort)target.reasoningEffort=effort;
      if(!companionModel&&(target.collaborationMode?.mode==='plan'||state.planModeAuthority?.get?.(String(activeThreadId))?.mode==='plan')){
        target.collaborationMode={...(target.collaborationMode||{mode:'plan'}),mode:'plan',settings:{...(target.collaborationMode?.settings||{}),model,reasoning_effort:effort||null}};
      }else{
        delete target.collaborationMode;
      }
    }
    if(companionModel&&typeof cwebSealedObservePlanMode==='function'){
      cwebSealedObservePlanMode({threadId:activeThreadId,collaborationMode:null},activeThreadId);
    }else if(companionModel&&typeof setPlanModeEnabled==='function'){
      setPlanModeEnabled(activeThreadId,false);
    }
  }
  try{localStorage.removeItem('cweb_external_model_settings_v1')}catch{}
  setConfigSyncStatus('configSyncing');
  try{
    await api('/api/model-settings',{method:'PUT',body:JSON.stringify({scopeKey:isCompanionOnly?null:scopeKey,...(activeThreadId?{threadId:activeThreadId}:{}),model,effort})});
    if(activeThreadId&&canWebWrite(activeThreadId)&&!localWebTurnActive()&&hasRequest('thread/settings/update')&&hasRequestField('thread/settings/update','model')){
      const settingsParams={threadId:activeThreadId,model,...(effort&&hasRequestField('thread/settings/update','effort')?{effort}:{})};
      void rpc('thread/settings/update',autonomousParams('thread/settings/update',settingsParams)).catch(()=>{});
    }
    if(!collectionScopeFromLocation().collection&&!isExternalModelValue(model)&&!state.configSyncBusy&&(hasRequest('config/batchWrite')||hasRequest('config/value/write'))&&canWebWrite()){
      state.configSyncBusy=true;
      try{
        const edits=[{keyPath:'model',mergeStrategy:'replace',value:model}];
        if(effort)edits.push({keyPath:'model_reasoning_effort',mergeStrategy:'replace',value:effort});
        if(hasRequest('config/batchWrite'))await rpc('config/batchWrite',{edits,reloadUserConfig:true});
        else for(const edit of edits)await rpc('config/value/write',{...edit});
        await loadCodexConfig(true);
      }finally{state.configSyncBusy=false}
    }
    setConfigSyncStatus('configSynced');
  }catch(error){
    console.warn(error);setConfigSyncStatus('configWriteFailed');
    toast(tr('configWriteFailed')+': '+shortText(error.message,96),'error');
  }
}
function startConfigSync(){if(state.configSyncTimer)clearInterval(state.configSyncTimer);state.configSyncTimer=setInterval(()=>{if(document.visibilityState!=='hidden'&&!state.configSyncBusy&&Date.now()-state.controlChangeAt>1200)loadCodexConfig(true)},5000);window.addEventListener('focus',()=>{if(!state.configSyncBusy)loadCodexConfig(true)});document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&!state.configSyncBusy)loadCodexConfig(true)})}
function startModelSync(){
  if(state.modelSyncTimer)clearInterval(state.modelSyncTimer);
  const sync=()=>{if(document.visibilityState!=='hidden'&&Date.now()-Number(state.modelLastLoadAt||0)>5*60_000)void loadModels()};
  state.modelSyncTimer=window.setInterval(sync,60_000);
  window.addEventListener('focus',sync);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')sync()});
}
function capabilityAuthLabel(value){const key=String(value||'').toLowerCase();return key==='bearertoken'?'Bearer token':key==='notloggedin'?tr('capabilityNotLoggedIn'):key==='unsupported'?tr('capabilityUnsupported'):String(value||'—')}
function mcpCapabilityGroup(result){const rows=(result?.data||[]).map(server=>{const tools=server?.tools&&typeof server.tools==='object'?Object.keys(server.tools).length:0,resources=Array.isArray(server?.resources)?server.resources.length:0,templates=Array.isArray(server?.resourceTemplates)?server.resourceTemplates.length:0,auth=String(server?.authStatus||''),active=tools+resources+templates>0,statusKey=active?'capabilityActive':auth==='notLoggedIn'?'capabilityNotLoggedIn':auth==='unsupported'?'capabilityUnsupported':'capabilityInactive';return{name:server?.name||'MCP server',statusKey,ready:active,auth,toolCount:tools,resourceCount:resources,technical:[server?.pluginId?'plugin: '+server.pluginId:'',server?.serverInfo?.version?'version: '+server.serverInfo.version:''].filter(Boolean).join(' · ')}});return{id:'mcp',labelKey:'capabilityMcp',unitKey:'capabilityServiceCount',count:rows.length,rows,method:'mcpServerStatus/list'}}
function skillsCapabilityGroup(result){const rows=[];for(const workspace of result?.data||[]){for(const skill of workspace?.skills||[]){rows.push({name:skill?.name||skill?.id||'Skill',statusKey:'capabilityEnabled',ready:true,description:skill?.description||'',technical:[workspace?.cwd||workspace?.path||'',skill?.path||''].filter(Boolean).join(' · ')})}}return{id:'skills',labelKey:'capabilitySkills',unitKey:'capabilitySkillCount',count:rows.length,workspaceCount:(result?.data||[]).length,rows,method:'skills/list'}}
function pluginCapabilityGroup(result){const rows=[];for(const market of result?.marketplaces||[]){for(const plugin of market?.plugins||[]){if(!plugin?.installed||plugin.enabled===false)continue;rows.push({name:plugin?.name||String(plugin?.id||'').split('@')[0]||'Plugin',statusKey:'capabilityEnabled',ready:true,description:market?.interface?.displayName||market?.name||'',technical:[plugin?.id||'',plugin?.version?'version: '+plugin.version:''].filter(Boolean).join(' · ')})}}return{id:'plugins',labelKey:'capabilityPlugins',unitKey:'capabilityPluginCount',count:rows.length,rows,method:'plugin/list',experimental:true}}
function appCapabilityGroup(result){const rows=(result?.apps||[]).map(app=>{const callable=app?.enabled!==false&&app?.callable!==false;return{id:app?.id||'',name:app?.runtimeName||app?.name||app?.id||'App',statusKey:callable?'capabilityCallable':app?.enabled===false?'capabilityInactive':'capabilityEnabled',ready:callable,technical:[app?.id||'',app?.callable===false?'callable: false':'callable: true'].filter(Boolean).join(' · ')}});return{id:'apps',labelKey:'capabilityApps',unitKey:'capabilityAppCount',count:rows.length,rows,method:'app/installed'}}
function capabilityGroupSummary(group){const count=group.count||0,unit=tr(group.unitKey),base=group.id==='skills'&&group.workspaceCount!=null?count+' '+unit+' · '+group.workspaceCount+' '+tr('capabilityWorkspaceCount'):count+' '+unit;return group.experimental?base+' · '+(state.lang==='zh'?'实验接口':'experimental API'):base}
function capabilityRowMeta(row){const parts=[];if(row.auth)parts.push(tr('capabilityAuth')+': '+capabilityAuthLabel(row.auth));if(row.toolCount)parts.push(row.toolCount+' '+tr('capabilityTools'));if(row.resourceCount)parts.push(row.resourceCount+' '+tr('capabilityResources'));if(row.description)parts.push(shortText(row.description,100));return parts.join(' · ')}
function renderCapabilities(model){const root=$('capabilityCards');if(!root)return;const groups=model?.groups||[];if(!groups.length)root.replaceChildren(el('div','capability-loading',tr('capabilityNoData')));else root.replaceChildren(...groups.map(group=>{const node=el('details','capability-group'),summary=el('summary','capability-group-summary'),copy=el('div','capability-group-copy'),ready=group.rows.some(row=>row.ready);node.open=false;if(group.id)node.dataset.capabilityGroup=group.id;copy.append(el('strong','capability-group-label',tr(group.labelKey)),el('small','capability-group-detail',capabilityGroupSummary(group)));summary.append(copy,el('span','capability-state '+(ready?'ready':'unavailable'),ready?tr('capabilityReady'):tr('capabilityUnavailable')));const body=el('div','capability-group-body');for(const row of group.rows){const item=el('div','capability-row'),rowCopy=el('div','capability-row-copy');if(row.id)item.dataset.capabilityRowId=row.id;rowCopy.append(el('strong','capability-row-name',row.name));const meta=capabilityRowMeta(row);if(meta)rowCopy.append(el('small','capability-row-meta',meta));item.append(rowCopy,el('span','capability-state '+(row.ready?'ready':'unavailable'),tr(row.statusKey)));if(row.technical){const technical=el('details','capability-technical');technical.append(el('summary','',tr('capabilityTechnical')),el('code','',row.technical));item.append(technical)}body.append(item)}const technical=el('details','capability-group-technical');technical.append(el('summary','',tr('capabilityTechnical')),el('code','',group.method));body.append(technical);node.append(summary,body);return node}));const total=groups.reduce((sum,group)=>sum+group.count,0);$('capabilityStatus').textContent=groups.length?groups.length+' '+(state.lang==='zh'?'类官方能力':'official capability groups')+' · '+total+' '+(state.lang==='zh'?'项':'items')+' · '+tr('capabilityLoaded'):tr('capabilityNoData');window.dispatchEvent(new CustomEvent('cweb:capabilities-rendered',{detail:model}))}
state.capabilityReadInFlight=state.capabilityReadInFlight||null;
async function loadCapabilitySummary(force=false){if(state.capabilities&&!force){renderCapabilities(state.capabilities);return state.capabilities}if(!force&&state.capabilityReadInFlight)return state.capabilityReadInFlight;$('capabilityCards').replaceChildren(el('div','capability-loading is-fetching',tr('capabilityLoading')));const task=(async()=>{if(force&&state.meta?.platform?.codexAvailable!==false&&hasRequest('config/mcpServer/reload')){try{await rpc('config/mcpServer/reload',{})}catch(error){console.warn('config/mcpServer/reload',error)}}const specs=[['mcpServerStatus/list',mcpCapabilityGroup],['skills/list',skillsCapabilityGroup],['plugin/list',pluginCapabilityGroup],['app/installed',appCapabilityGroup]].filter(([method])=>method!=='plugin/list'||Boolean(state.meta?.capabilities?.experimentalApi));const activeSpecs=state.meta?.platform?.codexAvailable===false?[]:specs;const results=await Promise.all(activeSpecs.map(async([method,builder])=>{if(!hasRequest(method))return null;try{const result=method==='mcpServerStatus/list'?{data:await collectMcpPages(page=>rpc(method,{limit:100,...page}))}:await rpc(method,method==='app/installed'&&force?{forceRefresh:true}:{});return result?builder(result):null}catch(error){console.warn(method,error);return null}}));state.capabilities={groups:results.filter(Boolean),loadedAt:Date.now()};renderCapabilities(state.capabilities);return state.capabilities})();state.capabilityReadInFlight=task;try{return await task}finally{if(state.capabilityReadInFlight===task)state.capabilityReadInFlight=null}}
function resizePrompt(){const p=$('prompt');p.style.height='auto';p.style.height=Math.min(p.scrollHeight,190)+'px';syncContextUsagePanel()}
const timelineScroll=createTimelineScrollController($('timeline'),{nearThreshold:100,isAutoScrollEnabled:()=>state.autoScrollEnabled!==false,onStateChange:()=>$('jumpBottom')?.classList.toggle('hidden',!timelineScroll.shouldShowJumpBottom())});
// The in-flow choice card changes the available reading height. Follow
// only when the user hasn't scrolled up, disabled follow or started touching.
if(window.ResizeObserver&&$('approvalTray')){
  new ResizeObserver(([entry])=>{
    if(entry.target.querySelector('.companion-interaction-card'))timelineScroll.scrollToBottom();
  }).observe($('approvalTray'));
}
function nearBottom(){return timelineScroll.isNearBottom()}
function scrollBottom(force=false){timelineScroll.scrollToBottom({force:Boolean(force),immediate:Boolean(force)})}
const sidebarMedia=window.matchMedia('(max-width:760px)');
$('sidebar').tabIndex=-1;
const sidebarFocus=createOverlayFocus({document,panel:$('sidebar'),initialFocus:$('sidebar'),background:[document.querySelector('main')],media:sidebarMedia});
function syncSidebarFocus(){const mobile=sidebarMedia.matches;$('sidebar').inert=mobile?!$('sidebar').classList.contains('open'):$('app').classList.contains('sidebar-collapsed');if(!mobile){$('sidebar').classList.remove('open');$('sidebarScrim').classList.add('hidden');sidebarFocus.close({restoreFocus:false})}}
function openMobileSidebar(){$('sidebar').classList.add('open');$('sidebarScrim').classList.remove('hidden');syncSidebarFocus();sidebarFocus.open($('menuToggle'));try{window.dispatchEvent(new CustomEvent('cweb:sidebar-opened'))}catch{}}
function closeMobileSidebar(){$('sidebar').classList.remove('open');$('sidebarScrim').classList.add('hidden');sidebarFocus.close();syncSidebarFocus()}
sidebarMedia.addEventListener('change',syncSidebarFocus);
const protocolFocus=createOverlayFocus({document,panel:$('protocolPanel'),initialFocus:$('closeProtocol'),background:[document.querySelector('main'),$('sidebar')]});
function closeDrawer(){$('protocolPanel').classList.add('hidden');$('protocolPanel').setAttribute('aria-hidden','true');protocolFocus.close();syncSidebarFocus()}
function openDrawer(){const topBtn=$('openProtocolTop');const fallbackTrigger=(topBtn&&!topBtn.hidden)?topBtn:$('menuToggle');const trigger=sidebarMedia.matches&&$('sidebar').contains(document.activeElement)?fallbackTrigger:document.activeElement;closeMobileSidebar();$('protocolPanel').classList.remove('hidden');$('protocolPanel').setAttribute('aria-hidden','false');protocolFocus.open(trigger);void loadCapabilitySummary().then(()=>{for(const d of document.querySelectorAll('#capabilityCards > details.capability-group'))d.open=false;window.dispatchEvent(new CustomEvent('cweb:drawer-opened'))})}
function goHome(){if(localWebTurnActive()){toast(tr('homeBlockedWhileRunning'),'warning');return}try{localStorage.setItem('cweb_last_workspace','codex')}catch{}closeMobileSidebar();closeDrawer();closeNewThreadModal();state.archivedView=false;state.fullHistoryMode=false;state.homeView=true;const threadId=state.currentThread?.id;if(threadId){clearSelectedThread(threadId,{preserveLastThread:true});renderModelControls();renderThreads();return}invalidateThreadSelection();$('threadTitle').textContent=tr('welcome');setWorkspaceHeader(state.meta?.workspace);$('timeline').classList.add('hidden');$('emptyState').classList.remove('hidden');renderCollectionContext();renderHistoryModeButton();renderModelControls();renderThreads();renderApprovals();updateStatus()}
function clampDrawerWidth(width){return Math.max(320,Math.min(920,Math.min(window.innerWidth-24,width)))}
function setDrawerWidth(width){const value=clampDrawerWidth(width);$('protocolPanel').style.setProperty('--drawer-width',`${value}px`);localStorage.setItem('cweb_drawer_width',String(value));return value}
function setupDrawerResize(){const panel=$('protocolPanel'),handle=$('protocolResize');if(!panel||!handle)return;const saved=Number(localStorage.getItem('cweb_drawer_width'));if(Number.isFinite(saved)&&saved>0)setDrawerWidth(saved);let startX=0,startWidth=0,activePointer=null;const stop=()=>{document.body.classList.remove('drawer-resizing');if(activePointer!==null&&handle.hasPointerCapture?.(activePointer))handle.releasePointerCapture(activePointer);activePointer=null};handle.addEventListener('pointerdown',e=>{if(window.innerWidth<=760)return;activePointer=e.pointerId;startX=e.clientX;startWidth=panel.getBoundingClientRect().width;handle.setPointerCapture?.(e.pointerId);document.body.classList.add('drawer-resizing');e.preventDefault()});handle.addEventListener('pointermove',e=>{if(activePointer===null)return;setDrawerWidth(startWidth+startX-e.clientX)});handle.addEventListener('pointerup',stop);handle.addEventListener('pointercancel',stop);handle.addEventListener('keydown',e=>{if(e.key==='ArrowLeft'){setDrawerWidth(panel.getBoundingClientRect().width-32);e.preventDefault()}if(e.key==='ArrowRight'){setDrawerWidth(panel.getBoundingClientRect().width+32);e.preventDefault()}if(e.key==='Home'){setDrawerWidth(320);e.preventDefault()}if(e.key==='End'){setDrawerWidth(920);e.preventDefault()}})}
async function afterLogin(){state.runtimeSettingsLoading=true;$('loginModal').classList.add('hidden');$('loginModal').setAttribute('aria-hidden','true');[state.meta,state.methods]=await Promise.all([api('/api/meta'),api('/api/methods')]);if(collectionScopeFromLocation().collection&&state.meta.status!=='ready')throw new Error(state.meta.error||tr('collectionSyncFailed'));setCollectionSyncFailure('startup',null);setWorkspaceHeader(state.meta.workspace);updateStatus();connectEvents();await Promise.all([refreshThreads(),loadModels(),loadModelSettings(true),restoreLastThread(),loadCodexConfig()]);state.runtimeSettingsLoading=false;startConfigSync();startModelSync();await loadControl();applyI18n();renderWriteControls();renderThreads();bridgeControlEvents(state.eventSource);startRuntimeRecoveryMonitor();window.dispatchEvent(new CustomEvent('cweb:app-ready',{detail:{scope:collectionScopeFromLocation(),meta:state.meta}}))}
const BOOT_RETRY_DELAYS=[500,1000,2000,3000];
async function boot(attempt=0){
  if(attempt===0){applyI18n();setupDrawerResize()}
  try{
    const session=await api('/api/session');
    if(session.authRequired&&!session.authenticated){$('loginModal').classList.remove('hidden');$('loginModal').setAttribute('aria-hidden','false');return}
    await afterLogin();
  }catch(error){
    if(isTransientGatewayError(error)&&attempt<BOOT_RETRY_DELAYS.length){
      $('statusLine').textContent=tr('reconnect');
      await new Promise(resolve=>setTimeout(resolve,BOOT_RETRY_DELAYS[attempt]));
      return boot(attempt+1);
    }
    if(!collectionScopeFromLocation().collection)throw error;
    console.error(error);reportCollectionStartupFailure(error);
  }
}
let disposeSessionRenewal=null;
const afterLoginBeforeSessionRenewal=afterLogin;
afterLogin=async()=>{const result=await afterLoginBeforeSessionRenewal();disposeSessionRenewal?.();disposeSessionRenewal=installSessionRenewal({readSession:()=>api('/api/session'),onExpired:()=>{$('loginModal').classList.remove('hidden');$('loginModal').setAttribute('aria-hidden','false')}});return result};
$('loginForm').addEventListener('submit',async e=>{e.preventDefault();$('loginError').textContent='';try{await api('/api/login',{method:'POST',body:JSON.stringify({token:$('token').value})});$('token').value='';await afterLogin()}catch(x){reportCollectionStartupFailure(x);$('loginError').textContent=x.message}});
$('newThreadForm').addEventListener('submit',async e=>{e.preventDefault();const pending=state.newThreadResolver;const thread=await createThread($('newThreadCwd').value);if(thread&&pending&&(pending.text||state.attachments.length)){if(pending.text)$('prompt').value=pending.text;await sendPrompt()}});
$('homeButton').onclick=goHome;if($('newThread'))$('newThread').onclick=openNewThreadModal;if($('newSandboxThread'))$('newSandboxThread').onclick=openNewSandboxThread;$('emptyNewThread').onclick=openNewThreadModal;$('closeNewThread').onclick=closeNewThreadModal;$('cancelNewThread').onclick=closeNewThreadModal;$('attachButton').onclick=()=>$('attachmentInput').click();$('attachmentInput').addEventListener('change',e=>handleAttachmentFiles(e.target.files));$('refreshCapabilities').onclick=()=>loadCapabilitySummary(true);$('refreshThreads').onclick=refreshThreads;$('send').onclick=sendPrompt;$('interrupt').onclick=interrupt;$('threadSearch').oninput=()=>renderThreads();$('modelSelect').onchange=()=>{syncModelSelectDataset();renderEfforts();persistModelSettings()};$('effortSelect').onchange=persistModelSettings;$('openProtocol').onclick=openDrawer;$('openProtocolTop').onclick=openDrawer;$('closeProtocol').onclick=()=>$('protocolPanel').classList.add('hidden');$('menuToggle').onclick=openMobileSidebar;$('sidebarScrim').onclick=closeMobileSidebar;$('collapseSidebar').onclick=()=>{$('app').classList.add('sidebar-collapsed');localStorage.setItem('cweb_sidebar','collapsed');syncSidebarFocus();$('expandSidebar').focus()};$('expandSidebar').onclick=()=>{$('app').classList.remove('sidebar-collapsed');localStorage.removeItem('cweb_sidebar');syncSidebarFocus();$('collapseSidebar').focus()};$('langToggle').onclick=()=>{state.lang=state.lang==='zh'?'en':'zh';localStorage.setItem('cweb_lang',state.lang);applyI18n()};$('logout').onclick=async()=>{try{await api('/api/logout',{method:'POST',body:'{}'})}finally{location.reload()}};$('prompt').addEventListener('input',resizePrompt);$('prompt').addEventListener('paste',handleClipboardPaste);$('prompt').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();sendPrompt()}});$('jumpBottom').onclick=()=>timelineScroll.scrollToBottom({force:true,immediate:true,respectTouch:false});document.addEventListener('keydown',e=>{if(document.querySelector('.action-dialog'))return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();openNewThreadModal()}if(e.key==='Escape'){closeMobileSidebar();$('protocolPanel').classList.add('hidden')}});if(localStorage.getItem('cweb_sidebar')==='collapsed')$('app').classList.add('sidebar-collapsed');
let bootRetryPending=false;
const runBoot=()=>boot().then(()=>{bootRetryPending=false}).catch(e=>{console.error(e);bootRetryPending=true;const msg=friendlyGatewayError(e);$('statusLine').textContent=msg;if(!isCompanionWorkspaceActive())toast(msg,'error')});
void runBoot();
window.addEventListener('online',()=>{if(bootRetryPending&&!state.meta)void runBoot()});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&bootRetryPending&&!state.meta)void runBoot()});
syncSidebarFocus();

// Resolve the current composer handler for mouse clicks as well as keyboard input.
$('send').onclick=()=>sendPrompt();
$('send')?.addEventListener('pointerdown',e=>{if(!$('send').disabled&&(e.pointerType!=='mouse'||e.button===0))e.preventDefault()});
$('deliveryStatus')?.addEventListener('pointerdown',e=>{if(e.target?.closest?.('button,.queued-delivery-copy')&&(e.pointerType!=='mouse'||e.button===0))e.preventDefault()});
// Keep overlay state and the resizable drawer synchronized for mouse, keyboard, and Escape paths.
$('closeProtocol').onclick=closeDrawer;
$('newThreadModal').addEventListener('click',e=>{if(e.target===e.currentTarget)closeNewThreadModal()});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){closeDrawer();if(!$('newThreadModal').classList.contains('hidden'))closeNewThreadModal()}});
window.addEventListener('resize',()=>{if(!$('protocolPanel').classList.contains('hidden'))setDrawerWidth($('protocolPanel').getBoundingClientRect().width)});
window.addEventListener('resize',syncContextUsagePanel);
window.visualViewport?.addEventListener('resize',syncContextUsagePanel);
window.visualViewport?.addEventListener('scroll',syncContextUsagePanel);
$('contextUsage').addEventListener('toggle',syncContextUsagePanel);

// Archive parity sentinel: keep the declared item list reachable from the shipped UI module.
void THREAD_ITEM_TYPES;

/* Human-facing runtime guards and the persistent official-plan affordance. */
const OFFICIAL_PLAN_STORAGE_KEY='cweb_official_plans_v1';
state.officialPlanReplayByThread=state.officialPlanReplayByThread||new Map();
function readOfficialPlanStore(){try{const raw=JSON.parse(localStorage.getItem(scopedStorageKey(OFFICIAL_PLAN_STORAGE_KEY))||'{}');return raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}}catch{return{}}}
function persistOfficialPlanSnapshot(snapshot){if(!snapshot?.threadId||!snapshot?.turnId)return;try{const store=readOfficialPlanStore();store[`${snapshot.threadId}:${snapshot.turnId}`]=snapshot;const entries=Object.entries(store).slice(-128);localStorage.setItem(scopedStorageKey(OFFICIAL_PLAN_STORAGE_KEY),JSON.stringify(Object.fromEntries(entries)))}catch{/* storage is optional */}}
function loadOfficialPlansForThread(threadId){const id=String(threadId||'');if(!id)return;for(const snapshot of Object.values(readOfficialPlanStore()))if(snapshot?.threadId===id&&snapshot?.turnId)state.officialPlans.set(String(snapshot.turnId),snapshot)}
function closeOpenOfficialPlans(except=null){document.querySelectorAll('.official-plan.open').forEach(node=>{if(node===except)return;node.classList.remove('open');node.querySelector('.official-plan-trigger')?.setAttribute('aria-expanded','false');node.querySelector('.official-plan-details')?.setAttribute('aria-hidden','true');if(String(state.officialPlanExpandedTurnId||'')===String(node.dataset.turnId||''))state.officialPlanExpandedTurnId=null})}
function mobilePlanInteraction(){return Boolean(window.matchMedia?.('(max-width:760px)').matches||window.matchMedia?.('(pointer:coarse)').matches||window.innerWidth<=760)}
function renderOfficialPlanInteractive(snapshot,expanded=false){const node=el('section','official-plan');node.dataset.turnId=String(snapshot.turnId||'');node.dataset.officialSource='turn/plan/updated';const trigger=el('button','official-plan-trigger');trigger.type='button';const head=el('div','official-plan-head');const copy=el('div','official-plan-copy');const activeIndex=snapshot.plan.findIndex(step=>planStatus(step)==='inProgress');const pendingIndex=snapshot.plan.findIndex(step=>planStatus(step)==='pending');const current=activeIndex>=0?activeIndex+1:pendingIndex>=0?pendingIndex+1:snapshot.plan.length;const completed=snapshot.plan.filter(step=>planStatus(step)==='completed').length;const complete=completed===snapshot.plan.length;copy.append(el('strong','official-plan-title',tr('officialPlan')),el('small','official-plan-progress',planProgressText(Math.max(1,current),snapshot.plan.length)));head.append(copy,el('span','official-plan-state',complete?tr('planCompleted'):tr('planInProgress')),el('span','official-plan-count',`${completed}/${snapshot.plan.length}`));trigger.append(head);const details=el('div','official-plan-details');details.setAttribute('aria-hidden',expanded?'false':'true');if(snapshot.explanation)details.append(el('p','official-plan-explanation',snapshot.explanation));const list=el('ol','official-plan-steps');snapshot.plan.forEach((step,index)=>{const status=planStatus(step),row=el('li',`official-plan-step ${status}`),icon=el('span','official-plan-step-icon',status==='completed'?'✓':status==='inProgress'?'•':'○'),label=String(step?.step||step?.title||step?.text||'').trim();if(!label)return;row.append(icon,el('span','official-plan-step-label',label));row.dataset.status=status;row.setAttribute('aria-label',`${index+1}. ${label} · ${tr(status==='completed'?'planCompleted':status==='inProgress'?'planInProgress':'planPending')}`);list.append(row)});details.append(list);node.append(trigger,details);const setExpanded=open=>{closeOpenOfficialPlans(open?node:null);node.classList.toggle('open',open);trigger.setAttribute('aria-expanded',String(open));details.setAttribute('aria-hidden',String(!open))};trigger.setAttribute('aria-expanded',String(expanded));trigger.addEventListener('click',event=>{if(!mobilePlanInteraction())return;event.preventDefault();event.stopPropagation();setExpanded(!node.classList.contains('open'))});if(expanded)setExpanded(true);return node}
renderOfficialPlan=renderOfficialPlanInteractive;
upsertOfficialPlan=(turnId,payload)=>{const base=officialPlanSnapshot(turnId,payload);if(!base)return;const snapshot={...base,threadId:String(payload?.threadId||state.currentThread?.id||'')};state.officialPlans.set(snapshot.turnId,snapshot);persistOfficialPlanSnapshot(snapshot);const block=$('timeline')?.querySelector('[data-turn-id="'+CSS.escape(snapshot.turnId)+'"]');if(!block)return;const old=block.querySelector('.official-plan'),node=renderOfficialPlan(snapshot,Boolean(old?.classList.contains('open')));if(old)old.replaceWith(node);else{const anchor=block.querySelector('.work-group');if(anchor)block.insertBefore(node,anchor);else block.append(node)}};
restoreOfficialPlan=(turnId,block)=>{const snapshot=state.officialPlans.get(String(turnId||''));if(!snapshot||!block)return;const old=block.querySelector('.official-plan'),node=renderOfficialPlan(snapshot,Boolean(old?.classList.contains('open')));if(old)old.replaceWith(node);else{const anchor=block.querySelector('.work-group');if(anchor)block.insertBefore(node,anchor);else block.append(node)}};

function isProtocolNoiseItem(item){const method=String(item?.method||item?.notification||item?.event||'').trim(),type=String(item?.type||'').trim();return method==='turn/plan/updated'||type==='turn/plan/updated'}
const baseRenderTurnBlock=renderTurnBlock;
renderTurnBlock=turn=>{if(!turn||!Array.isArray(turn.items))return baseRenderTurnBlock(turn);const items=turn.items.filter(item=>!isProtocolNoiseItem(item));return items.length===turn.items.length?baseRenderTurnBlock(turn):baseRenderTurnBlock({...turn,items})};
const baseRenderThread=renderThread;
renderThread=thread=>{loadOfficialPlansForThread(thread?.id,thread);const result=baseRenderThread(thread);removeIgnoredProtocolEvents();return result};
function notificationThreadId(message){const p=message?.params||{},direct=p.threadId||p.thread?.id||p.turn?.threadId||p.item?.threadId||p.item?.thread?.id;if(direct)return String(direct);const turnId=p.turnId||p.turn?.id||p.itemId||p.item?.id;return turnId&&state.currentThread?.id?String(state.currentThread.id):''}
const baseAppendLive=appendLive;
appendLive=message=>{invalidateThreadCache(notificationThreadId(message));const method=String(message?.method||'').trim();if(method==='turn/diff/updated'||method==='turn/moderationMetadata'){removeIgnoredProtocolEvents();return}return baseAppendLive(message)};
const baseAppendLiveLegacy=appendLiveLegacy;
appendLiveLegacy=message=>{invalidateThreadCache(notificationThreadId(message));const method=String(message?.method||'').trim();if(method==='turn/diff/updated'||method==='turn/moderationMetadata'){removeIgnoredProtocolEvents();return}return baseAppendLiveLegacy(message)};
const baseToast=toast;
toast=(text,kind='',action=null,options=null)=>{const message=String(text||'');if(/^Dynamic Tool Host is not configured for /.test(message)||/^Dynamic Tool is not registered: /.test(message))return;return baseToast(text,kind,action,options)};
/* Touch plans stay open until their own trigger is tapped again, another plan
   is opened, the thread changes, or the official Turn ends. A document-level
   outside-click closer made the mobile card disappear while the user was
   trying to read it. Desktop still uses the CSS hover/focus preview. */
document.addEventListener('keydown',event=>{if(event.key==='Escape')closeOpenOfficialPlans()});

// Keep the context meter attached to every status refresh without coupling the
// transport-specific notification handler to the presentation layer.

/* Official paginated history. Quick view is a bounded recent window; full
   history is the only human-facing flow that walks older cursors. */
const QUICK_HISTORY_PAGE_SIZE=10;
const FULL_HISTORY_PAGE_SIZE=10;
const HISTORY_ITEM_PAGE_SIZE=32;
const QUICK_HISTORY_HYDRATION_CONCURRENCY=2;
const OFFICIAL_SEARCH_PAGE_SIZE=100;
state.historyPager=null;
state.historyPagerByThread=state.historyPagerByThread||new BoundedCache({maxEntries:64});
state.threadReadInFlight=state.threadReadInFlight||new Map();
state.historyReadGeneration=state.historyReadGeneration||new Map();
state.fullHistoryMode=false;
state.turnTimings=state.turnTimings||new Map();
state.skipQuietThreadReload=null;
const TURN_TIMING_STORAGE_KEY='cweb_turn_timings_v1';

function historyViewKey(){return state.fullHistoryMode?'full':'recent'}
function historyPagerKey(threadId,mode=historyViewKey()){return `${mode}:${String(threadId||'')}`}
function historyPagingAvailable(){return hasOfficialHistoryPaging(state.methods,state.historyPagingDisabled)}
function historyThreadPagingAvailable(thread=state.currentThread){const mode=String(thread?.historyMode||'').toLowerCase();return historyPagingAvailable()&&(mode!=='legacy'||thread?.cwebHistoryPaging===true)}
function disableExperimentalHistory(){if(state.historyPagingDisabled)return false;state.historyPagingDisabled=true;state.fullHistoryMode=false;state.historyPager=null;state.historyPagerByThread?.clear();state.threadCache.clear();state.historySearchQuery='';state.historySearchOccurrences=null;state.historySearchOccurrenceQuery='';state.historySearchOccurrenceThreadId='';state.historySearchUnavailable=false;if(!state.historyFallbackNotified){state.historyFallbackNotified=true;toast(tr('historyFallback'),'warning')}if(typeof sealedResetHistoryHydration==='function')sealedResetHistoryHydration();if(typeof renderHistoryModeButton==='function')renderHistoryModeButton();if(typeof renderHistoryPager==='function')renderHistoryPager();if(typeof renderHistorySearch==='function')renderHistorySearch();return true}
function stableHistoryReload(threadId){const key=String(threadId||'');if(!key||String(state.currentThread?.id||'')!==key)return Promise.resolve(null);const current=state.historyFallbackReload;if(current?.threadId===key&&current.promise)return current.promise;const promise=selectThread(key,{force:true,quiet:true,retry:true});state.historyFallbackReload={threadId:key,promise};return promise.finally(()=>{if(state.historyFallbackReload?.promise===promise)state.historyFallbackReload=null})}
function readTurnTimingStore(){try{const value=JSON.parse(localStorage.getItem(scopedStorageKey(TURN_TIMING_STORAGE_KEY))||'{}');return value&&typeof value==='object'&&!Array.isArray(value)?value:{}}catch{return{}}}
for(const [key,value] of Object.entries(readTurnTimingStore()))if(value&&typeof value==='object')state.turnTimings.set(key,value);
function finiteMs(value){if(value===null||value===undefined||typeof value==='boolean'||typeof value==='string'&&!value.trim())return null;const number=Number(value);return Number.isFinite(number)&&number>=0?number:null}
function epochMs(value){if(value===undefined||value===null||value==='')return null;if(typeof value==='number'||/^[0-9]+(?:\.[0-9]+)?$/.test(String(value))){const number=Number(value);return Number.isFinite(number)?(number>1e12?number:number*1000):null}const parsed=Date.parse(String(value));return Number.isFinite(parsed)?parsed:null}
function timingKey(threadId,turnId){return `${String(threadId||'')}:${String(turnId||'')}`}
function saveTurnTiming(threadId,turnId,value){if(!threadId||!turnId)return;const key=timingKey(threadId,turnId),next={...value,threadId:String(threadId),turnId:String(turnId)};state.turnTimings.delete(key);state.turnTimings.set(key,next);while(state.turnTimings.size>256)state.turnTimings.delete(state.turnTimings.keys().next().value);try{localStorage.setItem(scopedStorageKey(TURN_TIMING_STORAGE_KEY),JSON.stringify(Object.fromEntries(state.turnTimings)))}catch{/* optional browser storage */}}
function storedTurnTiming(turn){const threadId=turn?.threadId||state.currentThread?.id,turnId=turn?.id;if(!threadId||!turnId)return null;return state.turnTimings.get(timingKey(threadId,turnId))||null}
function officialTurnDurationMs(turn){const explicit=finiteMs(turn?.durationMs);if(explicit!==null)return explicit;const stored=storedTurnTiming(turn),storedDuration=finiteMs(stored?.durationMs);if(storedDuration!==null)return storedDuration;const started=epochMs(turn?.startedAt)||epochMs(stored?.startedAtMs),completed=epochMs(turn?.completedAt)||epochMs(stored?.completedAtMs);return started!==null&&completed!==null?Math.max(0,completed-started):null}
function displayDuration(ms){const value=finiteMs(ms);return value===null?'':value<1000?'0s':humanDuration(value)}
turnDuration=turn=>displayDuration(officialTurnDurationMs(turn));
function updateTurnHeaderDuration(turnId,ms){const block=$('timeline')?.querySelector('[data-turn-id="'+CSS.escape(String(turnId||''))+'"]'),detail=block?.querySelector('.turn-header-detail');if(detail){detail.textContent=displayDuration(ms);detail.classList.toggle('has-duration',Boolean(displayDuration(ms)))}}
function observeTurnStarted(threadId,turnId,turn={}){if(!threadId||!turnId)return;const old=state.turnTimings.get(timingKey(threadId,turnId))||{},startedAtMs=epochMs(turn.startedAt)||old.startedAtMs||runtimeClock.now();saveTurnTiming(threadId,turnId,{...old,startedAtMs,completedAtMs:null,durationMs:finiteMs(turn.durationMs)})}
function observeTurnCompleted(threadId,turnId,turn={}){if(!threadId||!turnId)return;const old=state.turnTimings.get(timingKey(threadId,turnId))||{},startedAtMs=epochMs(turn.startedAt)||old.startedAtMs||null,completedAtMs=epochMs(turn.completedAt)||runtimeClock.now(),explicit=finiteMs(turn.durationMs),durationMs=explicit??finiteMs(old.durationMs)??(startedAtMs===null?null:Math.max(0,completedAtMs-startedAtMs));saveTurnTiming(threadId,turnId,{...old,startedAtMs,completedAtMs,durationMs});updateTurnHeaderDuration(turnId,durationMs)}
function mergeCompletedTurn(threadId,turn){if(!state.currentThread?.id||String(state.currentThread.id)!==String(threadId||'')||!turn?.id)return;const turns=Array.isArray(state.currentThread.turns)?state.currentThread.turns:[],index=turns.findIndex(item=>String(item?.id||'')===String(turn.id));if(index>=0)turns[index]=mergePreservedTurn(turns[index],turn);else turns.push(turn);state.currentThread.turns=turns}
function forgetOfficialPlan(turnId){const id=String(turnId||'');if(!id)return;state.officialPlans.delete(id);for(const [threadId,replayedTurnId] of state.officialPlanReplayByThread||[])if(String(replayedTurnId)===id)state.officialPlanReplayByThread.delete(threadId);try{const store=readOfficialPlanStore();for(const key of Object.keys(store))if(key.endsWith(`:${id}`))delete store[key];localStorage.setItem(scopedStorageKey(OFFICIAL_PLAN_STORAGE_KEY),JSON.stringify(store))}catch{/* storage is optional */}renderOfficialPlanDock()}
function observeOfficialTurnEvent(message){const method=String(message?.method||'');if(method!=='turn/started'&&method!=='turn/completed')return;const p=message?.params||{},detail=p.turn&&typeof p.turn==='object'?p.turn:p,threadId=p.threadId||p.thread?.id||detail.threadId||state.currentThread?.id,turnId=p.turnId||detail.id||state.activeTurnId;if(threadId&&state.currentThread?.id&&String(threadId)!==String(state.currentThread.id))return;if(method==='turn/started')observeTurnStarted(threadId,turnId,detail);else{observeTurnCompleted(threadId,turnId,detail);const livePlanSnapshot=state.officialPlans.get(String(turnId||''));const finalChecklist=Array.isArray(detail.planChecklist)&&detail.planChecklist.length?detail.planChecklist:(Array.isArray(livePlanSnapshot?.plan)&&livePlanSnapshot.plan.length?livePlanSnapshot.plan:null);forgetOfficialPlan(turnId);const nextStatus=detail.status||(detail.error?'failed':'completed');mergeCompletedTurn(threadId,{...detail,...(finalChecklist?{planChecklist:finalChecklist}:{}),id:turnId,status:nextStatus,error:detail.error??null});const block=$('timeline')?.querySelector('[data-turn-id="'+CSS.escape(String(turnId||''))+'"]');if(block&&finalChecklist)upsertTurnChecklistNode(block,finalChecklist);if(!detail.error&&String(nextStatus).toLowerCase()==='completed'){const badge=block?.querySelector(':scope > .turn-header .turn-header-state');if(badge&&(badge.classList.contains('failed')||badge.classList.contains('interrupted'))){badge.className='turn-header-state completed';badge.textContent=turnHeaderStatusLabel('completed')}}state.skipQuietThreadReload={threadId:String(threadId||''),at:Date.now()}}}

const cachedThreadResponseForHistoryMode=cachedThreadResponse;
cachedThreadResponse=id=>{const key=String(id||''),entry=state.threadCache.get(key);if(entry?.mode&&entry.mode!==historyViewKey()){state.threadCache.delete(key);return null}return cachedThreadResponseForHistoryMode(id)};
const rememberThreadResponseForHistoryMode=rememberThreadResponse;
rememberThreadResponse=(id,value)=>{rememberThreadResponseForHistoryMode(id,value);const entry=state.threadCache.get(String(id||''));if(entry)entry.mode=historyViewKey()};
function historyPageRows(page){const rows=page?.data||page?.turns||page?.items||[];return Array.isArray(rows)?rows:[]}
function historyNextCursor(page){return page?.nextCursor||page?.next_cursor||page?.cursor?.next||null}
function historyInsertPoint(timeline,olderControl=null){if(olderControl?.parentElement===timeline)return olderControl.nextSibling;return timeline?.querySelector(':scope > .turn-block')||null}
async function officialHistoryPage(method,params,{signal,timeoutMs,historyDetail}={}){const initial=Math.max(1,Number(params?.limit)||1),fallback=method==='thread/searchOccurrences'?25:1,limits=[initial,...(initial>fallback?[fallback]:[]),...(fallback>1&&initial>1?[1]:[])].filter((value,index,list)=>list.indexOf(value)===index);let lastError=null;for(const limit of limits){try{return await rpc(method,{...params,limit},{signal,...(historyDetail?{headers:{'X-Cweb-History-Assets':'1','X-Cweb-History-Detail':historyDetail}}:{}),...(timeoutMs===undefined?{}:{timeoutMs})})}catch(error){lastError=error;if(!historyFrameError(error)||limit===1)throw error}}throw lastError}
async function readOfficialPagedThread(id,{force=false,refresh=false,signal}={}){
  const key=String(id||''),mode=historyViewKey();
  if(!force&&!refresh){const cached=cachedThreadResponse(id);if(cached){state.historyPager=state.historyPagerByThread.get(historyPagerKey(key,mode))||null;return cached}}
  const inflightKey=`${mode}:${key}`;
  if(!force&&!refresh){const inflight=state.threadReadInFlight.get(inflightKey);if(inflight)return inflight}
  if(force||refresh)state.threadReadInFlight.delete(inflightKey);
  const requestToken=Symbol();state.historyReadGeneration.set(inflightKey,requestToken);const currentRead=()=>state.historyReadGeneration.get(inflightKey)===requestToken&&!signal?.aborted;
  const task=(async()=>{
    const siblingController=new AbortController(),relay=()=>siblingController.abort(signal?.reason),liveAtRead=captureLiveTurnSnapshot(id);
    if(signal){if(signal.aborted)relay();else signal.addEventListener('abort',relay,{once:true})}
    try{
      // Fetch independent native metadata and the first page concurrently. Legacy threads still use their native read fallback.
      const pagePending=officialHistoryPage('thread/turns/list',{threadId:id,limit:mode==='full'?FULL_HISTORY_PAGE_SIZE:QUICK_HISTORY_PAGE_SIZE,sortDirection:'desc',itemsView:'summary'},{signal:siblingController.signal}).then(value=>({value}),error=>({error}));
      const summary=await rpc('thread/read',{threadId:id,includeTurns:false},{signal:siblingController.signal});
      if(!currentRead()||siblingController.signal.aborted){const error=new Error('History read superseded');error.name='AbortError';throw error}
      const source=summary?.thread&&typeof summary.thread==='object'?summary.thread:summary;
      if(String(source?.historyMode||'').toLowerCase()==='legacy'&&source?.cwebHistoryPaging!==true){
        const value=await rpc('thread/read',{threadId:id,includeTurns:true},{signal:siblingController.signal});
        if(!currentRead()||siblingController.signal.aborted){const error=new Error('History read superseded');error.name='AbortError';throw error}
        reconcileLiveTurnSnapshot(id,value?.thread?.turns||value?.turns||[],liveAtRead);
        state.historyPagerByThread.delete(historyPagerKey(key,'recent'));state.historyPagerByThread.delete(historyPagerKey(key,'full'));state.historyPager=null;
        rememberThreadResponse(id,value);return value;
      }
      const settledPage=await pagePending;if(settledPage.error)throw settledPage.error;const page=settledPage.value;
      if(!currentRead()||siblingController.signal.aborted){const error=new Error('History read superseded');error.name='AbortError';throw error}
      const turns=historyPageRows(page).slice().reverse(),nextCursor=historyNextCursor(page);
      reconcileLiveTurnSnapshot(id,turns,liveAtRead);
      const thread={...source,turns,cwebHistoryPending:false},value={...summary,thread};
      const pager={threadId:key,cursor:nextCursor,hasMore:Boolean(nextCursor),loading:false,mode,page:1};
      state.historyPagerByThread.set(historyPagerKey(key,mode),pager);state.historyPager=pager;
      rememberThreadResponse(id,value);const entry=state.threadCache.get(key);if(entry)entry.mode=mode;if(force&&!(state.skipQuietThreadReload?.threadId===key&&Date.now()-state.skipQuietThreadReload.at<5000))state.historyBypassItemCacheThread=key;
      return value;
    }finally{ siblingController.abort();signal?.removeEventListener('abort',relay) }
  })();
  if(!force)state.threadReadInFlight.set(inflightKey,task);
  try{return await task}finally{if(state.threadReadInFlight.get(inflightKey)===task)state.threadReadInFlight.delete(inflightKey);if(state.historyReadGeneration.get(inflightKey)===requestToken)state.historyReadGeneration.delete(inflightKey)}
}
const readThreadForUiBeforeOfficialPaging=readThreadForUi;
readThreadForUi=async(id,options={})=>{if(!historyPagingAvailable())return readThreadForUiBeforeOfficialPaging(id,options);try{return await readOfficialPagedThread(id,options)}catch(error){if(!isUnsupportedOfficialMethodError(error,'thread/turns/list'))throw error;disableExperimentalHistory();return readThreadForUiBeforeOfficialPaging(id,{...options,force:true})}};

function renderHistoryModeButton(){const button=$('fullHistoryButton');if(!button)return;const available=historyThreadPagingAvailable();button.classList.toggle('hidden',!available);button.classList.toggle('active',available&&state.fullHistoryMode);button.setAttribute('aria-pressed',String(Boolean(state.fullHistoryMode)));const label=button.querySelector('#fullHistoryLabel');if(label)label.textContent=state.fullHistoryMode?tr('fullHistoryExit'):tr('fullHistory');button.title=state.fullHistoryMode?tr('fullHistoryExit'):tr('fullHistory');renderQuickHistoryMarker()}
Object.assign(T.zh,{historyQuickView:'快速会话',historyRecentTurns:'最近 10 条',historyRecentCompact:'10'});
Object.assign(T.en,{historyQuickView:'Quick view',historyRecentTurns:'Latest 10',historyRecentCompact:'10'});
function renderQuickHistoryMarker(){
  $('timeline')?.querySelector('.quick-history-marker')?.remove();
  const slot=$('quickHistoryStatus');if(!slot)return;
  const count=Array.isArray(state.currentThread?.turns)?state.currentThread.turns.length:0;
  const visible=Boolean(!state.homeView&&!state.fullHistoryMode&&historyThreadPagingAvailable()&&state.historyPager&&state.currentThread?.id&&count);
  slot.classList.toggle('hidden',!visible);
  if(!visible){slot.replaceChildren();return}
  const description=`${tr('historyPaged')} · ${tr('historyQuickBoundary')}`;
  if(slot.firstElementChild?.getAttribute('aria-label')===description)return;
  const marker=el('span','quick-history-marker');
  marker.setAttribute('role','note');marker.setAttribute('aria-label',description);marker.title=description;
  marker.append(el('span','quick-history-count',tr('historyRecentTurns')),el('span','quick-history-compact',tr('historyRecentCompact')));
  slot.replaceChildren(marker);
}
function renderHistoryPager(){renderQuickHistoryMarker();const timeline=$('timeline');if(!timeline)return;timeline.querySelector('.history-older-control')?.remove();const pager=state.historyPager;if(!historyThreadPagingAvailable()){return}if(!state.fullHistoryMode)return;if(!pager?.hasMore)return;const button=el('button','history-older-control',pager.loading?tr('historyLoadingOlder'):tr('historyLoadOlder'));button.type='button';button.disabled=Boolean(pager.loading);button.classList.toggle('with-search',Boolean(historyThreadPagingAvailable()));if(pager.loading)button.classList.add('loading');button.addEventListener('click',loadOlderHistoryPage);const searchBar=timeline.querySelector('#historySearchBar');if(searchBar)timeline.insertBefore(button,searchBar.nextSibling);else timeline.prepend(button)}
async function loadOlderHistoryPage({silent=false,signal=null}={}){const pager=state.historyPager;if(!historyThreadPagingAvailable()||!state.fullHistoryMode||!pager?.hasMore||pager.loading)return;const selectionSerial=state.threadSelectionSerial,threadId=String(pager.threadId||''),timeline=$('timeline'),button=timeline?.querySelector('.history-older-control');pager.loading=true;if(button){button.disabled=true;button.classList.add('loading');button.textContent=tr('historyLoadingOlder')}const beforeHeight=timeline?.scrollHeight||0,beforeTop=timeline?.scrollTop||0;try{const cursorBefore=pager.cursor,params={threadId,limit:FULL_HISTORY_PAGE_SIZE,sortDirection:'desc',itemsView:'summary',cursor:cursorBefore},page=await officialHistoryPage('thread/turns/list',params,{signal});if(String(state.currentThread?.id||'')!==threadId||state.historyPager!==pager||state.threadSelectionSerial!==selectionSerial||!state.fullHistoryMode)return;const ordered=historyPageRows(page).slice().reverse(),existing=new Set((state.currentThread.turns||[]).map(turn=>String(turn?.id||''))),fresh=ordered.filter(turn=>{if(!turn?.id||existing.has(String(turn.id)))return false;existing.add(String(turn.id));return true}).map(turn=>sealedRestoreCachedTurn(threadId,turn)),fragment=document.createDocumentFragment();for(const turn of fresh)fragment.append(renderTurnBlock(turn));const first=timeline.querySelector(':scope > .turn-block');timeline.insertBefore(fragment,first||null);state.currentThread.turns=[...fresh,...(state.currentThread.turns||[])];pager.cursor=historyNextCursor(page);pager.hasMore=Boolean(pager.cursor)&&String(pager.cursor)!==String(cursorBefore);pager.page=Number(pager.page||1)+1;rememberThreadResponse(threadId,{thread:state.currentThread});const delta=(timeline.scrollHeight||0)-beforeHeight;timeline.scrollTop=beforeTop+delta}catch(error){if(!silent&&!signal?.aborted&&state.historyPager===pager&&state.threadSelectionSerial===selectionSerial)toast(`${tr('sendFailed')}: ${error.message}`,'error')}finally{pager.loading=false;if(!silent&&state.historyPager===pager)renderHistoryPager()}}
const renderThreadBeforeHistoryPager=renderThread;
renderThread=thread=>{const key=String(thread?.id||'');state.historyPager=state.historyPagerByThread.get(historyPagerKey(key))||null;const result=renderThreadBeforeHistoryPager(thread);renderHistoryModeButton();renderHistoryPager();return result};
const selectThreadBeforeHistoryMode=selectThread;
selectThread=async(id,options={})=>{const key=String(id||''),current=String(state.currentThread?.id||'');if(current&&current!==key){state.historySearchQuery='';state.historySearchOccurrences=null;state.historySearchOccurrenceQuery='';state.historySearchOccurrenceThreadId='';state.historySearchUnavailable=false}if(options.fullHistoryMode!==undefined)state.fullHistoryMode=Boolean(options.fullHistoryMode);else if(current&&current!==key)state.fullHistoryMode=false;state.historyPager=state.historyPagerByThread.get(historyPagerKey(key))||null;renderHistoryModeButton();if(options.quiet&&!options.force&&current===key){if(state.activeTurnId)return state.currentThread;const skipped=state.skipQuietThreadReload;if(skipped&&skipped.threadId===key){if(Date.now()-skipped.at<2500)return state.currentThread;state.skipQuietThreadReload=null}}const pending=selectThreadBeforeHistoryMode(id,options),serial=state.threadSelectionSerial;const result=await pending;if(!selectionStillCurrent(id,serial))return result;renderHistoryModeButton();return result};
async function toggleFullHistory(){if(!state.currentThread?.id){toast(tr('historyNeedThread'),'warning');return}if(!historyThreadPagingAvailable())return;sealedResetHistoryHydration();state.fullHistoryMode=!state.fullHistoryMode;state.threadCache.clear();state.historyPager=null;renderHistoryModeButton();renderHistoryPager();await selectThread(state.currentThread.id,{force:true})}
const updateStatusBeforeHistoryMode=updateStatus;
updateStatus=()=>{const result=updateStatusBeforeHistoryMode();renderHistoryModeButton();return result};
const applyI18nBeforeHistoryMode=applyI18n;
applyI18n=()=>{const result=applyI18nBeforeHistoryMode();renderHistoryModeButton();renderHistoryPager();return result};
const fullHistoryButton=$('fullHistoryButton');if(fullHistoryButton)fullHistoryButton.addEventListener('click',toggleFullHistory);renderHistoryModeButton();

/* Store the official duration at completion so a later paged read can show
   the same value even when an older upstream response omits durationMs. */
const appendLiveForTurnTiming=appendLive;
appendLive=message=>{observeOfficialTurnEvent(message);return appendLiveForTurnTiming(message)};
const appendLiveLegacyForTurnTiming=appendLiveLegacy;
appendLiveLegacy=message=>{observeOfficialTurnEvent(message);return appendLiveLegacyForTurnTiming(message)};

/* Some pinned runtimes persist protocol notifications as nested system items.
   They are transport noise, not conversation content, so remove them at the
   same human-facing boundary as live notifications. */
const protocolNoisePredicate=isProtocolNoiseItem;
isProtocolNoiseItem=item=>protocolNoisePredicate(item);
const removeIgnoredProtocolEventsForHistory=removeIgnoredProtocolEvents;
removeIgnoredProtocolEvents=(root=$('timeline'))=>removeIgnoredProtocolEventsForHistory(root);

/* Full-history search uses the official occurrence index when the pinned
   App Server advertises it.  The local pass is retained as a supplement so
   tool/work-process text that is already rendered in full-history mode is
   searchable too; older official builds fall back to that local pass. */
Object.assign(T.zh,{contextUsageWaiting:'等待官方 token usage…',planCompletedCount:'已完成 {count} 步',historySearchPlaceholder:'搜索完整会话…',historySearchNote:'官方分页读取 · 官方全文检索',historySearchMatches:'官方检索到 {count} 个会话段',historySearchNoResults:'未找到匹配内容',historySearchFallback:'官方检索不可用 · 已加载内容本地筛选'});
Object.assign(T.en,{contextUsageWaiting:'Waiting for official token usage…',planCompletedCount:'{count} completed',historySearchPlaceholder:'Search full thread history…',historySearchNote:'Official paged history · official full-text index',historySearchMatches:'Official search found {count} thread sections',historySearchNoResults:'No matching content',historySearchFallback:'Official search unavailable · filtering loaded content locally'});

state.historySearchQuery=state.historySearchQuery||'';
state.historySearchOccurrences=state.historySearchOccurrences||null;
state.historySearchOccurrenceQuery=state.historySearchOccurrenceQuery||'';
state.historySearchOccurrenceThreadId=state.historySearchOccurrenceThreadId||'';
state.historySearchUnavailable=false;
state.historySearchTimer=null;
state.historySearchController=null;
Object.assign(T.zh,{autoScroll:'自动滚动',autoScrollOn:'开',autoScrollOff:'关',autoScrollOnHint:'自动滚动：开 · 新内容会跟随到底部',autoScrollOffHint:'自动滚动：关 · 保留当前阅读位置'});
Object.assign(T.en,{autoScroll:'Auto-scroll',autoScrollOn:'On',autoScrollOff:'Off',autoScrollOnHint:'Auto-scroll: on · new content follows the bottom',autoScrollOffHint:'Auto-scroll: off · keep the current reading position'});

const AUTO_SCROLL_STORAGE_KEY='cweb_auto_scroll_v1';
state.autoScrollEnabled=localStorage.getItem(AUTO_SCROLL_STORAGE_KEY)!=='0';
function renderAutoScrollToggle(){const button=$('autoScrollToggle');if(!button)return;const label=$('autoScrollLabel'),value=$('autoScrollState'),enabled=Boolean(state.autoScrollEnabled);button.classList.toggle('active',enabled);button.classList.toggle('inactive',!enabled);button.setAttribute('aria-pressed',String(enabled));button.title=enabled?tr('autoScrollOnHint'):tr('autoScrollOffHint');button.setAttribute('aria-label',button.title);if(label)label.textContent=tr('autoScroll');if(value)value.textContent=enabled?tr('autoScrollOn'):tr('autoScrollOff')}
function setAutoScrollEnabled(enabled){state.autoScrollEnabled=Boolean(enabled);localStorage.setItem(AUTO_SCROLL_STORAGE_KEY,state.autoScrollEnabled?'1':'0');renderAutoScrollToggle();window.dispatchEvent(new CustomEvent('cweb:auto-scroll-changed',{detail:{enabled:state.autoScrollEnabled}}));if(state.autoScrollEnabled)timelineScroll.scrollToBottom({force:true,immediate:true,respectTouch:false})}
const scrollBottomBeforeAutoScroll=scrollBottom;
scrollBottom=(force=false)=>{if(!force&&!state.autoScrollEnabled)return;return scrollBottomBeforeAutoScroll(Boolean(force))};
const autoScrollToggle=$('autoScrollToggle');if(autoScrollToggle)autoScrollToggle.addEventListener('click',()=>setAutoScrollEnabled(!state.autoScrollEnabled));
renderAutoScrollToggle();
applyI18n();

function planSummary(snapshot){
  const plan=Array.isArray(snapshot?.plan)?snapshot.plan:[],total=plan.length;
  const active=plan.findIndex(step=>planStatus(step)==='inProgress'),pending=plan.findIndex(step=>planStatus(step)==='pending');
  const current=active>=0?active+1:pending>=0?pending+1:total;
  const completed=plan.filter(step=>planStatus(step)==='completed').length;
  const skipped=plan.filter(step=>planStatus(step)==='skipped').length;
  const failed=plan.filter(step=>planStatus(step)==='failed').length;
  const finished=completed+skipped+failed;
  const activeStep=active>=0?String(plan[active]?.step||plan[active]?.title||plan[active]?.text||'').trim():'';
  return{total,current:Math.max(1,current),completed,skipped,failed,finished,complete:total>0&&finished===total&&failed===0,activeStep};
}
function planHeadline(snapshot){
  const info=planSummary(snapshot);
  if(info.activeStep)return info.activeStep;
  return info.complete?`${tr('planCompleted')} ${info.completed}/${info.total}`:`${planProgressText(info.current,info.total)} · ${tr('planInProgress')}`;
}
function renderOfficialPlanBottomCard(snapshot,expanded=false){
  const node=el('section','official-plan');node.dataset.turnId=String(snapshot.turnId||'');node.dataset.officialSource='turn/plan/updated';
  const info=planSummary(snapshot);
  const trigger=el('button','official-plan-trigger');trigger.type='button';trigger.setAttribute('aria-expanded',String(Boolean(expanded)));
  const head=el('div','official-plan-head'),copy=el('div','official-plan-copy');
  const statusDot=el('span',`official-plan-dot${info.failed?' is-failed':info.complete?' is-done':' is-running'}`);statusDot.setAttribute('aria-hidden','true');
  copy.append(statusDot,el('strong','official-plan-title',tr('officialPlan')),el('small','official-plan-progress',planHeadline(snapshot)));
  const badgeParts=[tr('planStepsCount').replace('{done}',String(info.completed)).replace('{total}',String(info.total))];
  if(info.skipped)badgeParts.push(`${info.skipped} ${tr('planSkipped')}`);
  if(info.failed)badgeParts.push(`${info.failed} ${tr('planFailed')}`);
  head.append(copy,el('span','official-plan-count',badgeParts.join(' · ')));trigger.append(head);
  const details=el('div','official-plan-details');details.setAttribute('aria-hidden',String(!expanded));
  details.append(el('small','official-plan-completed',tr('planCompletedCount').replace('{count}',String(info.completed)).replace('{total}',String(info.total))));
  if(snapshot.explanation)details.append(el('p','official-plan-explanation',snapshot.explanation));
  const list=el('ol','official-plan-steps');
  for(const [index,step] of (snapshot.plan||[]).entries()){
    const status=planStatus(step),label=String(step?.step||step?.title||step?.text||'').trim();if(!label)continue;
    const row=el('li',`official-plan-step ${status}`),icon=el('span','official-plan-step-icon',planStatusIcon(status));
    row.append(icon,el('span','official-plan-step-label',label));row.dataset.status=status;row.setAttribute('aria-label',`${index+1}. ${label} · ${planStatusLabel(status)}`);list.append(row);
  }
  details.append(list);node.append(trigger,details);
  const setExpanded=open=>{closeOpenOfficialPlans(open?node:null);node.classList.toggle('open',open);trigger.setAttribute('aria-expanded',String(open));details.setAttribute('aria-hidden',String(!open));state.officialPlanExpandedTurnId=open?String(snapshot.turnId||''):null};
  trigger.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();setExpanded(!node.classList.contains('open'))});
  if(expanded)setExpanded(true);return node;
}
renderOfficialPlanInteractive=renderOfficialPlanBottomCard;renderOfficialPlan=renderOfficialPlanBottomCard;
function latestOfficialPlan(threadId=state.currentThread?.id){
  const activeTurnId=state.activeTurnId||state.officialActiveTurnId;if(!activeTurnId)return null;
  const id=String(threadId||''),values=[...state.officialPlans.values()].filter(snapshot=>!snapshot?.threadId||String(snapshot.threadId)===id);
  return values.find(snapshot=>String(snapshot.turnId)===String(activeTurnId))||null;
}
function renderOfficialPlanDock(){
  const root=$('officialPlanDock');if(!root)return;const snapshot=latestOfficialPlan(),existingOpen=root.querySelector('.official-plan.open')?.dataset.turnId||'',expandedId=state.officialPlanExpandedTurnId||existingOpen||'';root.replaceChildren();root.classList.toggle('hidden',!snapshot);if(!snapshot){state.officialPlanExpandedTurnId=null;return}const expanded=String(snapshot.turnId||'')===String(expandedId);root.append(renderOfficialPlanBottomCard(snapshot,expanded));if(expanded)state.officialPlanExpandedTurnId=String(snapshot.turnId||'');
}
const loadOfficialPlansForDock=loadOfficialPlansForThread;
function officialPlanTurnKnownTerminal(thread,turnId){
  if(!thread||thread.cwebHistoryPending===true)return false;
  const id=String(turnId||'');if(!id)return false;
  const turns=Array.isArray(thread.turns)?thread.turns:[];
  const matched=turns.find(turn=>String(turn?.id||'')===id);
  if(matched)return isTerminalOfficialStatus(matched?.status)||Boolean(matched?.completedAt||matched?.error);
  return isTerminalOfficialStatus(thread?.status)&&!inferActiveTurnId(thread);
}
loadOfficialPlansForThread=(threadId,thread=null)=>{
  const id=String(threadId||'');
  state.officialPlans.clear();
  loadOfficialPlansForDock(id);
  const authoritativeThread=thread&&sameThread(thread.id,id)?thread:(sameThread(state.currentThread?.id,id)?state.currentThread:null);
  if(authoritativeThread&&authoritativeThread.cwebHistoryPending!==true){
    for(const [planTurnId] of [...state.officialPlans.entries()]){
      if(officialPlanTurnKnownTerminal(authoritativeThread,planTurnId))forgetOfficialPlan(planTurnId);
    }
  }
  const replayedTurnId=state.officialPlanReplayByThread.get(id);
  if(replayedTurnId&&officialPlanTurnKnownTerminal(authoritativeThread,replayedTurnId)){
    forgetOfficialPlan(replayedTurnId);
  }else if(replayedTurnId&&state.officialPlans.has(String(replayedTurnId))){
    state.officialActiveTurnId=String(replayedTurnId);
    state.officialThreadActive=true;
  }
  renderOfficialPlanDock();
};
restoreOfficialPlan=(turnId,block)=>{block?.querySelector('.official-plan')?.remove()};
upsertOfficialPlan=(turnId,payload)=>{const id=String(turnId||payload?.turnId||payload?.turn?.id||'');if(Array.isArray(payload?.plan)&&payload.plan.length===0){forgetOfficialPlan(id);return}const base=officialPlanSnapshot(id,payload);if(!base)return;const snapshot={...base,threadId:String(payload?.threadId||state.currentThread?.id||'')};state.officialPlans.set(snapshot.turnId,snapshot);persistOfficialPlanSnapshot(snapshot);renderOfficialPlanDock()};

function forgetOfficialPlansForThread(threadId){const id=String(threadId||'');if(!id)return;for(const [turnId,snapshot] of state.officialPlans)if(String(snapshot?.threadId||'')===id)state.officialPlans.delete(turnId);state.officialPlanReplayByThread.delete(id);try{const store=readOfficialPlanStore();for(const key of Object.keys(store))if(key.startsWith(`${id}:`))delete store[key];localStorage.setItem(scopedStorageKey(OFFICIAL_PLAN_STORAGE_KEY),JSON.stringify(store))}catch{/* storage is optional */}renderOfficialPlanDock()}
function replayOfficialPlanNotifications(messages){
  if(!Array.isArray(messages))return;
  const currentId=String(state.currentThread?.id||'');
  let currentChanged=false;
  const activeKeys=new Set();
  for(const message of messages){
    if(message?.method!=='turn/plan/updated')continue;
    const payload=message.params||{},threadId=String(payload.threadId||payload.thread?.id||payload.turn?.threadId||''),turnId=String(payload.turnId||payload.turn?.id||'');
    if(!threadId||!turnId)continue;
    if(Array.isArray(payload.plan)&&payload.plan.length>0)activeKeys.add(`${threadId}:${turnId}`);
  }
  const keepLiveInCurrent=(threadId,turnId)=>{
    if(!currentId||threadId!==currentId)return false;
    const tid=String(turnId||'');if(!tid)return false;
    if(localWebTurnActive()&&String(state.activeTurnId||'')===tid)return true;
    return String(inferActiveTurnId(state.currentThread)||'')===tid;
  };
  for(const [threadId,turnId] of [...(state.officialPlanReplayByThread||[])]){
    if(activeKeys.has(`${threadId}:${turnId}`))continue;
    state.officialPlanReplayByThread.delete(threadId);
    if(!keepLiveInCurrent(threadId,turnId)){
      forgetOfficialPlan(turnId);
      if(threadId===currentId&&(String(state.officialActiveTurnId||'')===String(turnId)||(!localWebTurnActive()&&!inferActiveTurnId(state.currentThread)))){
        state.officialActiveTurnId=null;
        state.officialThreadActive=Boolean(localWebTurnActive()||inferActiveTurnId(state.currentThread));
        if(!state.officialThreadActive&&state.currentThread){
          state.currentThread.status={type:'idle'};
          const sidebar=state.threads.find(item=>sameThread(item?.id,currentId));
          if(sidebar&&isOfficialActiveStatus(sidebar.status))sidebar.status=state.currentThread.status;
        }
        currentChanged=true;
      }
    }
  }
  const store=readOfficialPlanStore();
  let storeChanged=false;
  for(const [key,snapshot] of Object.entries(store)){
    const threadId=String(snapshot?.threadId||key.split(':')[0]||''),turnId=String(snapshot?.turnId||key.split(':').slice(1).join(':')||'');
    if(!threadId||!turnId||activeKeys.has(`${threadId}:${turnId}`)||keepLiveInCurrent(threadId,turnId))continue;
    delete store[key];
    storeChanged=true;
    if(state.officialPlans.delete(turnId)&&threadId===currentId)currentChanged=true;
    if(threadId===currentId&&String(state.officialActiveTurnId||'')===turnId){
      state.officialActiveTurnId=null;
      state.officialThreadActive=Boolean(localWebTurnActive()||inferActiveTurnId(state.currentThread));
      if(!state.officialThreadActive&&state.currentThread){
        state.currentThread.status={type:'idle'};
        const sidebar=state.threads.find(item=>sameThread(item?.id,currentId));
        if(sidebar&&isOfficialActiveStatus(sidebar.status))sidebar.status=state.currentThread.status;
      }
      currentChanged=true;
    }
  }
  if(storeChanged){try{localStorage.setItem(scopedStorageKey(OFFICIAL_PLAN_STORAGE_KEY),JSON.stringify(store))}catch{/* storage is optional */}}
  for(const message of messages){
    if(message?.method!=='turn/plan/updated')continue;
    const payload=message.params||{},threadId=String(payload.threadId||payload.thread?.id||payload.turn?.threadId||''),turnId=String(payload.turnId||payload.turn?.id||'');
    if(!threadId||!turnId)continue;
    if(Array.isArray(payload.plan)&&payload.plan.length===0){state.officialPlanReplayByThread.delete(threadId);forgetOfficialPlan(turnId);currentChanged=true;continue}
    if(!Array.isArray(payload.plan))continue;
    if(threadId===currentId&&officialPlanTurnKnownTerminal(state.currentThread,turnId)){forgetOfficialPlan(turnId);currentChanged=true;continue}
    invalidateThreadCache(threadId);
    state.officialPlanReplayByThread.set(threadId,turnId);
    upsertOfficialPlan(turnId,{...payload,threadId});
    if(threadId===currentId){
      state.officialActiveTurnId=turnId;
      state.officialThreadActive=true;
      if(state.currentThread){
        state.currentThread.status={type:'active',activeFlags:[]};
        const sidebar=state.threads.find(item=>sameThread(item?.id,currentId));
        if(sidebar)sidebar.status=state.currentThread.status;
      }
      currentChanged=true;
    }
  }
  if(currentChanged){renderThreads();updateStatus()}
}

function ensureHistorySearchBar(){
  const timeline=$('timeline');if(!timeline)return null;let bar=$('historySearchBar');
  if(!bar||bar.parentElement!==timeline){
    bar=el('div','history-search');bar.id='historySearchBar';bar.setAttribute('role','search');
    const label=el('label','search-box'),icon=el('span','', '⌕'),input=document.createElement('input'),meta=el('span','history-search-meta');input.id='historySearchInput';input.type='search';input.autocomplete='off';meta.id='historySearchMeta';label.append(icon,input);bar.append(label,meta);
    timeline.prepend(bar);
  }
  const input=bar.querySelector('#historySearchInput'),meta=bar.querySelector('.history-search-meta');
  if(input&&!bar.dataset.bound){bar.dataset.bound='1';input.addEventListener('input',()=>{state.historySearchQuery=input.value;window.clearTimeout(state.historySearchTimer);state.historySearchTimer=window.setTimeout(()=>void applyHistorySearch(),180)})}
  if(input){input.placeholder=tr('historySearchPlaceholder');input.value=state.historySearchQuery}
  return bar;
}
let historySearchSerial=0;
function searchPageRows(page){const rows=page?.data||page?.occurrences||page?.results||[];return Array.isArray(rows)?rows:[]}
function historyOccurrenceTurnId(item){return item?.turnId||item?.turn_id||item?.threadTurnId||item?.thread_turn_id||item?.turn?.id||item?.item?.turnId||item?.item?.turn?.id||item?.context?.turnId||null}
function historyOccurrenceSnippet(item){return String(item?.snippet||item?.text||item?.excerpt||item?.match||'').replace(/\s+/g,' ').trim()}
function historyOccurrenceSnippets(occurrences,turnId){const seen=new Set(),result=[];for(const item of occurrences||[]){if(String(historyOccurrenceTurnId(item)||'')!==String(turnId||''))continue;const snippet=historyOccurrenceSnippet(item);if(snippet&&!seen.has(snippet)){seen.add(snippet);result.push(snippet)}}return result.slice(0,3)}
function renderHistorySearchSnippet(block,snippets=[]){
  if(!block)return;
  block.querySelector('.history-search-snippet')?.remove();
  if(!snippets.length)return;
  const node=el('div','history-search-snippet',`${tr('historySearchSnippet')}: ${shortText(snippets.join(' … '),1600)}`);
  // The disclosure can now live inside the last message's action row.
  // A direct child remains a valid insertion point in both layouts.
  const header=block.querySelector(':scope > .turn-header');
  if(header)header.after(node);else block.prepend(node);
}
async function officialHistoryOccurrences(threadId,query,serial,signal=null){
  const occurrences=[],seenCursors=new Set();let cursor=null;
  for(;;){
    if(serial!==historySearchSerial||signal?.aborted)return null;
    const params={threadId,searchTerm:query,limit:OFFICIAL_SEARCH_PAGE_SIZE};if(cursor)params.cursor=cursor;
    const page=await officialHistoryPage('thread/searchOccurrences',params,{signal});occurrences.push(...searchPageRows(page));
    const next=historyNextCursor(page);if(!next)break;const key=String(next);
    if(key===String(cursor||'')||seenCursors.has(key))break;seenCursors.add(key);cursor=next;
  }
  return occurrences;
}
async function applyHistorySearch({refreshOfficial=true}={}){
  const bar=ensureHistorySearchBar();if(!bar)return;state.historySearchController?.abort();const controller=new AbortController();state.historySearchController=controller;const serial=++historySearchSerial,input=bar.querySelector('#historySearchInput'),meta=bar.querySelector('.history-search-meta'),query=String(state.historySearchQuery||'').trim().toLocaleLowerCase();if(input&&input.value!==state.historySearchQuery)input.value=state.historySearchQuery;
  if(!query){state.historySearchOccurrences=null;state.historySearchOccurrenceQuery='';state.historySearchOccurrenceThreadId='';state.historySearchUnavailable=false;for(const block of $('timeline').querySelectorAll(':scope > .turn-block')){block.classList.remove('history-search-hidden');block.querySelector('.history-search-snippet')?.remove()}if(meta)meta.textContent=tr('historySearchNote');if(state.historySearchController===controller)state.historySearchController=null;return}
  const threadId=String(state.currentThread?.id||'');let occurrences=state.historySearchOccurrences,officialUnavailable=state.historySearchUnavailable;
  if(refreshOfficial||state.historySearchOccurrenceQuery!==query||state.historySearchOccurrenceThreadId!==threadId){occurrences=null;officialUnavailable=false;if(threadId&&hasRequest('thread/searchOccurrences')){if(meta)meta.textContent=tr('historySearchLoading');try{occurrences=await officialHistoryOccurrences(threadId,query,serial,controller.signal)}catch(error){if(error?.name!=='AbortError'&&serial===historySearchSerial)officialUnavailable=true}}state.historySearchOccurrences=occurrences||[];state.historySearchOccurrenceQuery=query;state.historySearchOccurrenceThreadId=threadId;state.historySearchUnavailable=officialUnavailable}
  if(serial!==historySearchSerial||String(state.currentThread?.id||'')!==threadId)return;
  const officialTurnIds=new Set((occurrences||[]).map(historyOccurrenceTurnId).filter(Boolean).map(String));
  const loadedMatchIds=()=>new Set((state.currentThread?.turns||[]).map(turn=>String(turn?.id||'')));
  while(state.fullHistoryMode&&officialTurnIds.size&&state.historyPager?.hasMore&&serial===historySearchSerial&&String(state.currentThread?.id||'')===threadId){const loaded=loadedMatchIds();if([...officialTurnIds].every(id=>loaded.has(id)))break;const before=String(state.historyPager.cursor||'');await loadOlderHistoryPage({silent:true,signal:controller.signal});if(serial!==historySearchSerial||controller.signal.aborted||String(state.currentThread?.id||'')!==threadId)return;if(!state.historyPager?.hasMore||String(state.historyPager.cursor||'')===before)break}
  if(serial!==historySearchSerial||String(state.currentThread?.id||'')!==threadId)return;
  if(state.fullHistoryMode)renderHistoryPagerWithSearch();
  const blocks=[...$('timeline').querySelectorAll(':scope > .turn-block')];let matches=0;
  for(const block of blocks){const turnId=String(block.dataset.turnId||'');block.querySelector('.history-search-snippet')?.remove();const localHit=block.textContent.toLocaleLowerCase().includes(query),hit=localHit||officialTurnIds.has(turnId);block.classList.toggle('history-search-hidden',!hit);if(hit){renderHistorySearchSnippet(block,historyOccurrenceSnippets(occurrences,turnId));matches++}}
  if(meta)meta.textContent=officialUnavailable?tr('historySearchFallback'):(matches?tr('historySearchMatches').replace('{count}',String(matches)):tr('historySearchNoResults'));
  if(state.historySearchController===controller)state.historySearchController=null;
}
function renderHistorySearch(){
  const bar=ensureHistorySearchBar();if(!bar)return;const visible=Boolean(state.fullHistoryMode&&historyThreadPagingAvailable());bar.classList.toggle('hidden',!visible);
  if(!visible){historySearchSerial+=1;state.historySearchController?.abort();state.historySearchController=null;window.clearTimeout(state.historySearchTimer);for(const block of $('timeline').querySelectorAll(':scope > .turn-block')){block.classList.remove('history-search-hidden');block.querySelector('.history-search-snippet')?.remove()}return}
  const query=String(state.historySearchQuery||'').trim().toLocaleLowerCase(),threadId=String(state.currentThread?.id||''),reuse=Boolean(query&&state.historySearchOccurrences&&state.historySearchOccurrenceQuery===query&&state.historySearchOccurrenceThreadId===threadId);void applyHistorySearch({refreshOfficial:!reuse});
}
const renderHistoryPagerWithSearch=renderHistoryPager;
renderHistoryPager=()=>{const result=renderHistoryPagerWithSearch();const timeline=$('timeline'),bar=timeline?.querySelector('#historySearchBar');if(timeline&&bar)timeline.prepend(bar);renderHistorySearch();return result};
const renderThreadWithPlanDock=renderThread;
renderThread=thread=>{const result=renderThreadWithPlanDock(thread);renderOfficialPlanDock();renderHistorySearch();return result};
const toggleFullHistoryWithSearch=toggleFullHistory;
toggleFullHistory=async()=>{state.historySearchQuery='';state.historySearchOccurrences=null;state.historySearchOccurrenceQuery='';state.historySearchOccurrenceThreadId='';await toggleFullHistoryWithSearch();renderHistorySearch()};

/* During a real turn the UI must never look idle. Numeric usage remains
   official-only; until the first official usage notification arrives, the
   context pill stays visible with an explicit waiting state. */
renderContextUsage=()=>{
  const root=$('contextUsage');if(!root)return;const snapshot=contextUsageSnapshot(state.tokenUsage),visible=Boolean(snapshot||state.activeTurnId);root.classList.toggle('hidden',!visible);if(!visible){root.open=false;return}
  const summary=$('contextUsageSummary'),percentNode=$('contextUsagePercent'),usedNode=$('contextUsageUsed'),remainingNode=$('contextUsageRemainingValue'),limitNode=$('contextUsageLimitValue'),note=$('contextUsageNote'),bar=$('contextUsageFill'),totalNode=$('contextUsageTotal');
  if(!snapshot){if(summary)summary.textContent=tr('contextUsageWaiting');if(percentNode)percentNode.textContent='—';if(usedNode)usedNode.textContent='—';if(remainingNode)remainingNode.textContent='—';if(limitNode)limitNode.textContent='—';if(note)note.textContent=tr('contextUsageUnknown');if(bar)bar.style.width='0%';if(totalNode)totalNode.textContent='';root.classList.add('unknown');root.classList.remove('warning','danger');root.setAttribute('aria-label',`${tr('contextUsageLabel')} · ${summary?.textContent||tr('contextUsageWaiting')}`);return}
  const percent=snapshot.percent===null?null:Math.round(snapshot.percent),used=formatTokenCount(snapshot.used),remaining=formatTokenCount(snapshot.remaining),limit=formatTokenCount(snapshot.contextWindow);if(summary)summary.textContent=percent===null?`${tr('contextUsageUsed')} ${used} · ${tr('contextUsageWindow')} ${tr('contextUsageUnknown')}`:`${tr('contextUsageUsed')} ${used} · ${tr('contextUsageRemaining')} ${remaining}`;if(percentNode)percentNode.textContent=percent===null?'—':`${percent}%`;if(usedNode)usedNode.textContent=used;if(remainingNode)remainingNode.textContent=remaining;if(limitNode)limitNode.textContent=limit;if(note)note.textContent=state.tokenUsage?.estimated?(percent===null?(state.lang==='zh'?'本地文本粗估，不代表官方用量或额度；上下文上限未知。':'Local text estimate, not official usage or quota; context limit unknown.'):(state.lang==='zh'?'本地文本粗估 · 当前模型窗口':'Local text estimate · current model window')):(percent===null?tr('contextUsageUnknown'):(state.tokenUsage?.source==='agy-acp-usage'?(state.lang==='zh'?'Antigravity 会话用量 · 当前模型窗口':'Antigravity session usage · model window'):tr('contextUsageSource')));if(bar)bar.style.width=percent===null?'0%':`${percent}%`;root.classList.toggle('unknown',percent===null);root.classList.toggle('warning',percent!==null&&percent>=70&&percent<90);root.classList.toggle('danger',percent!==null&&percent>=90);root.setAttribute('aria-label',summary?.textContent||tr('contextUsageLabel'));if(totalNode)totalNode.textContent=snapshot.total===null?'':`${tr('contextUsageCumulative')}: ${formatTokenCount(snapshot.total)}`;
};
const updateStatusWithLiveInvariant=updateStatus;
updateStatus=()=>{const result=updateStatusWithLiveInvariant();if(!state.meta)return result;const ready=state.meta.status==='ready',running=Boolean(state.activeTurnId),status=[running?tr('workInProgress'):ready?tr('ready'):tr('degraded')];if(state.compacting)status.push(tr('contextCompacting'));else if(state.queuedDirections)status.push(`${state.queuedDirections} ${tr('workQueued')}`);setHeaderStatus(status.filter(Boolean).join(' · '));$('workingDot').classList.toggle('hidden',!running);$('interrupt').classList.toggle('hidden',!running);renderContextUsage();renderOfficialPlanDock();return result};

/* Processing time is taken from the official Turn fields only. */
observeTurnStarted=(threadId,turnId,turn={})=>{if(!threadId||!turnId)return;const old=state.turnTimings.get(timingKey(threadId,turnId))||{},startedAtMs=epochMs(turn.startedAt)||old.startedAtMs||null;saveTurnTiming(threadId,turnId,{...old,startedAtMs,durationMs:finiteMs(turn.durationMs)??old.durationMs??null})};
observeTurnCompleted=(threadId,turnId,turn={})=>{if(!threadId||!turnId)return;const old=state.turnTimings.get(timingKey(threadId,turnId))||{},startedAtMs=epochMs(turn.startedAt)||old.startedAtMs||null,completedAtMs=epochMs(turn.completedAt)||old.completedAtMs||null,explicit=finiteMs(turn.durationMs),previous=finiteMs(old.durationMs),derived=startedAtMs!==null&&completedAtMs!==null?Math.max(0,completedAtMs-startedAtMs):null,durationMs=explicit??previous??derived;saveTurnTiming(threadId,turnId,{...old,startedAtMs,completedAtMs,durationMs});updateTurnHeaderDuration(turnId,durationMs)};

/*
 * Runtime recovery is deliberately driven by the official App Server identity.
 * An EventSource reconnect is not enough: a service restart can happen between
 * two SSE frames, so the browser also probes /api/meta and compares bootId.
 * This restores the selected thread and official state without inventing a
 * running turn. A generation killed with its stdio child cannot be recreated.
 */
Object.assign(state,{runtimeBootId:null,runtimeStartedAt:null,eventStreamOnline:false,recoveryBusy:false,recoveryTimer:null,recoveryLastFocusAt:0,runtimeRestartedAt:0});
state.eventLastMessageAt=Number(state.eventLastMessageAt||0);
function clearLiveRuntimeState(){
  resetContextCompaction();
  state.activeTurnId=null;state.officialActiveTurnId=null;state.officialThreadActive=false;state.tokenUsage=null;state.tokenUsageThreadId=null;state.compacting=false;state.compactionItemId=null;state.queuedDirections=0;
  for(const attempt of state.webTurnStartAttempts?.values()||[])if(attempt.timer)window.clearTimeout(attempt.timer);
  state.webTurnStartAttempts?.clear();
  state.officialPlans.clear();state.officialPlanReplayByThread?.clear();try{localStorage.removeItem(scopedStorageKey(OFFICIAL_PLAN_STORAGE_KEY))}catch{/* storage is optional */}state.pendingRequests.clear();state.liveItems.clear();state.pendingDeltas.clear();state.streamText.clear();
  updateStatus();
}
function observeRuntimeIdentity(bootId,{restart=false}={}){
  const next=String(bootId||'');if(!next)return false;
  const changed=Boolean(state.runtimeBootId&&state.runtimeBootId!==next);
  if(changed||restart){state.runtimeRestartedAt=Date.now();clearLiveRuntimeState();showBanner(tr('reconnect'))}
  state.runtimeBootId=next;return changed;
}
const refreshMetaBeforeRuntimeRecovery=refreshMeta;
refreshMeta=async()=>{const result=await refreshMetaBeforeRuntimeRecovery();const runtime=state.meta?.runtime;if(runtime?.bootId)observeRuntimeIdentity(runtime.bootId);if(runtime?.startedAt)state.runtimeStartedAt=runtime.startedAt;return result};
const connectEventsBeforeRuntimeRecovery=connectEvents;
connectEvents=()=>{
  const result=connectEventsBeforeRuntimeRecovery(),es=state.eventSource;if(!es)return result;
  const generation=state.eventSourceGeneration=(state.eventSourceGeneration||0)+1;
  state.eventStreamOnline=false;
  const officialMessageHandler=es.onmessage,officialErrorHandler=es.onerror,officialOpenHandler=es.onopen;
  es.onmessage=async event=>{
    if(state.eventSource!==es||state.eventSourceGeneration!==generation)return;
    state.eventLastMessageAt=Date.now();
    let message=null;try{message=JSON.parse(event.data)}catch{}
    if(message?.type==='connected'||message?.type==='heartbeat')runtimeClock.observe(message.at);
    if(message?.type==='collectionStopped'){
      state.collectionStopped=true;state.eventStreamOnline=false;state.activeTurnId=null;state.officialActiveTurnId=null;state.officialThreadActive=false;state.meta={...(state.meta||{}),status:'collection_stopped'};state.control={...(state.control||{}),webWriteEnabled:false,effectiveWebWriteEnabled:false};
      es.close();if(state.eventReconnectWatchdog)window.clearInterval(state.eventReconnectWatchdog);state.eventReconnectWatchdog=null;showBanner(state.lang==='zh'?'当前项目集合已停止，已切换为只读。':'This project collection has stopped; the workspace is now read-only.');renderWriteControls();updateStatus();window.dispatchEvent(new CustomEvent('cweb:collection-stopped',{detail:message.payload||{}}));return;
    }else if(message?.type==='connected'){
      const recovering=state.eventErrorAt||state.codexReconnecting;
      state.eventErrorAt=0;
      if(message.payload?.codexReady||message.payload?.codexAvailable===false)state.codexReconnecting=false;
      if(recovering)updateStatus();
      const changed=observeRuntimeIdentity(message.payload?.runtimeBootId);state.eventStreamOnline=true;
      if(changed)void resyncAuthoritativeState();
    }else if(message?.type==='webRestarting'){
      state.eventStreamOnline=false;observeRuntimeIdentity(message.payload?.runtimeBootId,{restart:true});
    }
    return officialMessageHandler?.call(es,event);
  };
  es.onerror=event=>{if(state.eventSource!==es||state.eventSourceGeneration!==generation)return;state.eventStreamOnline=false;state.eventErrorAt=state.eventErrorAt||Date.now();return officialErrorHandler?.call(es,event)};
  es.onopen=event=>{if(state.eventSource!==es||state.eventSourceGeneration!==generation)return;state.eventStreamOnline=true;state.eventErrorAt=0;state.eventLastMessageAt=Date.now();return officialOpenHandler?.call(es,event)};
  if(state.eventReconnectWatchdog)window.clearInterval(state.eventReconnectWatchdog);
  const watchdog=window.setInterval(()=>{if(state.eventSource!==es||state.eventSourceGeneration!==generation){window.clearInterval(watchdog);return}const now=Date.now(),stuck=state.eventErrorAt&&now-state.eventErrorAt>20_000,halfOpen=state.eventStreamOnline&&state.eventLastMessageAt>0&&now-state.eventLastMessageAt>35_000;if(es.readyState===EventSource.CLOSED||stuck||halfOpen){es.close();connectEvents()}},5_000);state.eventReconnectWatchdog=watchdog;
  return result;
};
async function probeRuntimeRecovery(){
  if(state.recoveryBusy)return;
  if(state.homeView||!state.currentThread?.id)return;
  state.recoveryBusy=true;
  try{
    const meta=await api('/api/meta'),runtime=meta?.runtime;state.meta=meta;
    const changed=observeRuntimeIdentity(runtime?.bootId);if(runtime?.startedAt)state.runtimeStartedAt=runtime.startedAt;
    updateStatus();
    if(changed||!state.currentThread?.id||(state.currentThread?.cwebHistoryPending&&!state.threadSelectionController))await resyncAuthoritativeState();
  }catch(error){if(error?.status!==401)console.warn('Runtime recovery probe failed',error)}
  finally{state.recoveryBusy=false}
}
function scheduleRuntimeRecovery(){void probeRuntimeRecovery()}
function startRuntimeRecoveryMonitor(){
  if(state.recoveryTimer)return;
  state.recoveryTimer=window.setInterval(scheduleRuntimeRecovery,8000);
  window.addEventListener('focus',()=>{const now=Date.now();if(now-state.recoveryLastFocusAt<1500)return;state.recoveryLastFocusAt=now;scheduleRuntimeRecovery()});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)scheduleRuntimeRecovery()});
}
const afterLoginBeforeRuntimeRecovery=afterLogin;
afterLogin=async()=>{const result=await afterLoginBeforeRuntimeRecovery();if(state.meta?.runtime?.bootId)observeRuntimeIdentity(state.meta.runtime.bootId);state.runtimeStartedAt=state.meta?.runtime?.startedAt||state.runtimeStartedAt;startRuntimeRecoveryMonitor();return result};

/* Final human-facing boundary: protocol bookkeeping never becomes a
 * conversation item, a status banner, or a context/plan affordance. */
Object.assign(T.zh,{threadReadOnly:'仅查看 · 官方写入冲突',threadBusyReadOnly:'官方当前拒绝网页写入，网页暂时只读；任务结束后即可继续发送'});
Object.assign(T.en,{threadReadOnly:'Read-only · official write conflict',threadBusyReadOnly:'The official runtime currently rejects this Web write. The view is read-only until the task finishes.'});
Object.assign(state,{threadReadOnly:Boolean(state.threadReadOnly),threadReadOnlyThreadId:String(state.threadReadOnlyThreadId||''),localTurnThreadId:state.localTurnThreadId||null,localTurnId:state.localTurnId||null});
const LOCAL_TURN_STORAGE_KEY='cweb_local_turn_v1';
function protocolThreadId(params){return params?.threadId||params?.thread?.id||params?.turn?.threadId||state.currentThread?.id||''}
function protocolTurnId(params){return params?.turnId||params?.turn?.id||state.activeTurnId||''}
function activeTurnRecord(turn){return isActiveOfficialStatus(turn?.status)}
function readLocalTurnMarker(){try{const value=JSON.parse(localStorage.getItem(scopedStorageKey(LOCAL_TURN_STORAGE_KEY))||'null');return value&&value.threadId&&value.turnId?{threadId:String(value.threadId),turnId:String(value.turnId)}:null}catch{return null}}
function rememberLocalTurn(threadId,turnId){if(!threadId||!turnId)return;const marker={threadId:String(threadId),turnId:String(turnId)};state.localTurnThreadId=marker.threadId;state.localTurnId=marker.turnId;try{localStorage.setItem(scopedStorageKey(LOCAL_TURN_STORAGE_KEY),JSON.stringify(marker))}catch{/* persistence is optional */}}
function forgetLocalTurn(threadId='',turnId=''){const marker=readLocalTurnMarker();if(marker&&threadId&&String(marker.threadId)!==String(threadId))return;if(marker&&turnId&&String(marker.turnId)!==String(turnId))return;state.localTurnThreadId=null;state.localTurnId=null;try{localStorage.removeItem(scopedStorageKey(LOCAL_TURN_STORAGE_KEY))}catch{/* persistence is optional */}}
function localTurnForThread(thread){const threadId=String(thread?.id||'');if(!threadId)return null;const marker=readLocalTurnMarker();if(!marker||marker.threadId!==threadId)return null;if(thread.cwebHistoryPending)return null;const turn=(Array.isArray(thread?.turns)?thread.turns:[]).find(item=>String(item?.id||'')===marker.turnId);if(!turn||!activeTurnRecord(turn)){forgetLocalTurn(marker.threadId,marker.turnId);return null}state.localTurnThreadId=marker.threadId;state.localTurnId=marker.turnId;return marker.turnId}
function localWebTurnActive(){return Boolean(state.activeTurnId&&state.currentThread?.id&&String(state.localTurnThreadId||'')===String(state.currentThread.id)&&String(state.localTurnId||'')===String(state.activeTurnId))}
function beginWebTurnStart(threadId){const key=String(threadId||'');if(!key)return null;const previous=state.webTurnStartAttempts.get(key);if(previous?.timer)window.clearTimeout(previous.timer);const attempt={threadId:key,turnId:'',responseReceived:false,startedIds:new Set(),timer:null};attempt.timer=window.setTimeout(()=>{if(state.webTurnStartAttempts.get(key)===attempt)state.webTurnStartAttempts.delete(key)},45_000);state.webTurnStartAttempts.set(key,attempt);return attempt}
function clearWebTurnStartAttempt(threadId,turnId=''){const key=String(threadId||''),attempt=state.webTurnStartAttempts.get(key);if(!attempt)return;if(turnId&&attempt.turnId&&String(attempt.turnId)!==String(turnId))return;if(attempt.timer)window.clearTimeout(attempt.timer);state.webTurnStartAttempts.delete(key)}
function promoteWebTurn(attempt,turnId){const id=String(turnId||'');if(!attempt||!id)return false;if(attempt.timer)window.clearTimeout(attempt.timer);state.webTurnStartAttempts.delete(attempt.threadId);rememberLocalTurn(attempt.threadId,id);state.threadReadOnly=false;state.threadReadOnlyThreadId='';state.activeTurnId=id;updateStatus();return true}
function maybePromoteWebTurn(attempt){if(!attempt?.responseReceived)return false;const id=attempt.turnId||([...attempt.startedIds].length===1?[...attempt.startedIds][0]:'');if(!id)return false;if(attempt.turnId&&!attempt.startedIds.has(String(id)))return false;return promoteWebTurn(attempt,id)}
function noteWebTurnStartResult(threadId,turnId){const attempt=state.webTurnStartAttempts.get(String(threadId||''));if(!attempt)return;attempt.responseReceived=true;attempt.turnId=String(turnId||'');maybePromoteWebTurn(attempt)}
function trackLocalTurnLifecycle(message){const method=String(message?.method||''),params=message?.params||{};if(method!=='turn/started'&&method!=='turn/completed')return;const threadId=protocolThreadId(params),turnId=protocolTurnId(params);if(!threadId||!turnId||!state.currentThread?.id||String(threadId)!==String(state.currentThread.id))return;const id=String(turnId),marker=readLocalTurnMarker(),attempt=state.webTurnStartAttempts.get(String(threadId));if(method==='turn/started'){if(marker?.threadId===String(threadId)&&marker.turnId===id){clearWebTurnStartAttempt(threadId,id);state.activeTurnId=id;return}if(!attempt)return;attempt.startedIds.add(id);if(attempt.turnId===id||(!attempt.turnId&&attempt.responseReceived))promoteWebTurn(attempt,id);return}if(marker?.threadId===String(threadId)&&marker.turnId===id){forgetLocalTurn(threadId,id);state.activeTurnId=null;state.queuedDirections=0;resetContextCompaction()}if(attempt&&(!attempt.turnId||attempt.turnId===id))clearWebTurnStartAttempt(threadId,id)}
const isActiveWriterConflict=error=>{const text=[error?.code,error?.body?.error,error?.message,error?.body?.message,error?.body?.rpc?.message,error?.body?.rpc?.data?.message].filter(Boolean).join(' ');return /THREAD_READ_ONLY|already has an active writer|active writer|currently being written|other official client|只读方式加载/i.test(text)};
const ensureThreadLoadedBeforeReadOnlyBoundary=ensureThreadLoaded;
ensureThreadLoaded=async(id,{allowReadOnly=false}={})=>{try{const result=await ensureThreadLoadedBeforeReadOnlyBoundary(id);state.threadReadOnly=false;state.threadReadOnlyThreadId='';return result}catch(error){if(!isActiveWriterConflict(error))throw error;state.threadReadOnly=true;state.threadReadOnlyThreadId=String(id||'');renderWriteControls();updateStatus();if(allowReadOnly){return{readOnly:true}};const friendly=new Error(tr('threadBusyReadOnly'));friendly.code='THREAD_READ_ONLY';friendly.status=409;throw friendly}};
const isProtocolNoiseItemBeforeHumanBoundary=isProtocolNoiseItem;
isProtocolNoiseItem=item=>isProtocolNoiseItemBeforeHumanBoundary(item);
const removeIgnoredProtocolEventsBeforeHumanBoundary=removeIgnoredProtocolEvents;
removeIgnoredProtocolEvents=(root=$('timeline'))=>{removeIgnoredProtocolEventsBeforeHumanBoundary(root);pruneEmptyWorkGroups(root)};
const appendLiveBeforeHumanBoundary=appendLive;
appendLive=message=>{trackLocalTurnLifecycle(message);return appendLiveBeforeHumanBoundary(message)};
const appendLiveLegacyBeforeHumanBoundary=appendLiveLegacy;
appendLiveLegacy=message=>{trackLocalTurnLifecycle(message);return appendLiveLegacyBeforeHumanBoundary(message)};
const renderThreadBeforeLocalTurnBoundary=renderThread;
renderThread=thread=>{const threadId=String(thread?.id||''),officialTurnId=inferActiveTurnId(thread),officialActive=Boolean(officialTurnId||isActiveOfficialStatus(thread?.status)),localTurnId=localTurnForThread(thread);state.officialActiveTurnId=officialTurnId?String(officialTurnId):null;state.officialThreadActive=officialActive;state.threadReadOnly=Boolean(state.threadReadOnly&&state.threadReadOnlyThreadId===threadId);if(!officialActive&&sameThread(state.threadReadOnlyThreadId,threadId)){state.threadReadOnly=false;state.threadReadOnlyThreadId=''}state.activeTurnId=localTurnId;const result=renderThreadBeforeLocalTurnBoundary(thread);state.activeTurnId=localTurnId;updateStatus();return result};
const renderContextUsageBeforeLocalTurnBoundary=renderContextUsage;
renderContextUsage=()=>{const hasThreadUsage=Boolean(!state.homeView&&state.currentThread?.id&&sameThread(state.tokenUsageThreadId,state.currentThread.id)&&contextUsageSnapshot(state.tokenUsage));if(!localWebTurnActive()&&!hasThreadUsage){const root=$('contextUsage');if(root){root.open=false;root.classList.add('hidden')}return}return renderContextUsageBeforeLocalTurnBoundary()};

const updateStatusBeforeLocalTurnBoundary=updateStatus;
updateStatus=()=>{const running=localWebTurnActive();if(!running&&state.activeTurnId)state.activeTurnId=null;const result=updateStatusBeforeLocalTurnBoundary();if(!state.meta)return result;const ready=state.meta.status==='ready',status=[running?tr('workInProgress'):state.threadReadOnly?tr('threadReadOnly'):ready?tr('ready'):tr('degraded')];if(running&&state.compacting)status.push(tr('contextCompacting'));else if(running&&state.queuedDirections)status.push(String(state.queuedDirections)+' '+tr('workQueued'));setHeaderStatus(status.filter(Boolean).join(' · '));$('workingDot').classList.toggle('hidden',!running);$('interrupt').classList.toggle('hidden',!running);const mode=$('composerMode');if(mode){mode.textContent=running?tr('steerLabel'):'';mode.classList.toggle('hidden',!running)}const hint=$('composerHint');if(hint)hint.textContent=running?tr('steerHint'):tr('sendHint');renderContextUsage();renderOfficialPlanDock();return result};
const clearLiveRuntimeStateBeforeLocalTurnBoundary=clearLiveRuntimeState;
clearLiveRuntimeState=()=>{clearLiveRuntimeStateBeforeLocalTurnBoundary();const restored=localTurnForThread(state.currentThread);if(restored)state.activeTurnId=restored;updateStatus()};
const planHeadlineBeforeHumanBoundary=planHeadline;
planHeadline=snapshot=>{const info=planSummary(snapshot),completed=tr('planCompletedCount').replace('{count}',String(info.completed)).replace('{total}',String(info.total));return info.complete?completed:planProgressText(info.current,info.total)+' · '+tr('planInProgress')+' · '+completed};

/*
 * Shared-history policy. Selecting a thread is always an official read. A
 * resume is attempted only by an explicit Web write, so an external official
 * turn can keep ownership without the sidebar accidentally competing for it.
 */
Object.assign(T.zh,{archivedThreads:'已归档',backToRecents:'返回最近',archivedSection:'已归档',noArchivedThreads:'暂无归档会话',threadMenu:'会话操作',renameThread:'重命名',archiveThread:'归档',unarchiveThread:'取消归档',deleteThread:'删除',renamePrompt:'输入新的会话名称',deleteConfirm:'确定永久删除这个官方会话吗？此操作不可撤销。',threadMissing:'官方会话已不存在或不属于当前 App Server，请刷新列表',writeControls:'写入控制',webWriteToggle:'网页写入',on:'开',off:'关',writeEnabled:'网页可写',webReadOnly:'网页只读',readOnlyAccess:'只读访问策略',writeDisabledMessage:'网页写入已关闭；当前页面保持官方历史只读。',controlSaveFailed:'写入控制保存失败'});
Object.assign(T.en,{archivedThreads:'Archived',backToRecents:'Back to recents',archivedSection:'Archived',noArchivedThreads:'No archived threads',threadMenu:'Thread actions',renameThread:'Rename',archiveThread:'Archive',unarchiveThread:'Unarchive',deleteThread:'Delete',renamePrompt:'Enter a new thread name',deleteConfirm:'Permanently delete this official thread? This cannot be undone.',threadMissing:'The official thread no longer exists or is not owned by this App Server; refresh the list.',writeControls:'Write controls',webWriteToggle:'Web writes',on:'On',off:'Off',writeEnabled:'Web writable',webReadOnly:'Web read-only',readOnlyAccess:'Read-only access policy',writeDisabledMessage:'Web writes are off; this page remains an official-history read-only view.',controlSaveFailed:'Could not save write controls'});
Object.assign(T.zh,{home:'返回首页',homeBlockedWhileRunning:'当前任务正在运行，暂不切换首页',autonomousMode:'无人值守',autonomousOn:'完全访问',autonomousOff:'按需确认',autonomousNoteOn:'官方 Full access：不再逐项询问，可修改工作区、执行命令并访问网络。',autonomousNoteOff:'开启后使用官方 Full access；关闭则恢复官方默认审批。',autonomousUnsupported:'当前官方 Codex 不支持 Full access 所需的审批与沙箱字段。',autonomousApplyFailed:'当前会话的执行模式未能同步；下一轮会再次尝试。'});
Object.assign(T.en,{home:'Back to home',homeBlockedWhileRunning:'The current task is running; home navigation is paused for now.',autonomousMode:'Unattended',autonomousOn:'Full access',autonomousOff:'Ask as needed',autonomousNoteOn:'Official Full access: no per-action prompts; Codex can edit the workspace, run commands, and use the network.',autonomousNoteOff:'Enable to use official Full access; off restores the official default approval behavior.',autonomousUnsupported:'This official Codex runtime does not expose the approval and sandbox fields required for Full access.',autonomousApplyFailed:'The current thread mode could not be synchronized; the next turn will try again.'});
Object.assign(T.zh,{newSandbox:'日清沙箱',newSandboxTitle:'闲置 24 小时后清理临时材料，保留对话文字、记忆与项目成果',sandboxBadgeTitle:'日清沙箱 · 闲置 24 小时后保留文字，清理临时材料',headerSandboxLabel:'日清沙箱',deleteSandboxConfirm:'彻底删除日清沙箱会话「{title}」？将不可恢复地清除全部对话、草稿、附件、各引擎会话与未发送的原生摘要缓存。',sandboxPurgedNotice:'日清已完成，对话文字与项目成果已保留。',sandboxCycledNotice:'临时材料已清理，对话文字与项目成果已保留。',rolloverThread:'无损续聊轮换',composerRollover:'无损续聊轮换',composerRolloverHint:'归档对话文字并原地续开清爽底层会话，工作区文件不动',rolloverConfirmTitle:'无损续聊轮换',rolloverConfirmBody:'将「{title}」当前底层会话（约 {size}）轮换为一个全新轻量会话：\n• 工作区文件与目录原样保留不动\n• 全部用户消息与回复文字归档保留，可继续上翻浏览与搜索\n• 旧轮次的工具调用详情、命令输出、图片及引擎临时产物将被清理\n• 自动携带前序上下文摘要接续对话\n\n确认立即执行吗？',rolloverSuccess:'续聊轮换完成（已归档 {turns} 轮对话文字，旧会话约占 {size}）',rolloverDoneNotice:'会话已完成无损续聊轮换，全部历史与工作区均已保留。',rolloverSandboxHint:'日清沙箱会话已具备自动轮换机制，无需手动续聊轮换。'});
Object.assign(T.en,{newSandbox:'Sandbox',newSandboxTitle:'Clear temporary materials after 24h idle; keep conversation text, memories and project files',sandboxBadgeTitle:'Daily sandbox · retains text and clears temporary materials after 24h idle',headerSandboxLabel:'Sandbox',deleteSandboxConfirm:'Permanently erase sandbox session “{title}”? All messages, workspace files, attachments, engine sessions, and pending raw summaries will be wiped.',sandboxPurgedNotice:'Temporary materials cleared; conversation text and project files retained.',sandboxCycledNotice:'Temporary materials cleared; conversation text and project files retained.',rolloverThread:'Roll over session',composerRollover:'Roll over session',composerRolloverHint:'Archive conversation text and switch to a clean runtime session; workspace untouched',rolloverConfirmTitle:'Session Rollover',rolloverConfirmBody:'Roll “{title}” (~{size} on disk) over to a fresh lightweight session:\n• Workspace files remain completely untouched\n• All user and assistant message text is archived and stays scrollable and searchable\n• Old tool-call details, command output, images and engine scratch artifacts are reclaimed\n• A recent-context summary carries over\n\nContinue now?',rolloverSuccess:'Session rolled over ({turns} turns of text archived; old session was ~{size})',rolloverDoneNotice:'Session rolled over cleanly; full history and workspace preserved.',rolloverSandboxHint:'Daily sandbox sessions rotate automatically and do not need manual rollover.'});
Object.assign(state,{archivedView:Boolean(state.archivedView),control:{webWriteEnabled:true,autonomousMode:false,...(state.control||{})},controlLoaded:false,controlBusy:false});
state.threadOperationBusy=state.threadOperationBusy||new Set();

function controlWebWriteEnabled(){return state.control?.webWriteEnabled!==false&&state.control?.effectiveWebWriteEnabled!==false&&state.meta?.access?.profile!=='read'}
function sameThread(a,b){return Boolean(a&&b&&String(a)===String(b))}
function canWebWrite(threadId=state.currentThread?.id){if(!controlWebWriteEnabled()||(state.unavailableThreadId&&sameThread(threadId,state.unavailableThreadId)))return false;return !(state.threadReadOnly&&sameThread(threadId,state.threadReadOnlyThreadId))}
function writeBlockMessage(threadId=state.currentThread?.id){if(!controlWebWriteEnabled())return tr('writeDisabledMessage');if(state.unavailableThreadId&&sameThread(threadId,state.unavailableThreadId))return tr('threadUnavailable');if(state.threadReadOnly&&sameThread(threadId,state.threadReadOnlyThreadId))return tr('threadBusyReadOnly');return ''}
function requireWebWrite(threadId=state.currentThread?.id){const message=writeBlockMessage(threadId);if(!message)return true;toast(message,'warning');return false}
function autonomousModeEnabled(){if(state.control?.effectiveAutonomousMode!==undefined)return state.control.effectiveAutonomousMode===true;return state.control?.autonomousMode===true&&state.control?.webWriteEnabled!==false&&state.meta?.access?.profile!=='read'}
function autonomousSupportAvailable(){return state.meta?.autonomous?.supported!==false&&state.control?.autonomousSupported!==false}
function threadAutonomousSettings(enabled,threadId=state.currentThread?.id){const params={threadId:String(threadId||'')};if(supportsAutonomousPolicyField('thread/settings/update','approvalPolicy'))params.approvalPolicy=enabled?'never':null;if(supportsAutonomousPolicyField('thread/settings/update','sandboxPolicy'))params.sandboxPolicy=enabled?{type:'dangerFullAccess'}:null;if(supportsAutonomousPolicyField('thread/settings/update','permissions'))params.permissions=null;return params}
function renderCompanionAutoAllow() {
  const toggle = $('companionAutoAllowToggle');
  if (!toggle) return;
  const setting = state.control || {};
  const enabled = setting.companionAutoAllow === true;
  const active = setting.effectiveCompanionAutoAllow === true;
  const supported = setting.companionReviewSupported === true;
  const writable = controlWebWriteEnabled();
  const say = (zh, en) => document.documentElement.lang.startsWith('en') ? en : zh;
  toggle.setAttribute('aria-checked', String(enabled));
  toggle.classList.toggle('active', active);
  toggle.classList.toggle('inactive', !active);
  toggle.disabled = Boolean(state.controlBusy) || (!enabled && (!supported || !writable));
  $('companionAutoAllowState').textContent = active ? tr('on') : enabled ? say('已暂停', 'Paused') : tr('off');
  $('companionAutoAllowNote').textContent = !supported
    ? say('需要启用 OWeb 登录和云端浏览器审核，并确保回执可保存。', 'Requires OWeb sign-in, Cloud Browser review and writable receipt storage.')
    : !writable ? say('网页写入已关闭，自动允许已暂停。', 'Auto-allow is paused while web writes are off.')
    : say('适用于三伴侣的个人对话、Worker及网页定时/独立任务。优先点「始终允许 / 本次会话允许」，再回退「允许一次」；处理成功不推送，仅平台登录/验证码或卡住时提醒。',
      'For chats, workers and standalone/scheduled pages on all three companions. Prefers always/session allow before one-time allow. Silent on success; notifies only on platform gates or stalled cards.');
}
function renderWriteControls(){renderCompanionAutoAllow();const web=controlWebWriteEnabled(),auto=autonomousModeEnabled(),autoSupported=autonomousSupportAvailable(),webButton=$('webWriteToggle'),webState=$('webWriteState'),autoButton=$('autonomousToggle'),autoState=$('autonomousState'),autoNote=$('autonomousNote'),policy=$('controlPolicyState');if(webButton){webButton.setAttribute('aria-checked',String(web));webButton.classList.toggle('active',web);webButton.classList.toggle('inactive',!web)}if(webState)webState.textContent=web?tr('on'):tr('off');if(autoButton){autoButton.setAttribute('aria-checked',String(auto));autoButton.classList.toggle('active',auto);autoButton.classList.toggle('inactive',!auto);autoButton.disabled=!web||!autoSupported||Boolean(state.controlBusy)}if(autoState)autoState.textContent=auto?tr('autonomousOn'):tr('autonomousOff');if(autoNote)autoNote.textContent=!autoSupported?tr('autonomousUnsupported'):auto?tr('autonomousNoteOn'):tr('autonomousNoteOff');if(policy)policy.textContent=state.meta?.access?.profile==='read'?tr('readOnlyAccess'):!web?tr('webReadOnly'):auto?tr('autonomousOn'):tr('writeEnabled');document.body.dataset.webWrite=web?'on':'off';document.body.dataset.autonomous=auto?'on':'off';for(const id of ['newThread','newSandboxThread','emptyNewThread','attachButton','send','interrupt','compactThread']){const node=$(id);if(node)node.disabled=!web}const prompt=$('prompt');if(prompt){prompt.readOnly=!web;prompt.setAttribute('aria-disabled',String(!web))}}
async function loadControl(){try{const body=await api('/api/control');if(body.control)state.control={...state.control,...body.control};state.controlLoaded=true}catch(error){console.warn('Write control load failed',error)}renderWriteControls();return state.control}
async function refreshMethodCatalog(){try{state.methods=await api('/api/methods')}catch(error){console.warn('Method catalog refresh failed',error)}}
async function updateControl(patch) {
  if (state.controlBusy) return null;
  const review = Object.hasOwn(patch, 'companionAutoAllow');
  state.controlBusy = true;
  renderCompanionAutoAllow();
  try {
    const body = await api('/api/control', {
      method: 'POST', body: JSON.stringify(patch),
      ...(review ? { headers: { 'X-OWeb-Review': '1' } } : {}),
    });
    state.control = { ...state.control, ...body.control };
    renderWriteControls();
    if (!review) await refreshMethodCatalog();
    return body.control;
  } catch (error) {
    toast(tr('controlSaveFailed') + ': ' + error.message, 'error');
    if (review) await loadControl();
    return null;
  } finally {
    state.controlBusy = false;
    renderWriteControls();
  }
}
function toggleWebWrite(){return updateControl({webWriteEnabled:!controlWebWriteEnabled()})}
async function syncCurrentThreadAutonomousMode(enabled){const threadId=state.currentThread?.id;if(!threadId||!hasRequest('thread/settings/update')||localWebTurnActive()||!canWebWrite(threadId))return;const params=threadAutonomousSettings(enabled,threadId);if(Object.keys(params).length<=1)return;try{await rpc('thread/settings/update',params)}catch(error){toast(`${tr('autonomousApplyFailed')} ${shortText(error.message,96)}`,'warning')}}
async function toggleAutonomousMode(){const enabled=state.control?.autonomousMode!==true;if(enabled&&!autonomousSupportAvailable()){toast(tr('autonomousUnsupported'),'warning');return}const control=await updateControl({autonomousMode:enabled});if(control?.autonomousMode===enabled)await syncCurrentThreadAutonomousMode(enabled)}
async function runThreadOperation(threadId,operation){const key=String(threadId||'');if(!key||state.threadOperationBusy.has(key))return null;state.threadOperationBusy.add(key);renderThreads();try{return await operation()}finally{state.threadOperationBusy.delete(key);renderThreads()}}
function removeThreadFromSidebar(threadId){state.threads=state.threads.filter(item=>!sameThread(item?.id,threadId));renderThreads()}
function threadOperationError(error){return error?.status===404?tr('threadMissing'):error?.message||tr('sendFailed')}
async function renameThread(thread){
  if(!requireWebWrite(thread?.id))return;
  return actionDialog({title:tr('renameThread'),inputLabel:state.lang==='zh'?'会话名称':'Conversation name',value:threadTitle(thread),confirmLabel:state.lang==='zh'?'保存':'Save',cancelLabel:tr('cancelSimple'),onConfirm:async trimmed=>{
    const name=trimmed;
    if(!name)return false;if(name===threadTitle(thread))return true;
    return runThreadOperation(thread.id,async()=>{await rpc('thread/name/set',{threadId:String(thread.id),name:trimmed});invalidateThreadHistory(thread.id);if(sameThread(state.currentThread?.id,thread.id)){state.currentThread.name=name;$('threadTitle').textContent=name}await refreshThreads();return true});
  }});
}
function clearSelectedThread(threadId,{preserveLastThread=false}={}){if(!sameThread(state.currentThread?.id,threadId))return;invalidateThreadSelection();const key=String(threadId);state.currentThread=null;state.activeTurnId=null;state.officialActiveTurnId=null;state.officialThreadActive=false;state.officialPlanExpandedTurnId=null;state.threadReadOnly=false;state.threadReadOnlyThreadId='';state.threadRenderSerial++;state.historyPager=null;state.historySearchQuery='';state.historySearchOccurrences=null;state.historySearchOccurrenceQuery='';state.historySearchOccurrenceThreadId='';state.historySearchUnavailable=false;state.workGroupUserCollapsed?.clear();state.workGroupUserExpanded?.clear();state.liveItems.clear();state.pendingDeltas.clear();state.streamText.clear();state.officialPlans.clear();invalidateThreadHistory(key);if(!preserveLastThread)try{localStorage.removeItem(scopedStorageKey(LAST_THREAD_KEY))}catch{}$('threadTitle').textContent=tr('welcome');setWorkspaceHeader(state.meta?.workspace);$('timeline').classList.add('hidden');$('emptyState').classList.remove('hidden');renderCollectionContext();renderHistoryModeButton();renderModelControls();renderApprovals();updateStatus()}
async function archiveThread(thread){
  if(!requireWebWrite(thread?.id))return;
  const archive=()=>runThreadOperation(thread.id,async()=>{
    await rpc('thread/archive',{threadId:String(thread.id)});invalidateThreadHistory(thread.id);removeThreadFromSidebar(thread.id);clearSelectedThread(thread.id);state.archivedView=false;await refreshThreads();
    toast(state.lang==='zh'?'会话已归档':'Conversation archived','success',{label:state.lang==='zh'?'撤销':'Undo',run:async()=>{await rpc('thread/unarchive',{threadId:String(thread.id)});invalidateThreadHistory(thread.id);await refreshThreads();toast(state.lang==='zh'?'已恢复会话':'Conversation restored','success')}});
  });
  if(isOfficialActiveStatus(thread.status)||sameThread(state.currentThread?.id,thread.id)&&localWebTurnActive())return actionDialog({title:tr('archiveThread'),message:state.lang==='zh'?'此会话正在运行，归档可能中断任务。确认继续？':'This conversation is running. Archiving may interrupt its work. Continue?',danger:true,confirmLabel:tr('archiveThread'),cancelLabel:tr('cancelSimple'),onConfirm:archive});
  try{return await archive()}catch(error){toast(threadOperationError(error),'error')}
}
async function unarchiveThread(thread){if(!requireWebWrite(thread?.id))return;return runThreadOperation(thread.id,async()=>{try{await rpc('thread/unarchive',{threadId:String(thread.id)});invalidateThreadHistory(thread.id);removeThreadFromSidebar(thread.id);state.archivedView=false;await refreshThreads()}catch(error){toast(threadOperationError(error),'error')}})}
async function deleteThread(thread){
  if(!requireWebWrite(thread?.id))return;
  const sandboxInfo=sandboxInfoForThread(thread);
  const message=sandboxInfo
    ?tr('deleteSandboxConfirm').replace('{title}',shortText(threadTitle(thread),120))
    :(state.lang==='zh'?`永久删除「${shortText(threadTitle(thread),120)}」的会话历史？此操作不能撤销。`:`Permanently delete the history of “${shortText(threadTitle(thread),120)}”? This cannot be undone.`);
  return actionDialog({title:tr('deleteThread'),message,danger:true,confirmLabel:tr('deleteThread'),cancelLabel:tr('cancelSimple'),onConfirm:()=>runThreadOperation(thread.id,async()=>{await rpc('thread/delete',{threadId:String(thread.id)});state.sandboxThreads?.delete?.(String(thread.id));invalidateThreadHistory(thread.id);removeThreadFromSidebar(thread.id);clearSelectedThread(thread.id);await refreshThreads();return true})});
}
function formatFootprintBytes(bytes){
  const n=Number(bytes)||0;
  if(n>=1024*1024*1024)return `${(n/(1024*1024*1024)).toFixed(2)} GiB`;
  if(n>=1024*1024)return `${(n/(1024*1024)).toFixed(1)} MiB`;
  if(n>=1024)return `${Math.round(n/1024)} KiB`;
  return `${n} B`;
}
async function rolloverThread(thread){
  if(!requireWebWrite(thread?.id))return;
  const tid=String(thread?.id||'').trim();
  if(!tid)return;
  if(typeof sandboxInfoForThread==='function'&&sandboxInfoForThread(thread)){
    toast(tr('rolloverSandboxHint'),'warning');
    return;
  }
  if(isOfficialActiveStatus(thread.status)||(sameThread(state.currentThread?.id,tid)&&localWebTurnActive())){
    toast(state.lang==='zh'?'当前会话正在运行，请等待本轮完成后再执行无损续聊轮换。':'This conversation is running. Wait until the turn completes before rolling over.','warning');
    return;
  }
  let sizeLabel='0 B';
  try{
    const info=await api(`/api/thread-rollover?threadId=${encodeURIComponent(tid)}`);
    if(info?.isSandbox){toast(tr('rolloverSandboxHint'),'warning');return}
    sizeLabel=formatFootprintBytes(info?.footprint?.totalBytes||0);
  }catch(error){
    toast(threadOperationError(error),'error');
    return;
  }
  const message=tr('rolloverConfirmBody')
    .replace('{title}',shortText(threadTitle(thread),120))
    .replace('{size}',sizeLabel);
  return actionDialog({
    title:tr('rolloverConfirmTitle'),
    message,
    confirmLabel:tr('rolloverThread'),
    cancelLabel:tr('cancelSimple'),
    onConfirm:()=>runThreadOperation(tid,async()=>{
      const wasActive=!state.homeView&&sameThread(state.currentThread?.id,tid);
      const res=await api('/api/thread-rollover',{method:'POST',body:JSON.stringify({threadId:tid}),timeoutMs:120_000});
      const newId=String(res?.newThreadId||res?.thread?.id||'');
      invalidateThreadHistory(tid);
      state.threads=state.threads.filter(item=>!sameThread(item?.id,tid)&&(!newId||!sameThread(item?.id,newId)));
      if(res?.thread?.id)state.threads.unshift(res.thread);
      state.threads=sortThreadsWithPinned(state.threads);
      renderThreads();
      if(wasActive&&newId){
        invalidateThreadHistory(newId);
        await selectThread(newId,{quiet:false,force:true});
      }
      toast(tr('rolloverSuccess').replace('{turns}',String(res?.archivedTurns??0)).replace('{size}',formatFootprintBytes(res?.freedBytes||0)),'success');
      void refreshThreads();
      return true;
    }),
  });
}
async function toggleArchivedThreads(){state.archivedView=!state.archivedView;state.threadCache.clear();await refreshThreads()}

const sendPromptBeforeWriteControl=sendPrompt;
sendPrompt=async(options=null)=>{if(!requireWebWrite(state.currentThread?.id))return;return sendPromptBeforeWriteControl(options)};
const steerPromptBeforeWriteControl=steerPrompt;
steerPrompt=async(text,attachments,options=null)=>{if(!requireWebWrite(state.currentThread?.id))return;return steerPromptBeforeWriteControl(text,attachments,options)};
const createThreadBeforeWriteControl=createThread;
createThread=async(cwd,options)=>{if(!requireWebWrite())return null;return createThreadBeforeWriteControl(cwd,options)};
const interruptBeforeWriteControl=interrupt;
interrupt=async()=>{if(!requireWebWrite(state.currentThread?.id))return;return interruptBeforeWriteControl()};
const compactCurrentThreadBeforeWriteControl=compactCurrentThread;
compactCurrentThread=async()=>{if(!requireWebWrite(state.currentThread?.id))return;return compactCurrentThreadBeforeWriteControl()};

async function refreshReadOnlyThreadState(){const threadId=state.currentThread?.id;if(!threadId||!state.threadReadOnly)return;try{const result=await rpc('thread/read',{threadId:String(threadId),includeTurns:false}),thread=result?.thread||result;if(!isActiveOfficialStatus(thread?.status)){state.threadReadOnly=false;state.threadReadOnlyThreadId='';renderWriteControls();updateStatus()}}catch(error){if(error?.status!==409&&error?.status!==503)console.warn('Read-only state probe failed',error)}}
const probeRuntimeRecoveryBeforeWriteControl=probeRuntimeRecovery;
probeRuntimeRecovery=async()=>{const result=await probeRuntimeRecoveryBeforeWriteControl();await refreshReadOnlyThreadState();return result};

function bridgeControlEvents(es){if(!es||es.__cwebControlBridge)return;const previous=es.onmessage;es.onmessage=async event=>{let message=null;try{message=JSON.parse(event.data)}catch{}if(message?.type==='controlChanged'&&message.payload?.control){state.control={...state.control,...message.payload.control};renderWriteControls()}return previous?.call(es,event)};es.__cwebControlBridge=true}
const connectEventsBeforeWriteControl=connectEvents;
connectEvents=()=>{const result=connectEventsBeforeWriteControl(),es=state.eventSource;bridgeControlEvents(es);return result};

const updateStatusBeforeWriteControl=updateStatus;
updateStatus=()=>{const result=updateStatusBeforeWriteControl();if(!state.meta)return result;const running=localWebTurnActive(),policy=!controlWebWriteEnabled()?tr('webReadOnly'):state.threadReadOnly?tr('threadReadOnly'):running?tr('workInProgress'):state.meta.status==='ready'?tr('ready'):tr('degraded');const status=[policy];if(state.compacting)status.push(tr('contextCompacting'));setHeaderStatus(status.filter(Boolean).join(' · '));renderWriteControls();return result};

const afterLoginBeforeWriteControl=afterLogin;
afterLogin=async()=>{const result=await afterLoginBeforeWriteControl();await loadControl();applyI18n();renderWriteControls();renderThreads();startRuntimeRecoveryMonitor();return result};

const archivedThreadsButton=$('archivedThreads');if(archivedThreadsButton)archivedThreadsButton.onclick=toggleArchivedThreads;
const webWriteToggle=$('webWriteToggle');if(webWriteToggle)webWriteToggle.onclick=toggleWebWrite;
$('companionAutoAllowToggle')?.addEventListener('click', () =>
  updateControl({ companionAutoAllow: state.control?.companionAutoAllow !== true }));
const autonomousToggle=$('autonomousToggle');if(autonomousToggle)autonomousToggle.onclick=toggleAutonomousMode;
document.addEventListener('click',event=>{if(!event.target.closest('.thread-menu-wrap'))document.querySelectorAll('.thread-menu:not(.hidden)').forEach(node=>node.classList.add('hidden'))});
renderWriteControls();

/* Sealed boundary: history pages carry lightweight official summaries.  The
 * bounded quick window automatically hydrates every recent Turn, while only
 * older full-history pages wait for viewport/explicit hydration.  The same
 * boundary also reconciles a local Web turn against the official read-only
 * turn list, so a lost turn/completed notification cannot leave the UI stuck
 * in the running state forever. */
Object.assign(T.zh,{turnReconciled:'已从官方状态同步完成',historyReconcile:'正在核对官方任务状态'});
Object.assign(T.en,{turnReconciled:'Completed state synchronized from the official runtime',historyReconcile:'Checking the official turn state'});

const SEALED_TERMINAL_TURN_METHODS=new Set(['turn/completed','turn/failed','turn/error','turn/interrupted','turn/aborted','turn/cancelled','turn/canceled','turn/stopped']);
const SEALED_TERMINAL_TURN_STATUSES=new Set(['completed','success','succeeded','done','failed','error','interrupted','aborted','cancelled','canceled','stopped']);
state.historyItemsInFlight=state.historyItemsInFlight||new Map();
state.historyItemReads=state.historyItemReads||new Map();
state.historyHydratedTurns=state.historyHydratedTurns||new Set();
state.historyHydrationObserver=state.historyHydrationObserver||null;
state.historyHydrationController=state.historyHydrationController||null;
state.historyQuickHydrationGeneration=Number(state.historyQuickHydrationGeneration||0);
state.historyTurnItemsCache=state.historyTurnItemsCache||new BoundedCache({maxEntries:20,maxBytes:8*1024*1024});
state.historyTurnItemVersions=state.historyTurnItemVersions||new Map();
const MAX_HISTORY_HYDRATED_TURNS=256;
const MAX_HISTORY_ITEM_VERSIONS=512;
state.turnReconcileTimer=state.turnReconcileTimer||null;
state.turnReconcileInFlight=Boolean(state.turnReconcileInFlight);
state.turnReconcileLastAt=Number(state.turnReconcileLastAt||0);
state.turnReconcileLastErrorAt=Number(state.turnReconcileLastErrorAt||0);

function sealedHistorySummaryTurn(turn){const view=String(turn?.itemsView||'').toLowerCase();return view==='summary'||view==='notloaded'}
function sealedHistoryItemRows(page,turnId=''){const rows=page?.data||page?.items||page?.turns||[];return(Array.isArray(rows)?rows:[]).filter(row=>!turnId||!row?.turnId||String(row.turnId)===String(turnId)).map(row=>row?.item&&typeof row.item==='object'?row.item:row).filter(item=>item&&typeof item==='object')}
function sealedHistoryTurnKey(threadId,turnId){return `${String(threadId||'')}:${String(turnId||'')}`}
function sealedHistoryTurn(threadId,turnId){return(Array.isArray(state.currentThread?.turns)?state.currentThread.turns:[]).find(turn=>String(turn?.id||'')===String(turnId||''))||null}
function sealedHistoryTurnVersion(threadId,turnId){return Number(state.historyTurnItemVersions.get(sealedHistoryTurnKey(threadId,turnId))||0)}
function sealedInvalidateTurnItemCache(threadId,turnId=''){const threadKey=String(threadId||'');if(!threadKey)return;if(turnId){const key=sealedHistoryTurnKey(threadKey,turnId);state.historyTurnItemsCache.delete(key);state.historyHydratedTurns.delete(key);state.historyTurnItemVersions.set(key,sealedHistoryTurnVersion(threadKey,turnId)+1);while(state.historyTurnItemVersions.size>MAX_HISTORY_ITEM_VERSIONS)state.historyTurnItemVersions.delete(state.historyTurnItemVersions.keys().next().value);return}const prefix=`${threadKey}:`;for(const key of [...state.historyTurnItemsCache.keys()])if(key.startsWith(prefix))state.historyTurnItemsCache.delete(key);for(const key of [...state.historyTurnItemVersions.keys()])if(key.startsWith(prefix))state.historyTurnItemVersions.set(key,Number(state.historyTurnItemVersions.get(key)||0)+1);while(state.historyTurnItemVersions.size>MAX_HISTORY_ITEM_VERSIONS)state.historyTurnItemVersions.delete(state.historyTurnItemVersions.keys().next().value)}
function sealedCachedTurnItems(threadId,turnId){const key=sealedHistoryTurnKey(threadId,turnId),items=state.historyTurnItemsCache.get(key);if(!Array.isArray(items))return null;state.historyTurnItemsCache.delete(key);state.historyTurnItemsCache.set(key,items);return items}
function sealedRememberTurnItems(threadId,turnId,items){if(!threadId||!turnId||!Array.isArray(items))return;const key=sealedHistoryTurnKey(threadId,turnId);state.historyTurnItemsCache.delete(key);state.historyTurnItemsCache.set(key,items);while(state.historyTurnItemsCache.size>20)state.historyTurnItemsCache.delete(state.historyTurnItemsCache.keys().next().value)}
function sealedRememberHydratedTurn(key){if(!key)return;state.historyHydratedTurns.delete(key);state.historyHydratedTurns.add(key);while(state.historyHydratedTurns.size>MAX_HISTORY_HYDRATED_TURNS)state.historyHydratedTurns.delete(state.historyHydratedTurns.keys().next().value)}
function sealedRestoreCachedTurn(threadId,turn){
  if(!turn||!sealedHistorySummaryTurn(turn))return turn;
  const current=String(state.currentThread?.id||'')===String(threadId||'')?state.currentThread?.turns?.find(value=>String(value?.id||'')===String(turn.id)):null;
  const bypass=String(state.historyBypassItemCacheThread||'')===String(threadId||''), key=sealedHistoryTurnKey(threadId,turn.id);
  if(bypass)state.historyHydratedTurns?.delete(key);
  if(String(current?.itemsView||'').toLowerCase()==='full')return mergeLiveItemsIntoTurn(threadId,mergePreservedTurn(current,turn));
  const items=bypass?null:sealedCachedTurnItems(threadId,turn.id);
  // A hydration marker can outlive the cached page after navigating away.
  if(!items){if(!current)state.historyHydratedTurns?.delete(key);return turn}
  sealedRememberHydratedTurn(key);
  return mergeLiveItemsIntoTurn(threadId,mergePreservedTurn({...turn,items,itemsView:'full',cwebHistoryLoadedThroughId:String(items.at(-1)?.id||'')},turn))
}
function sealedQuickTurnNeedsHydration(threadId,turn,block=null){const key=sealedHistoryTurnKey(threadId,turn?.id),id=String(turn?.id||''),activeIds=new Set([state.activeTurnId,state.officialActiveTurnId,state.localTurnId].filter(Boolean).map(String)),view=String(turn?.itemsView||'').toLowerCase();if(state.historyHydratedTurns.has(key)||state.historyItemReads?.get(key)?.error||state.historyItemReads?.get(key)?.paused)return false;if(activeIds.has(id)||view==='full'&&Boolean(turn.cwebHistoryLoadedThroughId))return true;if(view==='notloaded')return !sealedCachedTurnItems(threadId,id);return view==='summary'&&sealedIsTerminalTurn(turn)&&!(turn?.items||[]).some(item=>item?.type==='agentMessage')}
function sealedRemoveHistoryChrome(root=$('timeline')){root?.querySelectorAll('.history-older-control,.history-page-marker').forEach(node=>node.remove())}
function sealedHistoryOwnsActiveTurn(threadId,turnId){const marker=readLocalTurnMarker(),id=String(turnId||'');return Boolean(id&&((marker?.threadId===String(threadId||'')&&marker.turnId===id)||(localWebTurnActive()&&String(state.currentThread?.id||'')===String(threadId||'')&&String(state.activeTurnId||'')===id)))}

async function sealedReadTurnItems(threadId,turnId,{signal,historyDetail,maxPages=Infinity,onProgress=null,checkpoint={},stopAtItemId=''}={}){
  return readHistoryItems({threadId,turnId,signal,maxPages,onProgress,checkpoint,stopAtItemId,
    limit:collectionScopeFromLocation().collection?8:HISTORY_ITEM_PAGE_SIZE,
    readPage:(params,options)=>officialHistoryPage('thread/items/list',params,{...options,historyDetail}),
    rows:page=>sealedHistoryItemRows(page,turnId),nextCursor:historyNextCursor});
}

function sealedPlaceHistoryControls(block,holder){
  const actions=[...block.querySelectorAll(':scope > .message.agent > .message-actions')].at(-1);
  const target=actions||block;
  if(holder.parentElement!==target)target.append(holder);
}

function sealedHistoryPlaceholder(block,turn){
  if(!sealedHistorySummaryTurn(turn)||block.querySelector('.history-items-placeholder'))return block;
  const threadId=String(state.currentThread?.id||''),turnId=String(turn.id),key=sealedHistoryTurnKey(threadId,turnId);
  const notLoaded=String(turn.itemsView).toLowerCase()==='notloaded';
  block.dataset.historyItemsView=String(turn.itemsView);
  const holder=createHistoryControls({tr,notLoaded,
    load:()=>{
      if(!block.isConnected||String(state.currentThread?.id)!==threadId||state.historyItemsInFlight.has(key))return;
      void sealedHydrateHistoryTurn(sealedHistoryTurn(threadId,turnId)||turn,block,{force:true,announce:true,allowActive:true});
    },
    pause:()=>{
      const read=state.historyItemReads.get(key);
      if(read?.controller&&read.explicit){read.paused=true;read.controller.abort()}
    }
  });
  sealedPlaceHistoryControls(block,holder);
  sealedResetHistoryPlaceholder(block,turn);
  return block;
}

function sealedResetHistoryPlaceholder(block,turn){
  if(!block)return;
  const read=state.historyItemReads.get(sealedHistoryTurnKey(state.currentThread?.id,turn?.id));
  block.querySelector('.history-items-placeholder')?.updateHistory(read);
}

function sealedReplaceTurnBlock(turn,{preserveOptimistic=false}={}){
  const timeline=$('timeline'),id=String(turn?.id||''),old=id&&timeline?.querySelector(`[data-turn-id="${CSS.escape(id)}"]`);if(!old)return;
  const turnUserMessages=(turn?.items||[]).filter(it=>it?.type==='userMessage');
   const optimistic=preserveOptimistic?[...old.querySelectorAll('[data-optimistic-user="1"]')].filter(node=>{const cid=String(node.dataset.clientUserMessageId||''),txt=String(node.dataset.optimisticText||node.querySelector('.message-text')?.textContent||'').trim();return !turnUserMessages.some(it=>{const icid=String(it.clientId||it.clientUserMessageId||it.client_user_message_id||''),itxt=String(userContent(it).text||'').trim();return cid&&icid?cid===icid:Boolean(txt&&itxt&&txt===itxt)})}).map(node=>({node:node.cloneNode(true),placement:optimisticUserPlacement(node)})):[],oldGroups=[...old.querySelectorAll(':scope > .work-group')].map(g=>({ids:workGroupItemIds(g),key:workGroupChoiceKey(g,id),open:Boolean(g.open),autoOpen:g.dataset.autoOpen||'0',userCollapsed:g.dataset.userCollapsed||'',userExpanded:g.dataset.userExpanded||''})),beforeHeight=timeline.scrollHeight,beforeTop=timeline.scrollTop,wasNearBottom=nearBottom(),rootTop=timeline.getBoundingClientRect().top,oldTop=old.getBoundingClientRect().top;
  for(const node of old.querySelectorAll('.item[data-item-id]'))if(state.liveItems.get(String(node.dataset.itemId))===node)state.liveItems.delete(String(node.dataset.itemId));
  for(const saved of oldGroups){state.workGroupUserCollapsed?.delete(saved.key);state.workGroupUserExpanded?.delete(saved.key)}
  const replacement=renderTurnBlock(turn);for(const saved of optimistic)insertPreservedUserMessage(replacement,saved.node,saved.placement);const nextGroups=[...replacement.querySelectorAll(':scope > .work-group')],matched=matchWorkGroupChoices(oldGroups,nextGroups.map(workGroupItemIds));
  matched.forEach((savedGroup,idx)=>{if(!savedGroup)return;const nextGroup=nextGroups[idx],key=workGroupChoiceKey(nextGroup,id);if(nextGroup.open!==savedGroup.open){nextGroup._progOpen=savedGroup.open;nextGroup.open=savedGroup.open}nextGroup.dataset.autoOpen=savedGroup.autoOpen;if(savedGroup.userCollapsed){nextGroup.dataset.userCollapsed=savedGroup.userCollapsed;if(key)(state.workGroupUserCollapsed||(state.workGroupUserCollapsed=new Set())).add(key)}else delete nextGroup.dataset.userCollapsed;if(savedGroup.userExpanded){nextGroup.dataset.userExpanded=savedGroup.userExpanded;if(key)(state.workGroupUserExpanded||(state.workGroupUserExpanded=new Set())).add(key)}else delete nextGroup.dataset.userExpanded;if(nextGroup.open)renderPendingWorkItems(nextGroup)});
  old.replaceWith(replacement);if(optimistic.length)for(const item of turn.items||[])if(item?.type==='userMessage')removeDuplicateOptimisticUser({params:{item}},state.currentThread?.id,id);renderLiveTurnClock();
  if(wasNearBottom&&timelineScroll.canAutoFollow())timelineScroll.syncScrollPosition(timeline.scrollHeight);else if(oldTop<rootTop)timelineScroll.syncScrollPosition(beforeTop+(timeline.scrollHeight-beforeHeight));
}

function sealedConversationBlockStale(block,turn){
  const expected=(turn?.items||[]).filter(isConversationMessage),visible=[...block.querySelectorAll(':scope > .message.item:not([data-optimistic-user="1"])')];
  if(!expected.length&&sealedHistorySummaryTurn(turn))return false;
  if(expected.length!==visible.length)return true;
  return expected.some((item,index)=>String(item.id||'')!==String(visible[index].dataset.itemId||'')||(item.type==='agentMessage'?getStreamText(item.id,'agent','')!==String(item.text||''):String(visible[index].dataset.rawUserText??visible[index].querySelector('.message-text')?.textContent??'')!==String(userContent(item).text||'')));
}
function sealedReconcileConversationBlocks(thread){
  if(String(thread?.id||'')!==String(state.currentThread?.id||''))return;
  for(const incoming of thread.turns||[]){const turn=sealedHistoryTurn(thread.id,incoming?.id),block=turn&&$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(String(turn.id))}"]`);if(!turn||!block)continue;if(sealedConversationBlockStale(block,turn))sealedReplaceTurnBlock(turn,{preserveOptimistic:true});const current=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(String(turn.id))}"]`);if(current?.querySelector('.history-items-placeholder')&&!state.historyItemsInFlight.has(sealedHistoryTurnKey(thread.id,turn.id)))sealedResetHistoryPlaceholder(current,turn)}
}

function sealedApplyTurnItems(threadId,turnId,items,block,{preserveOptimistic=false,cache=true,partial=false,append=false,loadedThroughId=null}={}){
  const current=sealedHistoryTurn(threadId,turnId);if(!current)return false;
  // The prefix may already include a newer summary from the reconnect.
  // Its provisional numbers also differ from the incremental item's ids.
  if(partial||append){
    const known=current.items||[],final=known.findLast(item=>item.type==='agentMessage'&&item.phase==='final_answer');
    items=mergeTurnItems(known,items,{renumbered:true,preferUpdateIds:true,unanchoredBeforeId:final?.id||''});
  }
  if(!partial&&loadedThroughId!==null)current.cwebHistoryLoadedThroughId=String(loadedThroughId||'');
  const enriched=mergeLiveItemsIntoTurn(threadId,{...current,items,itemsView:partial?'summary':'full'});current.items=enriched.items;current.itemsView=partial?'summary':'full';if(cache&&!partial)sealedRememberTurnItems(threadId,turnId,current.items);else state.historyTurnItemsCache.delete(sealedHistoryTurnKey(threadId,turnId));sealedRememberHydratedTurn(sealedHistoryTurnKey(threadId,turnId));rememberThreadResponse(threadId,{thread:state.currentThread});sealedReplaceTurnBlock(current,{preserveOptimistic});renderHistoryPager();sealedWatchHistoryBlocks();return true;
}

function sealedExpandHistoryWork(threadId,turnId){if(String(state.currentThread?.id||'')!==String(threadId))return;const block=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(String(turnId))}"]`);for(const group of block?.querySelectorAll(':scope > .work-group')||[]){const key=workGroupChoiceKey(group,turnId);if(key){state.workGroupUserCollapsed?.delete(key);(state.workGroupUserExpanded||(state.workGroupUserExpanded=new Set())).add(key)}delete group.dataset.userCollapsed;group.dataset.userExpanded='1';group.dataset.autoOpen='0';if(!group.open){group._progOpen=true;group.open=true}renderPendingWorkItems(group)}}

async function sealedHydrateHistoryTurn(turn,block,{force=false,announce=false,allowActive=false,maxPages=Infinity,expandWork=false}={}){
  const threadId=String(state.currentThread?.id||''),turnId=String(turn?.id||'');if(!threadId||!turnId||!sealedHistorySummaryTurn(turn)||!historyThreadPagingAvailable())return;
  const ownsActive=sealedHistoryOwnsActiveTurn(threadId,turnId);if(ownsActive&&!allowActive&&!announce)return;
  const key=sealedHistoryTurnKey(threadId,turnId),existing=state.historyItemsInFlight.get(key);
  const pending=state.historyItemReads.get(key);
  if(existing){
    if(!announce||pending?.explicit)return existing;
    await existing;
    const latest=sealedHistoryTurn(threadId,turnId);
    if(String(state.currentThread?.id)===threadId&&state.historyItemReads.get(key)===pending&&
       !pending?.error&&!pending?.paused&&sealedHistorySummaryTurn(latest)){
      const current=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);
      return sealedHydrateHistoryTurn(latest,current,{force,announce,allowActive,maxPages,expandWork});
    }
    return;
  }
  if(!announce&&(pending?.error||pending?.paused||pending?.deferred))return;
  if(!force&&!ownsActive){const cached=sealedCachedTurnItems(threadId,turnId);if(cached){sealedApplyTurnItems(threadId,turnId,cached,block);return}}
  const prior=sealedHistoryTurn(threadId,turnId),loadedPrefix=String(prior?.itemsView||'').toLowerCase()==='full',knownItems=prior?.items||[],savedBoundary=String(prior?.cwebHistoryLoadedThroughId||knownItems.at(-1)?.id||''),boundaryIndex=knownItems.findIndex(item=>String(item?.id||'')===savedBoundary),unfinished=knownItems.slice(0,boundaryIndex<0?knownItems.length:boundaryIndex+1).find(item=>item?.id&&isActiveOfficialStatus(item.status)),stopAtItemId=loadedPrefix?String(unfinished?.id||savedBoundary):'',itemsAtRead=new Map(knownItems.map(item=>[String(item?.id||''),item])),liveAtRead=captureLiveTurnSnapshot(threadId);
  const version=sealedHistoryTurnVersion(threadId,turnId);
  const checkpoint=pending?.version===version?pending:{version};
  const readVersion=checkpoint.version,controller=new AbortController();
  const navigation=state.historyHydrationController?.signal.aborted?new AbortController():state.historyHydrationController||new AbortController();
  state.historyHydrationController=navigation;
  const abort=()=>controller.abort();
  navigation.signal.addEventListener('abort',abort,{once:true});
  Object.assign(checkpoint,{controller,explicit:announce,paused:false,error:null,retrying:false,deferred:false});
  state.historyItemReads.set(key,checkpoint);
  for(const [old,value] of state.historyItemReads){
    if(state.historyItemReads.size<=12)break;
    if(!value.controller)state.historyItemReads.delete(old);
  }
  const refresh=()=>{
    if(state.historyItemReads.get(key)!==checkpoint||String(state.currentThread?.id)!==threadId)return;
    const target=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);
    if(target)sealedResetHistoryPlaceholder(target,turn);
  };
  refresh();
  const task=(async()=>{try{
    // A previously loaded prefix needs only the new suffix, including every
    // missed page after a reconnect. Read far enough to refresh unfinished
    // older work too: its completion can be behind the saved coverage boundary.
    const read=await sealedReadTurnItems(threadId,turnId,{
      signal:controller.signal,historyDetail:announce?'interactive':'background',
      maxPages:loadedPrefix?Infinity:maxPages,stopAtItemId,checkpoint,
      onProgress:(_count,_pages,detail)=>{checkpoint.retrying=detail.retrying;refresh()}
    });
    if(controller.signal.aborted||String(state.currentThread?.id||'')!==threadId)return;
    if(read.deferred){checkpoint.deferred=true;sealedRememberHydratedTurn(key);return}
    const {items,coveredBoundary=false}=read,partial=Boolean(read.partial&&!coveredBoundary),loadedThroughId=partial?null:String(items.at(-1)?.id||'');
    reconcileLiveTurnSnapshot(threadId,[{id:turnId,items}],liveAtRead);
    if(readVersion!==sealedHistoryTurnVersion(threadId,turnId)){
      // A terminal/live event superseded this snapshot. Its old page still
      // contributes missing work, but newer fields and final answers win.
      // Freshness is not completeness: EOF (or an already loaded prefix)
      // finishes this action even when live events made its cache stale.
      state.historyItemReads.delete(key);state.historyHydratedTurns.delete(key);
      const latest=sealedHistoryTurn(threadId,turnId);
      if(latest){const changed=(latest.items||[]).filter(item=>itemsAtRead.get(String(item?.id||''))!==item),merged=mergeTurnItems(mergeTurnItems(latest.items||[],items,{renumbered:true,preferUpdateIds:true}),changed,{renumbered:true});sealedApplyTurnItems(threadId,turnId,merged,null,{preserveOptimistic:true,cache:false,partial,loadedThroughId});if(partial)state.historyHydratedTurns.delete(key);if(expandWork)sealedExpandHistoryWork(threadId,turnId)}
      return;
    }
    const currentBlock=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`),preserveLiveBlock=Boolean(currentBlock?.querySelector('[data-optimistic-user="1"]'));if(!partial)state.historyItemReads.delete(key);sealedApplyTurnItems(threadId,turnId,items,currentBlock,{preserveOptimistic:preserveLiveBlock,partial,append:coveredBoundary,cache:!coveredBoundary,loadedThroughId});
    if(expandWork)sealedExpandHistoryWork(threadId,turnId);
  }catch(error){
    if(controller.signal.aborted||error?.name==='AbortError')return;
    // A read failure belongs to this turn. It must never escalate to a full
    // thread reload, disable paging globally or masquerade as a failed send.
    checkpoint.error=error?.code||'CWEB_HISTORY_READ_FAILED';
    if(checkpoint.error==='CWEB_HISTORY_CURSOR'){
      Object.assign(checkpoint,{cursor:null,items:[],seen:new Set(),pages:0,complete:false,total:0});
    }
  }finally{
    navigation.signal.removeEventListener('abort',abort);
    if(checkpoint.controller===controller)delete checkpoint.controller;
    if(state.historyItemsInFlight.get(key)===task)state.historyItemsInFlight.delete(key);
    refresh();
  }})();
  state.historyItemsInFlight.set(key,task);return task;
}

function sealedResetHistoryHydration(){state.historyQuickHydrationGeneration+=1;for(const key of state.historyItemsInFlight.keys()){const turnId=String(key).split(':').slice(1).join(':');const block=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);if(block)sealedResetHistoryPlaceholder(block,sealedHistoryTurn(state.currentThread?.id,turnId))}state.historyHydrationObserver?.disconnect();state.historyHydrationObserver=null;state.historyHydrationController?.abort();state.historyHydrationController=null;state.historyItemsInFlight.clear();state.historyItemReads.clear()}
function sealedWatchHistoryBlocks(){
  const timeline=$('timeline');if(!state.fullHistoryMode||!timeline||!historyThreadPagingAvailable())return;
  const blocks=[...timeline.querySelectorAll(':scope > .turn-block[data-history-items-view]')];if(!blocks.length)return;
  if(typeof IntersectionObserver!=='function')return;
  const observer=state.historyHydrationObserver||(state.historyHydrationObserver=new IntersectionObserver(entries=>{
    for(const entry of entries){
      if(!entry.isIntersecting)continue;
      const block=entry.target,threadId=state.currentThread?.id,turn=sealedHistoryTurn(threadId,block.dataset.turnId);
      if(!turn||sealedHistoryOwnsActiveTurn(threadId,turn.id))continue;
      observer.unobserve(block);
      // A preview replaces the block. Don't let the new observer walk through
      // the rest of the pages just because the same turn is still on screen.
      if(state.historyItemReads.get(sealedHistoryTurnKey(threadId,turn.id))?.pages)continue;
      void sealedHydrateHistoryTurn(turn,block,{maxPages:1});
    }
  },{root:timeline,rootMargin:'400px 0px',threshold:0.01}));
  for(const block of blocks)if(!block.dataset.historyHydrationObserved){block.dataset.historyHydrationObserved='1';observer.observe(block)}
}

function sealedEvictDetachedTurnBlock(block,threadId=''){if(!block)return;const tid=String(block.dataset?.turnId||''),tkey=String(threadId||state.currentThread?.id||'');for(const node of block.querySelectorAll('.item[data-item-id]')){const iid=String(node.dataset.itemId||'');if(!iid)continue;if(state.liveItems.get(iid)===node)state.liveItems.delete(iid);state.pendingDeltas?.delete(iid);for(const sk of ['agent','reasoning','command','plan','file'])state.streamText?.delete(`${iid}:${sk}`)}for(const group of block.querySelectorAll(':scope > .work-group')){for(const pending of group._pendingItems||[]){const iid=String(pending?.id||'');if(!iid)continue;state.pendingDeltas?.delete(iid);for(const sk of ['agent','reasoning','command','plan','file'])state.streamText?.delete(`${iid}:${sk}`)}group._pendingItems=null}if(tid){forgetOfficialPlan(tid);if(tkey&&typeof forgetLiveTurnItems==='function')forgetLiveTurnItems(tkey,tid)}}
function sealedEnsureQuickTurnBlocks(thread){
  const timeline=$('timeline');if(!timeline)return;
  const threadId=String(thread?.id||state.currentThread?.id||''),turns=Array.isArray(thread?.turns)?thread.turns:[],wanted=new Map(turns.filter(turn=>turn?.id).map(turn=>[String(turn.id),turn])),activeIds=new Set([state.activeTurnId,state.localTurnId,state.officialActiveTurnId,state.pendingSubmission?.turnId].filter(Boolean).map(String)),pendingBlock=timeline.querySelector('.turn-block[data-pending-turn="1"]');
  if(pendingBlock){const pendingMatch=state.pendingSubmission?findPendingSubmissionTurn({data:turns},state.pendingSubmission):null,candidateId=[...activeIds].find(id=>wanted.has(id))||(pendingMatch?.id&&String(pendingMatch.id));if(candidateId){adoptPendingTurnBlock(candidateId);updateTurnHeaderState(candidateId,turnActiveForUi(wanted.get(String(candidateId))))}}
  for(const block of [...timeline.querySelectorAll(':scope > .turn-block')]){const id=String(block.dataset.turnId||'');if(state.fullHistoryMode||!id||wanted.has(id)||block.dataset.pendingTurn==='1'||activeIds.has(id))continue;sealedEvictDetachedTurnBlock(block,threadId);block.remove()}
  // The latest live turn can arrive before the history read. Keep its DOM node
  // (stream buffers, expanded tools and optimistic messages), but reconcile order.
  const blocks=new Map([...timeline.querySelectorAll(':scope > .turn-block')].map(block=>[String(block.dataset.turnId||''),block]));
  let anchor=[...blocks.values()].find(block=>!wanted.has(String(block.dataset.turnId||'')))||null;
  for(const turn of turns.slice().reverse()){const id=String(turn?.id||'');if(!id)continue;if(!blocks.has(id)&&state.deferredHistory?.serial===state.threadRenderSerial&&state.deferredHistory?.pending.has(id))continue;const block=blocks.get(id)||renderTurnBlock(turn);blocks.set(id,block);if(block.parentElement!==timeline||block.nextElementSibling!==anchor)timeline.insertBefore(block,anchor);anchor=block}
  if(threadId)window.dispatchEvent(new CustomEvent('cweb:timeline-updated',{detail:{threadId}}));

}

async function sealedHydrateQuickHistory(thread){
  const source=state.currentThread?.id&&String(state.currentThread.id)===String(thread?.id||'')?state.currentThread:thread,threadId=String(source?.id||'');if(state.fullHistoryMode||!threadId||!historyThreadPagingAvailable(source))return;
  sealedEnsureQuickTurnBlocks(source);const blockFor=turn=>$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(String(turn?.id||''))}"]`),generation=state.historyQuickHydrationGeneration,turns=(Array.isArray(source?.turns)?source.turns:[]).filter(turn=>sealedQuickTurnNeedsHydration(threadId,turn,blockFor(turn)));if(!turns.length)return;
  const controller=state.historyHydrationController?.signal.aborted?new AbortController():state.historyHydrationController||new AbortController();state.historyHydrationController=controller;let nextIndex=turns.length;
  const worker=async()=>{for(;;){if(generation!==state.historyQuickHydrationGeneration||controller.signal.aborted||state.fullHistoryMode||String(state.currentThread?.id||'')!==threadId)return;const index=nextIndex-=1;if(index<0)return;const turn=turns[index],block=blockFor(turn);if(!block)continue;const requestTurn=sealedHistorySummaryTurn(turn)?turn:{...turn,itemsView:'notLoaded'};await sealedHydrateHistoryTurn(requestTurn,block,{force:true,allowActive:true,maxPages:1})}};
  await Promise.all(Array.from({length:Math.min(QUICK_HISTORY_HYDRATION_CONCURRENCY,turns.length)},()=>worker()));
}

function sealedRenderHistoryPageMarker(){
  const timeline=$('timeline');if(!timeline)return;timeline.querySelector('.history-page-marker')?.remove();if(!state.fullHistoryMode)return;const pager=state.historyPager;if(!pager)return;
  const marker=el('div','history-page-marker');marker.setAttribute('aria-live','polite');const tail=pager.hasMore?tr('historyMore'):tr('historyAllLoaded');marker.textContent=`${tr('historyPageLabel').replace('{page}',String(pager.page||1))} · ${tail}`;
  const searchBar=timeline.querySelector('#historySearchBar'),button=timeline.querySelector('.history-older-control');if(searchBar)marker.classList.add('with-search');if(button){button.classList.add('with-page-marker');timeline.insertBefore(marker,button)}else if(searchBar)searchBar.after(marker);else timeline.prepend(marker);
}

const sealedRenderTurnBlockBeforeLazyHistory=renderTurnBlock;
renderTurnBlock=turn=>sealedHistoryPlaceholder(sealedRenderTurnBlockBeforeLazyHistory(turn),turn);
const sealedLoadOlderHistoryPageBeforeLazyHistory=loadOlderHistoryPage;
loadOlderHistoryPage=async(options={})=>{const result=await sealedLoadOlderHistoryPageBeforeLazyHistory(options);sealedRenderHistoryPageMarker();sealedWatchHistoryBlocks();if(state.currentThread?.id)window.dispatchEvent(new CustomEvent('cweb:timeline-updated',{detail:{threadId:String(state.currentThread.id)}}));return result};
const sealedRenderHistoryPagerBeforeLazyHistory=renderHistoryPager;
renderHistoryPager=()=>{const result=sealedRenderHistoryPagerBeforeLazyHistory();const timeline=$('timeline');if(!timeline)return result;if(!state.fullHistoryMode){sealedRemoveHistoryChrome(timeline);sealedWatchHistoryBlocks();return result}sealedRenderHistoryPageMarker();sealedWatchHistoryBlocks();return result};
function uniqueHistoryTurns(turns){
  const ids=new Set();
  return turns.filter(turn=>{
    if(!turn?.id)return true;
    const id=String(turn.id);
    if(ids.has(id))return false;
    ids.add(id);
    return true;
  });
}
const sealedRenderThreadBeforeLazyHistory=renderThread;
renderThread=thread=>{const same=String(state.currentThread?.id||'')===String(thread?.id||'')&&state.renderedHistoryMode===historyViewKey();if(!same)sealedResetHistoryHydration();else{state.historyHydrationObserver?.disconnect();state.historyHydrationObserver=null}const key=String(thread?.id||''),prepared={...thread,turns:Array.isArray(thread?.turns)?uniqueHistoryTurns(thread.turns).map(turn=>sealedRestoreCachedTurn(key,turn)):thread?.turns};state.historyPager=state.historyPagerByThread.get(historyPagerKey(key))||null;const wasLoading=state.currentThread?.cwebHistoryPending===true;const result=sealedRenderThreadBeforeLazyHistory(prepared);sealedEnsureQuickTurnBlocks(state.currentThread);sealedReconcileConversationBlocks(prepared);if(wasLoading&&!prepared.cwebHistoryPending)scrollBottom(true);if(sameThread(state.historyBypassItemCacheThread,key))state.historyBypassItemCacheThread='';state.renderedHistoryMode=historyViewKey();if(!state.fullHistoryMode)sealedRemoveHistoryChrome($('timeline'));else sealedRenderHistoryPageMarker();sealedWatchHistoryBlocks();if(!state.fullHistoryMode)void sealedHydrateQuickHistory(state.currentThread);return result};
const sealedSelectThreadBeforeLazyHistory=selectThread;
selectThread=async(id,options={})=>{const key=String(id||''),current=String(state.currentThread?.id||''),modeBefore=state.renderedHistoryMode;if(current&&current!==key){state.workGroupUserCollapsed?.clear();state.workGroupUserExpanded?.clear();sealedResetHistoryHydration();if(options.fullHistoryMode===undefined){state.fullHistoryMode=false;sealedRemoveHistoryChrome($('timeline'))}}if(modeBefore&&modeBefore!==historyViewKey())sealedResetHistoryHydration();const pending=sealedSelectThreadBeforeLazyHistory(id,options),serial=state.threadSelectionSerial;const result=await pending;if(!selectionStillCurrent(id,serial))return result;state.historyPager=state.historyPagerByThread.get(historyPagerKey(key))||null;renderHistoryPager();if(!state.fullHistoryMode)sealedRemoveHistoryChrome($('timeline'));sealedWatchHistoryBlocks();return result};

function sealedTerminalTurnStatus(method,detail){const raw=statusKey(detail?.status||detail?.state||'');if(raw)return raw;return String(method||'').replace(/^turn\//,'')}
function sealedIsTerminalTurn(turn){const status=sealedTerminalTurnStatus('',turn);return SEALED_TERMINAL_TURN_STATUSES.has(status)||Boolean(turn?.completedAt||turn?.error)}
function sealedTerminalTurnFromMessage(method,params){const detail=params?.turn&&typeof params.turn==='object'?params.turn:params||{},id=params?.turnId||detail.id||'';return{...detail,id:String(id||''),status:detail.status||sealedTerminalTurnStatus(method,detail)}}
function settleSidebarTurn(threadId,turn){
  const key=String(threadId||''),id=String(turn?.id||turn?.turnId||'');
  if(!key||!id||!sealedIsTerminalTurn(turn))return;
  const previous=sidebarActivity.get(key);
  sidebarActivity.set(key,{...observeSidebarActivity(previous,{method:'turn/completed',params:{threadId:key,turn:{...turn,id}}}),lastActivityAt:previous?.lastActivityAt||0});
  for(const row of [state.threads.find(t=>sameThread(t.id,key)),sameThread(state.currentThread?.id,key)?state.currentThread:null]){
    if(!row||String(row.activeTurnId||'')!==id)continue;
    row.activeTurnId=null;row.activeTurnStartedAt=null;row.status={type:'idle'};
  }
  renderSidebarActivity();
}
function sealedSettleLocalTurn(threadId,turn){
  settleSidebarTurn(threadId,turn);
  const id=String(turn?.id||''),threadKey=String(threadId||'');if(!threadKey||!id||!sealedHistoryOwnsActiveTurn(threadKey,id))return false;
  const terminal={...turn,id,status:turn.status||'completed'};forgetLocalTurn(threadKey,id);if(String(state.activeTurnId||'')===id)state.activeTurnId=null;if(String(state.officialActiveTurnId||'')===id)state.officialActiveTurnId=null;if(sameThread(state.currentThread?.id,threadKey)&&!state.activeTurnId&&!state.officialActiveTurnId)state.officialThreadActive=false;if(typeof forgetOfficialPlan==='function')forgetOfficialPlan(id);if(state.officialPlanReplayByThread?.get(threadKey)===id)state.officialPlanReplayByThread.delete(threadKey);state.queuedDirections=0;resetContextCompaction();
  const sidebar=state.threads.find(item=>sameThread(item?.id,threadKey));if(sidebar)sidebar.status='idle';
  if(sameThread(state.currentThread?.id,threadKey)){mergeCompletedTurn(threadKey,terminal);state.currentThread.status='idle';sealedReplaceTurnBlock(sealedHistoryTurn(threadKey,id)||terminal,{preserveOptimistic:true});renderThreads();updateStatus()}
  state.skipQuietThreadReload={threadId:threadKey,at:Date.now()};queueTerminalThreadRefresh(threadKey,{turnId:id});if(sameThread(state.currentThread?.id,threadKey)&&!state.fullHistoryMode)void sealedHydrateQuickHistory(state.currentThread);return true;
}
function sealedHandleTerminalTurnMessage(message){const method=String(message?.method||'');if(!SEALED_TERMINAL_TURN_METHODS.has(method))return false;const params=message?.params||{},detail=sealedTerminalTurnFromMessage(method,params),threadId=protocolThreadId(params),marker=readLocalTurnMarker(),turnId=detail.id||((marker?.threadId===String(threadId||'')?marker.turnId:''));if(!threadId||!turnId||!sealedHistoryOwnsActiveTurn(threadId,turnId))return false;return sealedSettleLocalTurn(threadId,{...detail,id:String(turnId),status:detail.status||sealedTerminalTurnStatus(method,detail)})}
const sealedTrackLocalTurnLifecycleBeforeTerminalBoundary=trackLocalTurnLifecycle;
trackLocalTurnLifecycle=message=>{if(sealedHandleTerminalTurnMessage(message))return;return sealedTrackLocalTurnLifecycleBeforeTerminalBoundary(message)};
const sealedAppendLiveBeforeTerminalBoundary=appendLive;
appendLive=message=>{sealedHandleTerminalTurnMessage(message);return sealedAppendLiveBeforeTerminalBoundary(message)};
const sealedAppendLiveLegacyBeforeTerminalBoundary=appendLiveLegacy;
appendLiveLegacy=message=>{sealedHandleTerminalTurnMessage(message);return sealedAppendLiveLegacyBeforeTerminalBoundary(message)};

state.turnReconcileKickTimer=state.turnReconcileKickTimer||null;
function scheduleTurnReconciliation(delay=0){
  if(!localWebTurnActive()||!hasRequest('thread/turns/list'))return;
  if(state.turnReconcileKickTimer)window.clearTimeout(state.turnReconcileKickTimer);
  state.turnReconcileKickTimer=window.setTimeout(()=>{state.turnReconcileKickTimer=null;void sealedReconcileLocalWebTurn()},Math.max(0,Number(delay)||0));
}
async function sealedReconcileLocalWebTurn(){
  if(state.turnReconcileInFlight||!localWebTurnActive()||!hasRequest('thread/turns/list'))return;
  const marker=readLocalTurnMarker(),threadId=String(state.currentThread?.id||''),turnId=String(state.activeTurnId||'');if(!marker||marker.threadId!==threadId||marker.turnId!==turnId)return;
  state.turnReconcileInFlight=true;state.turnReconcileLastAt=Date.now();let retry=false;try{
    const page=await rpc('thread/turns/list',{threadId,limit:3,sortDirection:'desc',itemsView:'notLoaded'},{timeoutMs:8_000}),turn=historyPageRows(page).find(item=>String(item?.id||'')===turnId);
    if(turn&&sealedIsTerminalTurn(turn)){sealedSettleLocalTurn(threadId,turn)}else retry=true;
  }catch(error){retry=true;const now=Date.now();if(now-state.turnReconcileLastErrorAt>30_000){state.turnReconcileLastErrorAt=now;console.warn('Official turn reconciliation failed',error?.message||error)}}finally{state.turnReconcileInFlight=false}
  if(retry&&localWebTurnActive())scheduleTurnReconciliation(7_000);
}
function sealedStartTurnReconciliation(){if(state.turnReconcileTimer)return;state.turnReconcileTimer=window.setInterval(()=>{void sealedReconcileLocalWebTurn()},7000);window.addEventListener('focus',()=>{if(Date.now()-state.turnReconcileLastAt>2500)void sealedReconcileLocalWebTurn()});document.addEventListener('visibilitychange',()=>{if(!document.hidden)void sealedReconcileLocalWebTurn()});void sealedReconcileLocalWebTurn()}
const sealedAfterLoginBeforeTurnReconciliation=afterLogin;
afterLogin=async()=>{const result=await sealedAfterLoginBeforeTurnReconciliation();sealedStartTurnReconciliation();return result};
sealedStartTurnReconciliation();

function normalizeNameNotification(message){const params=message?.params;if(message?.method==='thread/name/updated'&&params&&params.name===undefined&&params.threadName!==undefined)return{...message,params:{...params,name:params.threadName}};return message}
const appendLiveBeforeNameNotification=appendLive;
appendLive=message=>appendLiveBeforeNameNotification(normalizeNameNotification(message));
const appendLiveLegacyBeforeNameNotification=appendLiveLegacy;
appendLiveLegacy=message=>appendLiveLegacyBeforeNameNotification(normalizeNameNotification(message));

function activeOfficialThread(thread){return isActiveOfficialStatus(thread?.status)}
function threadRecordForWrite(threadId){if(sameThread(state.currentThread?.id,threadId))return state.currentThread;return state.threads.find(item=>sameThread(item?.id,threadId))||null}
canWebWrite=threadId=>{if(!controlWebWriteEnabled())return false;const id=threadId||state.currentThread?.id;if(sameThread(id,state.currentThread?.id)&&state.currentThread?.cwebHistoryPending)return false;return !(state.threadReadOnly&&sameThread(id,state.threadReadOnlyThreadId))};
const writeBlockMessageBeforeActiveOwner=writeBlockMessage;
writeBlockMessage=threadId=>{const message=writeBlockMessageBeforeActiveOwner(threadId);if(message)return message;const id=threadId||state.currentThread?.id;if(state.threadReadOnly&&sameThread(id,state.threadReadOnlyThreadId))return tr('threadBusyReadOnly');return ''};
const renderWriteControlsBeforeActiveOwner=renderWriteControls;
renderWriteControls=()=>{const result=renderWriteControlsBeforeActiveOwner(),web=controlWebWriteEnabled(),threadWrite=canWebWrite(state.currentThread?.id);for(const id of ['newThread','emptyNewThread']){const node=$(id);if(node)node.disabled=!web}for(const id of ['attachButton','send','interrupt','compactThread']){const node=$(id);if(!node)continue;if(id==='send'&&(node.dataset?.deliveryPending==='1'||state.composerSelectionPending||state.preparingSubmission||(state.pendingExternalEnqueue&&sameThread(state.pendingExternalEnqueue.threadId,state.currentThread?.id))||Boolean(state.submissionGate&&state.composerKey&&state.submissionGate.busy(state.composerKey()))))node.disabled=true;else node.disabled=!threadWrite}return result};
refreshReadOnlyThreadState=async()=>{const threadId=state.currentThread?.id;if(!threadId||!state.threadReadOnly||!sameThread(state.threadReadOnlyThreadId,threadId))return;const navigationGeneration=state.navigationGeneration,now=Date.now();if(state.readOnlyProbeBusy||now-(state.readOnlyProbeAt||0)<7000)return;state.readOnlyProbeBusy=true;state.readOnlyProbeAt=now;try{const result=await rpc('thread/read',{threadId:String(threadId),includeTurns:false}),thread=result?.thread||result,active=activeOfficialThread(thread);if(navigationGeneration!==state.navigationGeneration||!sameThread(state.currentThread?.id,threadId)||state.composerSelectionPending)return;state.currentThread={...state.currentThread,...thread,turns:state.currentThread.turns};state.officialThreadActive=active||Boolean(state.officialActiveTurnId);if(!active){state.officialActiveTurnId=null;state.officialThreadActive=false;state.threadReadOnly=false;state.threadReadOnlyThreadId='';forgetOfficialPlansForThread(threadId)}renderThreads();renderWriteControls();updateStatus()}catch(error){if(error?.status!==409&&error?.status!==503)console.warn('Read-only state probe failed',error)}finally{state.readOnlyProbeBusy=false}};
renderWriteControls();

/* Final activity boundary: official runtime activity is visible in every Web
 * view, while the local Web turn id remains the sole authority for steering,
 * context usage, and automatic writes. Explicit stopping has a separate target. */
function officialActivityMessageInfo(message){
  const info=classifyOfficialActivity(message,{currentThreadId:state.currentThread?.id,thread:state.currentThread});
  if(!info)return null;
  const {kind,turnId,threadId,status}=info;
  const applyThreadStatus=value=>{if(value===undefined||value===null||statusKey(state.currentThread.status)===statusKey(value))return;state.currentThread.status=value;const sidebar=state.threads.find(item=>sameThread(item?.id,state.currentThread.id));if(sidebar)sidebar.status=value;renderThreads()};
  const clearReadOnlyConflict=()=>{if(!localWebTurnActive()&&sameThread(state.threadReadOnlyThreadId,state.currentThread.id)){state.threadReadOnly=false;state.threadReadOnlyThreadId=''}};
  if(kind==='started'){const wasActive=Boolean(state.officialThreadActive||state.officialActiveTurnId);state.officialActiveTurnId=turnId;state.officialThreadActive=true;applyThreadStatus({type:'active',activeFlags:[]});return{started:true,changed:!wasActive,turnId,threadId}};
  if(kind==='plan'){const wasActive=Boolean(state.officialThreadActive||state.officialActiveTurnId);if(!state.officialActiveTurnId)state.officialActiveTurnId=turnId;state.officialThreadActive=true;applyThreadStatus({type:'active',activeFlags:[]});return{plan:true,changed:!wasActive,turnId,threadId}};
  if(kind==='activity'){const wasActive=Boolean(state.officialThreadActive||state.officialActiveTurnId);state.officialActiveTurnId=turnId;state.officialThreadActive=true;applyThreadStatus({type:'active',activeFlags:[]});return{activity:true,changed:!wasActive,turnId,threadId}};
  if(kind==='terminal'){if(!turnId||!state.officialActiveTurnId||turnId===String(state.officialActiveTurnId)){state.officialActiveTurnId=null;state.officialThreadActive=localWebTurnActive();if(!localWebTurnActive())applyThreadStatus({type:'idle'})}clearReadOnlyConflict();return{terminal:true,changed:true,turnId,threadId}};
  if(kind==='threadStatus'){applyThreadStatus(status);if(!info.active){state.officialActiveTurnId=null;state.officialThreadActive=localWebTurnActive();clearReadOnlyConflict()}else{const wasActive=Boolean(state.officialThreadActive||state.officialActiveTurnId);state.officialThreadActive=true;state.officialActiveTurnId=turnId||inferActiveTurnId({...state.currentThread,status})||null;return{threadStatus:true,changed:!wasActive,turnId,threadId}}return{threadStatus:true,changed:true,turnId,threadId}};
  return null;
}
function normalizeLocalActivityAfterOfficialMessage(){
  if(localWebTurnActive())return;
  const localId=localTurnForThread(state.currentThread);
  state.activeTurnId=localId;
}
const appendLiveAtOfficialActivityBoundary=appendLive;
function clearOfficialPlanFromLifecycle(message){const method=String(message?.method||''),params=message?.params||{},threadId=protocolThreadId(params),turnId=String(params.turnId||params.turn?.id||((!threadId||sameThread(threadId,state.currentThread?.id))?state.activeTurnId:'')||'');if(SEALED_TERMINAL_TURN_METHODS.has(method)){if(turnId)forgetOfficialPlan(turnId);else if(threadId)forgetOfficialPlansForThread(threadId);return}if(method==='thread/status/changed'){const status=params.status||params.state||params.thread?.status;if(status&&!isOfficialActiveStatus(status))forgetOfficialPlansForThread(threadId)}}
function cacheOfficialPlanNotification(message){if(String(message?.method||'')!=='turn/plan/updated')return;const params=message?.params||{},threadId=String(params.threadId||params.thread?.id||params.turn?.threadId||''),turnId=String(params.turnId||params.turn?.id||'');if(!threadId||!turnId)return;if(Array.isArray(params.plan)&&params.plan.length===0){state.officialPlanReplayByThread.delete(threadId);forgetOfficialPlan(turnId);return}if(Array.isArray(params.plan)){state.officialPlanReplayByThread.set(threadId,turnId);upsertOfficialPlan(turnId,{...params,threadId})}}
appendLive=message=>{clearOfficialPlanFromLifecycle(message);cacheOfficialPlanNotification(message);const info=officialActivityMessageInfo(message);const result=appendLiveAtOfficialActivityBoundary(message);if(info?.changed||info?.terminal||info?.threadStatus){normalizeLocalActivityAfterOfficialMessage();if(info.terminal)state.officialThreadActive=Boolean(state.officialActiveTurnId||localWebTurnActive());updateStatus()}return result};
const appendLiveLegacyAtOfficialActivityBoundary=appendLiveLegacy;
appendLiveLegacy=message=>{clearOfficialPlanFromLifecycle(message);cacheOfficialPlanNotification(message);const info=officialActivityMessageInfo(message);const result=appendLiveLegacyAtOfficialActivityBoundary(message);if(info?.changed||info?.terminal||info?.threadStatus){normalizeLocalActivityAfterOfficialMessage();if(info.terminal)state.officialThreadActive=Boolean(state.officialActiveTurnId||localWebTurnActive());updateStatus()}return result};
const updateStatusAtOfficialActivityBoundary=updateStatus;
updateStatus=()=>{const result=updateStatusAtOfficialActivityBoundary();if(!state.meta)return result;const localRunning=localWebTurnActive(),officialRunning=Boolean(localRunning||state.officialThreadActive||state.officialActiveTurnId),readOnly=state.threadReadOnly,webWritable=controlWebWriteEnabled(),ready=state.meta.status==='ready';const access=!webWritable?tr('webReadOnly'):readOnly?tr('threadReadOnly'):'';const status=[officialRunning?tr('workInProgress'):access||(ready?tr('ready'):tr('degraded'))];if(officialRunning&&access)status.push(access);if(localRunning&&state.compacting)status.push(tr('contextCompacting'));else if(localRunning&&state.queuedDirections)status.push(String(state.queuedDirections)+' '+tr('workQueued'));setHeaderStatus(status.filter(Boolean).join(' · '));$('workingDot').classList.toggle('hidden',!officialRunning);$('interrupt').classList.toggle('hidden',!currentInterruptTarget());$('interrupt').disabled=Boolean(state.interruptPending);const mode=$('composerMode');if(mode){mode.textContent=localRunning?tr('steerLabel'):'';mode.classList.toggle('hidden',!localRunning)}const hint=$('composerHint');if(hint)hint.textContent=localRunning?tr('steerHint'):tr('sendHint');const send=$('send');if(send)send.setAttribute('aria-label',localRunning?tr('steerLabel'):tr('send'));renderOfficialPlanDock();return result};

/* Final delivery/retention boundary. A browser can lose the HTTP response
 * after the official App Server has accepted turn/start. Keep that outcome
 * explicitly unknown, reconcile through the official paged turn list, and
 * never invite a second send while the first one is unresolved. The same
 * boundary keeps live item records available when a terminal event replaces a
 * summary Turn with its final representation. */
Object.assign(T.zh,{sendConfirming:'正在确认消息是否已提交，请勿重复发送…',sendMayHaveSucceeded:'网络中断，但消息可能已经提交；正在向官方核对，请勿重复发送。',sendConfirmed:'消息已提交',sendRetryable:'暂未确认消息状态；请刷新会话确认后再重试。',sendPendingShort:'正在确认发送…',sendUnknownShort:'消息状态未确认'});
Object.assign(T.en,{sendConfirming:'Confirming whether the message was submitted; do not send it again…',sendMayHaveSucceeded:'The network was interrupted, but the message may have been submitted. Checking with the official runtime; do not resend.',sendConfirmed:'Message submitted',sendRetryable:'The message state is still unconfirmed. Refresh the thread before trying again.',sendPendingShort:'Confirming send…',sendUnknownShort:'Message state unconfirmed'});
const DELIVERY_STORAGE_KEY='cweb_pending_submission_v1',DELIVERY_RECONCILE_AFTER_MS=1_500,DELIVERY_CONFIRM_TIMEOUT_MS=180_000,DELIVERY_STALE_AFTER_MS=10*60_000;
Object.assign(state,{delivery:state.delivery||null,pendingSubmission:state.pendingSubmission||null,deliveryReconcileTimer:state.deliveryReconcileTimer||null,deliveryReconcileInFlight:Boolean(state.deliveryReconcileInFlight),deliveryReconcileStartedAt:Number(state.deliveryReconcileStartedAt||0),deliveryLastNoticeAt:Number(state.deliveryLastNoticeAt||0),turnClockTimer:state.turnClockTimer||null,turnClockTurnId:String(state.turnClockTurnId||''),liveItemRecords:state.liveItemRecords||new Map(),liveTurnItems:state.liveTurnItems||new Map()});

function makeClientUserMessageId(){const suffix=globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`;return`web-${suffix}`}
function deliveryRecord(attempt,status='confirming'){return{threadId:String(attempt?.threadId||''),scopeKey:String(attempt?.scopeKey||state.preparingSubmission?.scopeKey||(attempt?.threadId?composerKey(attempt.threadId):'')),clientUserMessageId:String(attempt?.clientUserMessageId||''),sentAt:Number(attempt?.sentAt||Date.now()),text:String(attempt?.text||''),attachmentsCount:Number(attempt?.attachmentsCount||0),attachmentIds:(attempt?.attachments?.length?attempt.attachments.map(item=>String(item.uploadId||item.id||'')):(Array.isArray(attempt?.attachmentIds)?attempt.attachmentIds.map(String):[])).filter(Boolean),knownTurnIds:[...(attempt?.knownTurnIds||[])].map(String).filter(Boolean).slice(-64),composerEpoch:attempt?.composerEpoch||state.preparingSubmission?.composerEpoch||'',composerRevision:attempt?.composerRevision??state.preparingSubmission?.composerRevision??0,method:attempt?.method||'turn/start',expectedTurnId:String(attempt?.expectedTurnId||''),status}}
function persistPendingSubmission(attempt,status='confirming'){const record=deliveryRecord(attempt,status);if(!record.threadId||!record.clientUserMessageId)return;try{localStorage.setItem(submissionStorageKey(scopedStorageKey(DELIVERY_STORAGE_KEY),record.threadId),JSON.stringify(record))}catch{/* optional browser storage */}}
function readPendingSubmission(threadId=state.currentThread?.id){try{const base=scopedStorageKey(DELIVERY_STORAGE_KEY),key=submissionStorageKey(base,threadId),raw=localStorage.getItem(key)||localStorage.getItem(base),value=JSON.parse(raw||'null');if(!value||!value.threadId||!value.clientUserMessageId||!Number.isFinite(Number(value.sentAt))||threadId&&String(value.threadId)!==String(threadId))return null;if(Date.now()-Number(value.sentAt)>DELIVERY_STALE_AFTER_MS||(value.status==='preparing'&&value.composerEpoch!==composerEpoch&&state.preparingSubmission?.clientUserMessageId!==value.clientUserMessageId)){localStorage.removeItem(key);return null}return value}catch{return null}}
function forgetPendingSubmissionStorage(threadId=state.pendingSubmission?.threadId||state.delivery?.threadId||state.currentThread?.id,clientUserMessageId=''){try{const base=scopedStorageKey(DELIVERY_STORAGE_KEY),key=submissionStorageKey(base,threadId),stored=JSON.parse(localStorage.getItem(key)||'null');if(!clientUserMessageId||!stored||stored.clientUserMessageId===clientUserMessageId)localStorage.removeItem(key);const legacy=JSON.parse(localStorage.getItem(base)||'null');if(legacy&&String(legacy.threadId)===String(threadId)&&(!clientUserMessageId||legacy.clientUserMessageId===clientUserMessageId))localStorage.removeItem(base)}catch{/* optional browser storage */}}
function deliveryComposerMatches(attempt){if(!attempt||!$('prompt')||$('prompt').value.trim()!==String(attempt.text||'').trim()||state.attachments.length!==Number(attempt.attachmentsCount||0))return false;const ids=attempt.attachmentIds||(attempt.attachments||[]).map(item=>String(item.uploadId||item.id||''));return state.attachments.length===0||ids.length===state.attachments.length&&ids.every((id,index)=>id===String(state.attachments[index].uploadId||state.attachments[index].id||''))}
function renderDeliveryState(){const node=$('deliveryStatus'),delivery=state.delivery,currentThreadId=String(state.currentThread?.id||''),visible=Boolean(delivery&&(!currentThreadId||sameThread(delivery.threadId,currentThreadId))),key=visible?String(delivery?.status||''):'',pending=['preparing','sending','confirming','unknown'].includes(key),globalPending=Boolean((state.pendingSubmission&&sameThread(state.pendingSubmission.threadId,currentThreadId)&&['preparing','sending','confirming','unknown'].includes(state.pendingSubmission.status))||(state.delivery&&sameThread(state.delivery.threadId,currentThreadId)&&['preparing','sending','confirming','unknown'].includes(state.delivery.status)));if(node){node.className=`delivery-status ${pending?'pending':key==='retryable'?'retryable':''}${visible?'':' hidden'}`;node.textContent=key==='preparing'?(state.lang==='zh'?'准备发送…':'Preparing message…'):key==='retryable'?tr('sendRetryable'):key==='unknown'?tr('sendUnknownShort'):key==='sending'?(tr('sendPendingShort')):key==='confirming'?tr('sendPendingShort'):'';node.setAttribute('aria-hidden',String(!visible))}const send=$('send');if(send){if(globalPending){send.disabled=true;send.dataset.deliveryPending='1'}else if(send.dataset.deliveryPending==='1'){delete send.dataset.deliveryPending;send.disabled=!canWebWrite(state.currentThread?.id)}}const composer=$('prompt');if(composer){if(globalPending)composer.dataset.delivery='pending';else delete composer.dataset.delivery}}
function removeOptimisticUser(attempt){const node=attempt?.optimisticNode;if(!node)return;const block=node.closest('.turn-block');node.remove();attempt.optimisticNode=null;if(block?.dataset.pendingTurn==='1'&&!block.querySelector('.item'))block.remove()}
function markOptimisticUserConfirmed(attempt){const node=attempt?.optimisticNode;if(node){node.classList.remove('pending');node.removeAttribute('data-delivery-pending');attempt.optimisticNode=null}}
function restoreComposerFromAttempt(attempt){if(attempt?.threadId&&state.currentThread?.id&&String(state.currentThread.id)!==String(attempt.threadId))return;const composer=$('prompt');if(!composer||composer.value.trim()||state.attachments.length)return;composer.value=String(attempt?.text||'');if(Array.isArray(attempt?.attachments))state.attachments=attempt.attachments.map(ensureAttachmentPreview);renderAttachments();resizePrompt()}
function schedulePendingReconciliation(attempt,delay=DELIVERY_RECONCILE_AFTER_MS){if(!attempt||state.pendingSubmission!==attempt)return;window.clearTimeout(state.deliveryReconcileTimer);state.deliveryReconcileTimer=window.setTimeout(()=>{state.deliveryReconcileTimer=null;void reconcilePendingSubmission(attempt)},Math.max(0,delay))}
function markDeliveryRetryable(attempt){if(!attempt)return;removeOptimisticUser(attempt);attempt.status='retryable';if(attempt.timer)window.clearTimeout(attempt.timer);if(state.webTurnStartAttempts.get(String(attempt.threadId))===attempt)state.webTurnStartAttempts.delete(String(attempt.threadId));if(state.pendingSubmission===attempt)state.pendingSubmission=null;persistPendingSubmission(attempt,'retryable');if(!attempt.preserveComposer)restoreComposerFromAttempt(attempt);state.delivery={status:'retryable',threadId:attempt.threadId,clientUserMessageId:attempt.clientUserMessageId,text:attempt.text,attachmentsCount:attempt.attachmentsCount,method:attempt.method||'turn/start',expectedTurnId:attempt.expectedTurnId||''};renderDeliveryState();if(Date.now()-state.deliveryLastNoticeAt>5_000){state.deliveryLastNoticeAt=Date.now();toast(tr('sendRetryable'),'warning')}}
function clearPendingSubmission(attempt=null){const current=state.pendingSubmission;if(attempt)forgetPendingSubmissionStorage(attempt.threadId,attempt.clientUserMessageId);if(attempt&&current&&current!==attempt&&String(current.clientUserMessageId||'')!==String(attempt.clientUserMessageId||''))return false;const target=current||attempt;if(target?.timer)window.clearTimeout(target.timer);if(state.deliveryReconcileTimer){window.clearTimeout(state.deliveryReconcileTimer);state.deliveryReconcileTimer=null}if(target&&state.webTurnStartAttempts.get(String(target.threadId))===target)state.webTurnStartAttempts.delete(String(target.threadId));state.pendingSubmission=null;if(!attempt||!state.delivery||state.delivery.clientUserMessageId===attempt.clientUserMessageId)state.delivery=null;forgetPendingSubmissionStorage(target?.threadId,target?.clientUserMessageId);renderDeliveryState();return true}
function confirmWebSubmission(attempt,turnId=''){if(!attempt)return false;const id=String(turnId||attempt.turnId||''),clearInput=!attempt.preserveComposer&&sameThread(state.currentThread?.id,attempt.threadId)&&deliveryComposerMatches(attempt)&&deliveryDraftUnedited(attempt);attempt.status='confirmed';if(id)attempt.turnId=id;markOptimisticUserConfirmed(attempt);forgetPendingSubmissionStorage(attempt.threadId,attempt.clientUserMessageId);const scopeKey=attempt.scopeKey||(attempt.threadId?composerKey(attempt.threadId):'');if(!attempt.preserveComposer&&scopeKey&&typeof composerDrafts!=='undefined'){if(deliveryDraftUnedited(attempt)&&composerDrafts.read(scopeKey).trim()===String(attempt.text||'').trim())composerDrafts.clear(scopeKey);const submitted=attempt.attachments?.length?attempt.attachments:(Array.isArray(attempt.attachmentIds)?attempt.attachmentIds:[]),clearAll=!submitted.length&&Boolean(attempt.attachmentsCount)&&deliveryDraftUnedited(attempt);if(submitted.length||clearAll){composerDrafts.removeAttachments(scopeKey,submitted,{clearAll});const keys=new Set(submitted.flatMap(item=>typeof item==='string'?[item]:[item?.id,item?.uploadId,item?.remotePath]).filter(Boolean).map(String));const drop=item=>clearAll||[item?.id,item?.uploadId,item?.remotePath].some(v=>v&&keys.has(String(v)));if(typeof attachmentDrafts!=='undefined'&&attachmentDrafts.has(scopeKey)){const kept=(attachmentDrafts.get(scopeKey)||[]).filter(item=>!drop(item));if(kept.length)attachmentDrafts.set(scopeKey,kept);else attachmentDrafts.delete(scopeKey)}if(composerKey()===scopeKey&&Array.isArray(state.attachments)&&state.attachments.some(drop)){state.attachments=state.attachments.filter(item=>!drop(item));renderAttachments()}}}if(state.pendingSubmission===attempt||String(state.pendingSubmission?.clientUserMessageId||'')===String(attempt.clientUserMessageId||'')){if(clearInput)clearComposer();clearPendingSubmission(attempt)}else if(!state.pendingSubmission&&state.delivery?.clientUserMessageId===attempt.clientUserMessageId){state.delivery=null;renderDeliveryState()}return true}
function isUncertainSendError(error){const code=String(error?.code||'').toUpperCase();if(['THREAD_READ_ONLY','CODEX_CLIENT_BUSY','OFFICIAL_METHOD_NOT_FOUND','THREAD_ARCHIVED','EXTERNAL_CONTEXT_UNAVAILABLE','EXTERNAL_HISTORY_UNAVAILABLE','EXTERNAL_AGENT_BUSY','CONTEXT_COMPACTION_BUSY','COLLECTION_BUSY','CODEX_LAZY_ATTACH_FAILED','EXTERNAL_ENGINE_DISABLED','CODEX_ENGINE_DISABLED','COMPANION_TOPIC_REQUIRED','EXTERNAL_REVIEW_UNSUPPORTED','SERVICE_SHUTTING_DOWN'].includes(code))return false;if(code==='CODEX_RPC_ERROR'&&/\b(?:session|thread)\s+[\w-]+\s+is archived\b/i.test(String(error?.body?.rpc?.message||error?.message||'')))return false;const status=Number(error?.status);if(Number.isFinite(status)){if(status>=500||[408,425,429].includes(status))return true;return false}return error?.name==='TypeError'||/network|fetch|failed to fetch|connection|timeout|aborted|disconnected|closed/i.test(String(error?.message||''))||!error}

const beginWebTurnStartBeforeDeliveryBoundary=beginWebTurnStart;
beginWebTurnStart=(threadId,meta={})=>{const key=String(threadId||'');if(!key)return null;const previous=state.webTurnStartAttempts.get(key);if(previous?.timer)window.clearTimeout(previous.timer);const scopeKey=String(meta.scopeKey||state.preparingSubmission?.scopeKey||composerKey(key)),attachments=Array.isArray(meta.attachments)?meta.attachments.slice():[];const attempt={threadId:key,scopeKey,turnId:'',responseReceived:false,startedIds:new Set(),timer:null,status:'preparing',clientUserMessageId:String(meta.clientUserMessageId||makeClientUserMessageId()),sentAt:Number(meta.sentAt||Date.now()),text:String(meta.text||''),attachmentsCount:Number(meta.attachmentsCount||0),attachments,attachmentIds:attachments.map(item=>String(item.uploadId||item.id||'')).filter(Boolean),preserveComposer:Boolean(meta.preserveComposer),composerEpoch:meta.composerEpoch||state.preparingSubmission?.composerEpoch||composerEpoch,composerRevision:meta.composerRevision??state.preparingSubmission?.composerRevision??(composerRevisions.get(scopeKey)||0),knownTurnIds:new Set((state.currentThread?.turns||[]).map(turn=>String(turn?.id||''))),optimisticNode:null};state.webTurnStartAttempts.set(key,attempt);state.pendingSubmission=attempt;state.delivery={status:'preparing',threadId:key,clientUserMessageId:attempt.clientUserMessageId};persistPendingSubmission(attempt,'preparing');renderDeliveryState();return attempt};
function dispatchWebTurnStart(attempt,model){
  if(!attempt||attempt.status!=='preparing')return;
  attempt.status='sending';attempt.sentAt=Date.now();
  attempt.timer=window.setTimeout(()=>{if(state.webTurnStartAttempts.get(attempt.threadId)===attempt&&['sending','confirming','unknown'].includes(attempt.status))markWebTurnStartUnknown(attempt,new Error('turn/start response timeout'))},turnStartTimeoutMs(attempt.threadId,model));
  state.delivery={status:'sending',threadId:attempt.threadId,clientUserMessageId:attempt.clientUserMessageId};
  persistPendingSubmission(attempt,'confirming');renderDeliveryState();
}
const clearWebTurnStartAttemptBeforeDeliveryBoundary=clearWebTurnStartAttempt;
clearWebTurnStartAttempt=(threadId,turnId='')=>{const key=String(threadId||''),attempt=state.webTurnStartAttempts.get(key);if(!attempt)return;if(turnId&&attempt.turnId&&String(attempt.turnId)!==String(turnId))return;if(attempt.timer)window.clearTimeout(attempt.timer);state.webTurnStartAttempts.delete(key)};
const promoteWebTurnBeforeDeliveryBoundary=promoteWebTurn;
promoteWebTurn=(attempt,turnId)=>{const id=String(turnId||'');if(!attempt||!id)return false;attempt.turnId=id;attempt.status='confirmed';if(attempt.timer)window.clearTimeout(attempt.timer);if(!sameThread(state.currentThread?.id,attempt.threadId)||[state.officialActiveTurnId,state.activeTurnId].some(active=>active&&String(active)!==id))return confirmWebSubmission(attempt,id);rememberLocalTurn(attempt.threadId,id);state.threadReadOnly=false;state.threadReadOnlyThreadId='';state.activeTurnId=id;adoptPendingTurnBlock(id);confirmWebSubmission(attempt,id);updateStatus();return true};
const maybePromoteWebTurnBeforeDeliveryBoundary=maybePromoteWebTurn;
maybePromoteWebTurn=attempt=>{if(!attempt)return false;const id=attempt.turnId||([...attempt.startedIds].length===1?[...attempt.startedIds][0]:'');return id?promoteWebTurn(attempt,id):false};
const noteWebTurnStartResultBeforeDeliveryBoundary=noteWebTurnStartResult;
noteWebTurnStartResult=(threadId,turnId)=>{const attempt=state.webTurnStartAttempts.get(String(threadId||''));if(!attempt)return;attempt.responseReceived=true;attempt.turnId=String(turnId||'');if(attempt.turnId)promoteWebTurn(attempt,attempt.turnId);else maybePromoteWebTurn(attempt)};
function markWebTurnStartUnknown(attempt,error=null){if(!attempt||attempt.status==='confirmed')return;if(attempt.timer){window.clearTimeout(attempt.timer);attempt.timer=null}attempt.status='unknown';persistPendingSubmission(attempt,'confirming');if(state.pendingSubmission&&state.pendingSubmission!==attempt&&state.pendingSubmission.clientUserMessageId!==attempt.clientUserMessageId)return;state.pendingSubmission=attempt;state.delivery={status:'confirming',threadId:attempt.threadId,clientUserMessageId:attempt.clientUserMessageId,error:String(error?.message||'')};renderDeliveryState();if(Date.now()-state.deliveryLastNoticeAt>5_000){state.deliveryLastNoticeAt=Date.now();toast(tr('sendMayHaveSucceeded'),'warning')}if(attempt.method==='turn/steer'||!maybePromoteWebTurn(attempt))schedulePendingReconciliation(attempt,0)}

function turnTimestamp(turn){for(const key of ['startedAt','createdAt','updatedAt','lastActivityAt','completedAt']){const value=epochMs(turn?.[key]);if(value!==null)return value}return null}
function turnIsActiveForDelivery(turn){return Boolean(turn&&isOfficialActiveStatus(turn?.status))}
function findPendingSubmissionTurn(page,attempt){if(attempt?.method==='turn/steer')return null;const rows=historyPageRows(page).filter(turn=>turn&&turn.id),known=attempt.knownTurnIds||new Set(),want=String(attempt?.clientUserMessageId||''),clientIds=turn=>{const ids=[];for(const value of [turn?.clientUserMessageId,turn?.client_user_message_id,turn?.userMessageId,turn?.user_message_id])if(value)ids.push(String(value));for(const receipt of Array.isArray(turn?.cwebSubmittedInputs)?turn.cwebSubmittedInputs:[])if(receipt?.clientUserMessageId)ids.push(String(receipt.clientUserMessageId));for(const item of Array.isArray(turn?.items)?turn.items:[])if(item?.type==='userMessage')for(const value of [item?.clientId,item?.clientUserMessageId,item?.client_user_message_id])if(value)ids.push(String(value));return ids},exact=want?rows.filter(turn=>clientIds(turn).includes(want)):[];if(exact.length)return exact.sort((a,b)=>(turnTimestamp(b)||0)-(turnTimestamp(a)||0))[0];const fresh=rows.filter(turn=>!known.has(String(turn.id))&&(!want||!clientIds(turn).some(id=>id!==want)));if(!fresh.length)return null;const recent=fresh.filter(turn=>{const timestamp=turnTimestamp(turn);return timestamp!==null&&timestamp>=attempt.sentAt-15_000});return recent.length===1?recent[0]:null}
async function reconcilePendingSubmission(attempt=state.pendingSubmission){if(!attempt||attempt.status==='preparing'||state.pendingSubmission!==attempt||state.deliveryReconcileInFlight)return;if(!state.currentThread?.id||String(state.currentThread.id)!==String(attempt.threadId)){return}if(Date.now()-attempt.sentAt>DELIVERY_CONFIRM_TIMEOUT_MS){markDeliveryRetryable(attempt);return}if(!hasRequest('thread/turns/list')){schedulePendingReconciliation(attempt,5_000);return}const serial=state.threadSelectionSerial;state.deliveryReconcileInFlight=true;state.deliveryReconcileStartedAt=state.deliveryReconcileStartedAt||Date.now();try{const page=await rpc('thread/turns/list',{threadId:attempt.threadId,limit:10,sortDirection:'desc',itemsView:'notLoaded'});if(state.pendingSubmission!==attempt)return;const stillViewing=serial===state.threadSelectionSerial&&sameThread(state.currentThread?.id,attempt.threadId);const turn=findPendingSubmissionTurn(page,attempt);if(turn){const id=String(turn.id);attempt.startedIds.add(id);if(!stillViewing||[state.officialActiveTurnId,state.activeTurnId].some(active=>active&&String(active)!==id)){confirmWebSubmission(attempt,id);return}mergeCompletedTurn(attempt.threadId,mergeLiveItemsIntoTurn(attempt.threadId,turn));if(turnIsActiveForDelivery(turn)){promoteWebTurn(attempt,id)}else{adoptPendingTurnBlock(id);observeTurnCompleted(attempt.threadId,id,turn);confirmWebSubmission(attempt,id);state.activeTurnId=null;state.officialActiveTurnId=null;state.officialThreadActive=false;state.currentThread.status='idle';forgetOfficialPlan(id);sealedReplaceTurnBlock(sealedHistoryTurn(attempt.threadId,id)||mergeLiveItemsIntoTurn(attempt.threadId,turn),{preserveOptimistic:true});if(!state.fullHistoryMode)void sealedHydrateQuickHistory(state.currentThread);renderThreads();updateStatus()}return}if(!stillViewing)return;attempt.reconcilePolls=(attempt.reconcilePolls||0)+1;const activeAny=historyPageRows(page).some(turnIsActiveForDelivery);if(!activeAny&&!state.preparingSubmission&&((attempt.restoredFromStorage&&attempt.reconcilePolls>=1)||(attempt.reconcilePolls>=2&&Date.now()-Number(attempt.sentAt||0)>4_500))){markDeliveryRetryable(attempt);return}}catch(error){if(error?.status!==409&&error?.status!==503)console.warn('Pending send reconciliation failed',error?.message||error)}finally{state.deliveryReconcileInFlight=false;const pending=state.pendingSubmission;if(pending&&sameThread(state.currentThread?.id,pending.threadId)&&(pending!==attempt||serial!==state.threadSelectionSerial))schedulePendingReconciliation(pending,0)}if(state.pendingSubmission===attempt&&sameThread(state.currentThread?.id,attempt.threadId))schedulePendingReconciliation(attempt,DELIVERY_RECONCILE_AFTER_MS)}
function restorePendingSubmissionForThread(threadId){const key=String(threadId||'');if(!key)return;const stored=readPendingSubmission(key);if(!stored||String(stored.threadId)!==key)return;if(stored.method!=='turn/steer'&&sameThread(state.currentThread?.id,key)&&(state.currentThread?.turns||[]).some(t=>[t?.clientUserMessageId,t?.client_user_message_id,t?.userMessageId,t?.user_message_id].some(v=>v&&String(v)===String(stored.clientUserMessageId))||(Array.isArray(t?.cwebSubmittedInputs)&&t.cwebSubmittedInputs.some(r=>r?.clientUserMessageId&&String(r.clientUserMessageId)===String(stored.clientUserMessageId)))||(t?.items||[]).some(it=>it?.type==='userMessage'&&[it?.id,it?.clientId,it?.clientUserMessageId,it?.client_user_message_id].some(v=>v&&String(v)===String(stored.clientUserMessageId))))){const clearText=deliveryDraftUnedited(stored)&&$('prompt')&&$('prompt').value.trim()===String(stored.text||'').trim();confirmWebSubmission(stored);if(clearText){$('prompt').value='';resizePrompt()}return}if(stored.status==='retryable'){state.delivery={...stored};if(sameThread(state.currentThread?.id,key))restoreComposerFromAttempt(stored);renderDeliveryState();return}if(state.pendingSubmission?.clientUserMessageId===stored.clientUserMessageId){state.webTurnStartAttempts.set(key,state.pendingSubmission);schedulePendingReconciliation(state.pendingSubmission,0);return}const persistedIds=Array.isArray(stored.knownTurnIds)?stored.knownTurnIds.map(String).filter(Boolean):[],attempt={...stored,threadId:key,status:'unknown',turnId:'',responseReceived:false,startedIds:new Set(),knownTurnIds:new Set(Array.isArray(stored.knownTurnIds)?persistedIds:(state.currentThread?.turns||[]).map(turn=>String(turn?.id||''))),restoredFromStorage:true,reconcilePolls:0,optimisticNode:null,timer:null,attachmentsCount:Number(stored.attachmentsCount||0),sentAt:Number(stored.sentAt||Date.now()),attachments:[]};state.pendingSubmission=attempt;state.webTurnStartAttempts.set(key,attempt);state.delivery={status:'confirming',threadId:key,clientUserMessageId:attempt.clientUserMessageId};renderDeliveryState();schedulePendingReconciliation(attempt,0)}
function restorePersistedSubmission(){const stored=readPendingSubmission();if(stored)restorePendingSubmissionForThread(stored.threadId)}
const afterLoginBeforeDeliveryRecovery=afterLogin;
afterLogin=async()=>{const result=await afterLoginBeforeDeliveryRecovery();restorePersistedSubmission();renderDeliveryState();return result};

function liveTurnKey(threadId,turnId){return`${String(threadId||'')}:${String(turnId||'')}`}
function captureLiveTurnSnapshot(threadId){const prefix=`${String(threadId||'')}:`,snapshot=new Map();for(const [key,items]of state.liveTurnItems||[])if(key.startsWith(prefix))snapshot.set(key,new Map(items));return snapshot}
function reconcileLiveTurnSnapshot(threadId,turns,snapshot){
  for(const turn of turns||[]){
    const key=liveTurnKey(threadId,turn?.id),before=snapshot.get(key),live=state.liveTurnItems?.get(key);
    if(!before||!live)continue;
    const rows=turn.items||[],covered=new Set(rows.map(item=>String(item?.id||'')));
    // Native history omits some live tools. Keep their message anchors in
    // the stream until the page covers the whole sequence. Otherwise a
    // second render or a return to this thread moves old work to the tail.
    if(!sealedHistorySummaryTurn(turn)){
      const aliases=turnItemAliases(rows,[...before.values()]);
      if([...before.keys()].every(id=>covered.has(id)||aliases.has(id))){
        for(const id of aliases.keys())covered.add(id);
      }
    }
    for(const id of covered){
      const old=before.get(id);
      if(!old||live.get(id)!==old)continue;
      live.delete(id);
      if(state.liveItemRecords?.get(id)===old)state.liveItemRecords.delete(id);
    }
    if(!live.size)state.liveTurnItems.delete(key);
  }
}
function rememberLiveTurnItem(threadId,turnId,item){const threadKey=String(threadId||state.currentThread?.id||''),turnKey=String(turnId||item?.turnId||'');if(!threadKey||!turnKey||!item?.id)return;const key=liveTurnKey(threadKey,turnKey),id=String(item.id),previous=state.liveItemRecords.get(id)||{},record={...(item.type==='reasoning'?mergeReasoningItem(previous,item):{...previous,...item}),threadId:threadKey,turnId:turnKey};state.liveItemRecords.set(id,record);const items=state.liveTurnItems.get(key)||new Map();items.set(id,record);state.liveTurnItems.set(key,items);while(state.liveTurnItems.size>96){const oldest=state.liveTurnItems.keys().next().value,evicted=state.liveTurnItems.get(oldest);if(evicted)for(const eid of evicted.keys())state.liveItemRecords.delete(eid);state.liveTurnItems.delete(oldest)}}
function captureLiveItemDelta(message){const p=message?.params||{},id=String(p.itemId||p.item?.id||'');if(!id)return;const prior=state.liveItemRecords.get(id);if(!prior)return;const delta=p.delta??p.textDelta??p.outputDelta??p.message??'';if(delta===undefined||delta===null)return;const method=String(message?.method||'');const record=prior.type==='reasoning'?appendReasoningDelta(prior,delta,p):{...prior};if(/agentMessage\/delta|textDelta/.test(method)&&typeof record.text==='string')record.text+=String(delta);if(/outputDelta|commandExecution/.test(method)){const key=typeof record.aggregatedOutput==='string'?'aggregatedOutput':typeof record.output==='string'?'output':'aggregatedOutput';record[key]=`${record[key]||''}${String(delta)}`}state.liveItemRecords.set(id,record);const key=liveTurnKey(record.threadId,record.turnId),items=state.liveTurnItems.get(key);if(items)items.set(id,record)}
function mergeLiveItemsIntoTurn(threadId,turn){const id=String(turn?.id||'');if(!id)return turn;const current=String(state.currentThread?.id||'')===String(threadId||'')?state.currentThread?.turns?.find(value=>String(value?.id||'')===id):null;if(current!==turn&&String(current?.itemsView||'').toLowerCase()==='full'&&sealedHistorySummaryTurn(turn))turn={...mergePreservedTurn(current,turn),itemsView:turn.itemsView};const items=[...(state.liveTurnItems.get(liveTurnKey(threadId,id))?.values()||[])];if(!items.length)return turn;const terminal=Boolean(turn?.completedAt||turn?.error||SEALED_TERMINAL_TURN_STATUSES.has(statusKey(turn?.status))),existing=Array.isArray(turn.items)?turn.items:[],completePrefix=String(current?.itemsView||'').toLowerCase()==='full'||String(turn.itemsView||'').toLowerCase()==='full',merged=mergeTurnItems(existing,items,{liveOverlay:true,appendUnseen:completePrefix&&!terminal,unanchoredBeforeId:terminal?existing.findLast(item=>item.type==='agentMessage')?.id||'':''}),result=merged.length?{...turn,items:merged,itemsView:sealedHistorySummaryTurn(turn)?'summary':'full'}:turn;return result}
// The final notification can arrive after the history response has painted
// both a partial stream and its numbered replay. Reconcile this turn once
// the complete text is known, using the same one-to-one match as hydration.
function reconcileCompletedStreamMessage(threadId,turnId,item){
  if(item?.type!=='agentMessage'||!item.id||!item.text||!sameThread(state.currentThread?.id,threadId))return;
  const turn=sealedHistoryTurn(threadId,turnId);
  if(!turn?.items?.some(row=>row.id===item.id)||!turn.items.some(row=>row.id!==item.id&&row.type===item.type&&row.text===item.text))return;
  const updated=mergeLiveItemsIntoTurn(threadId,turn);
  if(updated.items.some(row=>row.id===item.id))return;
  turn.items=updated.items;
  sealedReplaceTurnBlock(turn,{preserveOptimistic:true});
}
function forgetLiveTurnItems(threadId,turnId){const key=liveTurnKey(threadId,turnId),items=state.liveTurnItems.get(key);if(items)for(const id of items.keys())state.liveItemRecords.delete(id);state.liveTurnItems.delete(key)}

function pendingTurnStartMatches(message,attempt,turnId){const id=String(turnId||''),params=message?.params||{},turn=params?.turn&&typeof params.turn==='object'?params.turn:params,values=[params.clientUserMessageId,params.client_user_message_id,params.userMessageId,params.user_message_id,turn?.clientUserMessageId,turn?.client_user_message_id,turn?.userMessageId,turn?.user_message_id].filter(value=>value!==undefined&&value!==null);if(String(attempt?.turnId||'')===id)return true;if(!values.length)return false;return values.some(value=>String(value)===String(attempt?.clientUserMessageId||''))}
const trackLocalTurnLifecycleBeforeDeliveryBoundary=trackLocalTurnLifecycle;
trackLocalTurnLifecycle=message=>{const method=String(message?.method||''),params=message?.params||{},threadId=protocolThreadId(params),turnId=protocolTurnId(params),attempt=state.webTurnStartAttempts.get(String(threadId||''));if((method==='turn/started'||method==='turn/completed')&&attempt&&turnId&&pendingTurnStartMatches(message,attempt,turnId)){if(method==='turn/started'){attempt.startedIds.add(String(turnId));promoteWebTurn(attempt,String(turnId))}else confirmWebSubmission(attempt,String(turnId))}const result=trackLocalTurnLifecycleBeforeDeliveryBoundary(message);if(method==='turn/started'||method==='turn/completed')renderLiveTurnClock();return result};
const sealedSettleLocalTurnBeforeRetention=sealedSettleLocalTurn;
sealedSettleLocalTurn=(threadId,turn)=>{
  // A terminal notification plus live tool events is still a partial snapshot.
  // Merge loaded history before enrichment, and never infer completeness from
  // the presence of a tool: doing so erases the prompt and previously read work.
  const current=sameThread(state.currentThread?.id,threadId)?sealedHistoryTurn(threadId,turn?.id):null;
  const enriched=mergeLiveItemsIntoTurn(threadId,mergePreservedTurn(current,turn));
  const result=sealedSettleLocalTurnBeforeRetention(threadId,enriched);
  if(result){
    // The final answer may only appear in the next authoritative snapshot.
    // Keep the loaded items on screen, but do not cache them as final history.
    sealedInvalidateTurnItemCache(threadId,enriched?.id);
    forgetLiveTurnItems(threadId,enriched?.id);
  }
  return result;
};
const sealedReplaceTurnBlockBeforeRetention=sealedReplaceTurnBlock;
sealedReplaceTurnBlock=(turn,options={})=>sealedReplaceTurnBlockBeforeRetention(mergeLiveItemsIntoTurn(state.currentThread?.id,turn),options);
const renderTurnBlockBeforeRetention=renderTurnBlock;
renderTurnBlock=turn=>{
  const enriched=mergeLiveItemsIntoTurn(state.currentThread?.id,turn),block=renderTurnBlockBeforeRetention(enriched);
  const echoed=new Set((enriched?.items||[]).filter(item=>item.type==='userMessage').map(item=>String(item.clientId||item.clientUserMessageId||item.client_user_message_id||'')));
  for(const receipt of enriched?.cwebSubmittedInputs||[]){
    const id=String(receipt.clientUserMessageId||'');if(!id||echoed.has(id))continue;
    const item={type:'userMessage',id:`cweb-submitted:${id}`,content:receipt.input},node=renderUser(item);
    node.dataset.optimisticUser='1';node.dataset.clientUserMessageId=id;node.dataset.optimisticText=String(userContent(item).text||'');
    node.dataset.optimisticMode=receipt.method==='turn/steer'?'steer':'start';
    insertPreservedUserMessage(block,node,{first:receipt.method!=='turn/steer'});
  }
  return block;
};
function timelineNodeItemId(node,last=false){const direct=String(node?.dataset?.itemId||'');if(direct)return direct;const ids=[...Array.from(node?.querySelectorAll?.('.item[data-item-id]')||[],item=>String(item.dataset.itemId)),...(node?._pendingItems||[]).map(item=>String(item?.id||''))].filter(Boolean);return(last?ids.at(-1):ids[0])||''}
function optimisticUserPlacement(node){
  if(node?.dataset?.optimisticMode!=='steer'&&!node?.classList?.contains?.('steering-message'))return{first:true};
  let beforeId='',afterId='';for(let sibling=node.nextElementSibling;sibling&&!beforeId;sibling=sibling.nextElementSibling)beforeId=timelineNodeItemId(sibling);for(let sibling=node.previousElementSibling;sibling&&!afterId;sibling=sibling.previousElementSibling)afterId=timelineNodeItemId(sibling,true);return{beforeId,afterId};
}
function insertPreservedUserMessage(block,node,placement){
  const clientId=node?.dataset?.clientUserMessageId;
  if(clientId&&block.querySelector(`[data-optimistic-user="1"][data-client-user-message-id="${CSS.escape(clientId)}"]`))return;
  const anchor=id=>{if(!id)return null;let found=block.querySelector(`[data-item-id="${CSS.escape(id)}"]`);if(!found)found=[...block.querySelectorAll('.work-group')].find(group=>group._pendingItems?.some(item=>String(item?.id||'')===id));while(found?.parentElement&&found.parentElement!==block)found=found.parentElement;return found?.parentElement===block?found:null};
  if(placement.first){const header=block.querySelector(':scope > .turn-header');block.insertBefore(node,header?header.nextSibling:block.firstChild);return}
  const before=anchor(placement.beforeId),after=anchor(placement.afterId);block.insertBefore(node,before||after?.nextSibling||null);
}
function removeDuplicateOptimisticUser(message,threadId,turnId){
  const item=message?.params?.item;if(item?.type!=='userMessage'||String(threadId||'')!==String(state.currentThread?.id||''))return;
  const timeline=$('timeline'),block=timeline?.querySelector(`[data-turn-id="${CSS.escape(String(turnId||''))}"]`);if(!block)return;
  const id=itemKey(item),key=JSON.stringify([threadId,turnId,id]),matches=state.optimisticUserMatches||(state.optimisticUserMatches=new Map());
  const clientId=String(item.clientId||item.clientUserMessageId||item.client_user_message_id||''),text=String(userContent(item).text||'').trim();
  const matchOptimistic=node=>clientId?node.dataset.clientUserMessageId===clientId:(Boolean(text)&&String(node.dataset.optimisticText||node.querySelector?.('.message-text')?.textContent||'').trim()===text);
  for(const orphan of timeline?.querySelectorAll?.('.turn-block[data-pending-turn="1"]')||[]){if(orphan===block)continue;for(const opt of orphan.querySelectorAll('.message.user.item[data-optimistic-user="1"]'))if(matchOptimistic(opt))opt.remove();if(!orphan.querySelector('.item'))orphan.remove()}
  if(matches.has(key))return; // item/started and item/completed acknowledge one message, not two.
  const optimistic=[...block.querySelectorAll('.message.user.item[data-optimistic-user="1"]')].find(matchOptimistic);
  const official=[...block.querySelectorAll('.message.user.item:not([data-optimistic-user="1"])')].find(node=>node.dataset.itemId===id);if(!official||!optimistic)return;
  const placement=optimisticUserPlacement(optimistic),clientMessageId=optimistic.dataset.clientUserMessageId||true;
  optimistic.replaceWith(official);
  const liveKey=liveTurnKey(threadId,turnId),live=state.liveTurnItems?.get(liveKey);if(live?.has(id))state.liveTurnItems.set(liveKey,new Map(positionTurnItem([...live.values()],id,placement).map(value=>[String(value.id),value])));
  matches.set(key,clientMessageId);while(matches.size>256)matches.delete(matches.keys().next().value);
}
function retainTimelineEvents(append,legacy=false){
  return message=>{
    const p=message?.params||{},method=String(message?.method||'');
    const threadId=String(p.threadId||p.thread?.id||p.turn?.threadId||state.currentThread?.id||'');
    const turnId=String(p.turnId||p.turn?.id||state.activeTurnId||state.officialActiveTurnId||'');
    const itemEvent=method==='item/started'||method==='item/completed';
    const terminal=SEALED_TERMINAL_TURN_METHODS.has(method);
    if(itemEvent||terminal)sealedInvalidateTurnItemCache(threadId,turnId);
    if(itemEvent)rememberLiveTurnItem(threadId,turnId,p.item);
    else if(TIMELINE_DELTA_NOTIFICATIONS[method])captureLiveItemDelta(message);
    const result=append(message);
    if(itemEvent)removeDuplicateOptimisticUser(message,threadId,turnId);
    if(method==='item/completed')reconcileCompletedStreamMessage(threadId,turnId,p.item);
    if(!legacy){
      if(method==='turn/completed'||terminal){
        renderLiveTurnClock();
        if(typeof refreshFlowCreditsAfterTurn==='function')refreshFlowCreditsAfterTurn();
      }
      if((method==='turn/started'||method==='turn/completed')&&state.pendingSubmission)schedulePendingReconciliation(state.pendingSubmission,500);
    }
    return result;
  };
}
appendLive=retainTimelineEvents(appendLive);
appendLiveLegacy=retainTimelineEvents(appendLiveLegacy,true);

function renderLiveTurnClock(){const threadId=String(state.currentThread?.id||''),turnId=String(state.activeTurnId||state.officialActiveTurnId||'');if(!threadId||!turnId||(!localWebTurnActive()&&String(state.officialActiveTurnId||'')!==turnId)){stopLiveTurnClock();return}updateTurnHeaderState(turnId,true);const timing=state.turnTimings.get(timingKey(threadId,turnId)),startedAtMs=finiteMs(timing?.startedAtMs);if(startedAtMs===null||timing?.completedAtMs!=null){stopLiveTurnClock();return}state.turnClockTurnId=turnId;updateTurnHeaderDuration(turnId,Math.max(0,runtimeClock.now()-startedAtMs));if(!state.turnClockTimer)state.turnClockTimer=window.setInterval(()=>renderLiveTurnClock(),1_000)}
function stopLiveTurnClock(){if(state.turnClockTimer)window.clearInterval(state.turnClockTimer);state.turnClockTimer=null;state.turnClockTurnId=''}
const observeTurnStartedBeforeDeliveryClock=observeTurnStarted;
observeTurnStarted=(threadId,turnId,turn={})=>{const result=observeTurnStartedBeforeDeliveryClock(threadId,turnId,turn),key=timingKey(threadId,turnId),old=state.turnTimings.get(key)||{};if(old.startedAtMs==null)saveTurnTiming(threadId,turnId,{...old,startedAtMs:runtimeClock.now()});renderLiveTurnClock();return result};
const observeTurnCompletedBeforeDeliveryClock=observeTurnCompleted;
observeTurnCompleted=(threadId,turnId,turn={})=>{const result=observeTurnCompletedBeforeDeliveryClock(threadId,turnId,turn),key=timingKey(threadId,turnId),old=state.turnTimings.get(key)||{};if(old.completedAtMs==null)saveTurnTiming(threadId,turnId,{...old,completedAtMs:epochMs(turn.completedAt)||runtimeClock.now()});renderLiveTurnClock();return result};
const clearLiveRuntimeStateBeforeDeliverySeal=clearLiveRuntimeState;
clearLiveRuntimeState=()=>{const pending=state.pendingSubmission;stopLiveTurnClock();const result=clearLiveRuntimeStateBeforeDeliverySeal();if(pending&&['sending','confirming','unknown'].includes(pending.status)){state.pendingSubmission=pending;state.webTurnStartAttempts.set(String(pending.threadId),pending);state.delivery={status:'confirming',threadId:pending.threadId,clientUserMessageId:pending.clientUserMessageId};persistPendingSubmission(pending,'confirming');renderDeliveryState();schedulePendingReconciliation(pending,0)}return result};

const updateStatusBeforeDeliverySeal=updateStatus;
updateStatus=()=>{const result=updateStatusBeforeDeliverySeal();renderDeliveryState();renderLiveTurnClock();return result};
const renderWriteControlsBeforeDeliverySeal=renderWriteControls;
renderWriteControls=()=>{const result=renderWriteControlsBeforeDeliverySeal();renderDeliveryState();return result};
const applyI18nBeforeDeliverySeal=applyI18n;
applyI18n=()=>{const result=applyI18nBeforeDeliverySeal();renderDeliveryState();return result};
function seedTurnTimingFromThread(thread){for(const turn of thread?.turns||[]){const id=String(turn?.id||''),startedAtMs=epochMs(turn?.startedAt),completedAtMs=epochMs(turn?.completedAt);if(!id||startedAtMs===null)continue;const key=timingKey(thread?.id,id),old=state.turnTimings.get(key)||{},active=isOfficialActiveStatus(turn?.status);saveTurnTiming(thread.id,id,{...old,startedAtMs,completedAtMs:active?null:completedAtMs??old.completedAtMs??null,durationMs:active?null:finiteMs(turn.durationMs)??old.durationMs??null})}}
const renderThreadBeforeDeliverySeal=renderThread;
renderThread=thread=>{seedTurnTimingFromThread(thread);const enriched={...thread,turns:Array.isArray(thread?.turns)?thread.turns.map(turn=>mergeLiveItemsIntoTurn(thread?.id,turn)):thread?.turns};const result=renderThreadBeforeDeliverySeal(enriched);restorePendingSubmissionForThread(thread?.id);renderLiveTurnClock();return result};
const selectThreadBeforeDeliverySeal=selectThread;
selectThread=async(id,options={})=>{const pending=selectThreadBeforeDeliverySeal(id,options),serial=state.threadSelectionSerial;const result=await pending;if(!selectionStillCurrent(id,serial))return result;restorePendingSubmissionForThread(id);if(state.pendingSubmission)schedulePendingReconciliation(state.pendingSubmission,0);renderLiveTurnClock();return result};
const resyncAuthoritativeStateBeforeDeliverySeal=resyncAuthoritativeState;
resyncAuthoritativeState=async()=>{const result=await resyncAuthoritativeStateBeforeDeliverySeal();if(state.pendingSubmission)schedulePendingReconciliation(state.pendingSubmission,0);return result};
const connectEventsBeforeDeliverySeal=connectEvents;
connectEvents=()=>{const result=connectEventsBeforeDeliverySeal();if(state.pendingSubmission)schedulePendingReconciliation(state.pendingSubmission,0);return result};
const clearSelectedThreadBeforeDeliverySeal=clearSelectedThread;
clearSelectedThread=(threadId,options={})=>{const key=String(threadId||'');if(state.pendingSubmission&&sameThread(state.pendingSubmission.threadId,key))clearPendingSubmission(state.pendingSubmission);for(const liveKey of [...state.liveTurnItems.keys()])if(liveKey.startsWith(`${key}:`))forgetLiveTurnItems(key,liveKey.slice(key.length+1));return clearSelectedThreadBeforeDeliverySeal(threadId,options)};
renderDeliveryState();

/* A terminal notification is not guaranteed to contain the final assistant
 * item. The old quiet-reload guard intentionally skipped the first 2.5s after
 * `turn/completed`, but never issued the delayed reload, leaving the page with
 * a live-looking turn and no persisted final answer until a manual refresh.
 * Queue bounded reads of the completed turn tail; these are
 * cancelled by a thread change or a newly active local Web turn. */
Object.assign(state,{terminalRefreshTimers:state.terminalRefreshTimers||new Map(),externalActivityReconcileBusy:Boolean(state.externalActivityReconcileBusy),externalActivityReconcileMisses:state.externalActivityReconcileMisses||new Map()});
function queueTerminalThreadRefresh(threadId,{allowActive=false,turnId=''}={}){
  const threadKey=String(threadId||''),target=String(turnId||state.currentThread?.turns?.at(-1)?.id||'');
  if(!threadKey)return;
  const key=`${threadKey}:${target}`,generation=state.navigationGeneration;
  if(state.terminalRefreshTimers.has(key))return;
  const delays=[900,2800,7000,15000];let index=0;
  const current=()=>String(state.currentThread?.id||'')===threadKey&&generation===state.navigationGeneration&&!state.homeView;
  const run=async()=>{
    let finalFound=false;
    try{
      if(!current()||(!allowActive&&localWebTurnActive()))return;
      if(!target||!historyThreadPagingAvailable()||!hasRequest('thread/items/list')){
        await selectThread(threadKey,{quiet:true,force:true});return;
      }
      // Read the answer end of this turn, without reloading unrelated turns,
      // resetting navigation, or hydrating all of a long conversation's tools.
      const page=await officialHistoryPage('thread/items/list',{threadId:threadKey,turnId:target,limit:32,sortDirection:'desc'},
        {timeoutMs:8000,historyDetail:'background'});
      if(!current()||(!allowActive&&localWebTurnActive()))return;
      let items;
      if(page.cwebHistoryDeferred){
        // A legacy item read would fetch the entire turn for each late-answer
        // check. Recover the answer from the recent summaries instead.
        const summaries=await officialHistoryPage('thread/turns/list',
          {threadId:threadKey,limit:3,sortDirection:'desc',itemsView:'summary'},{timeoutMs:8000});
        if(!current()||(!allowActive&&localWebTurnActive()))return;
        items=historyPageRows(summaries).find(turn=>String(turn.id)===target)?.items;
        if(!Array.isArray(items)||!items.length)return;
      }else items=sealedHistoryItemRows(page,target).reverse();
      const prior=sealedHistoryTurn(threadKey,target);
      if(!prior)return;
      const merged=mergeTurnItems(prior.items||[],items,{renumbered:true,preferUpdateIds:true});
      mergeCompletedTurn(threadKey,{...prior,items:merged,itemsView:page.cwebHistoryDeferred||historyNextCursor(page)?'summary':'full'});
      sealedInvalidateTurnItemCache(threadKey,target);
      sealedReplaceTurnBlock(sealedHistoryTurn(threadKey,target),{preserveOptimistic:true});
      rememberThreadResponse(threadKey,{thread:state.currentThread});
      finalFound=items.some(item=>item.type==='agentMessage'&&item.phase==='final_answer'&&String(item.text||'').trim());
    }catch(error){console.warn('Terminal turn refresh failed',error?.message||error)}
    finally{
      state.terminalRefreshTimers.delete(key);index+=1;
      if(!finalFound&&current()&&index<delays.length){
        state.terminalRefreshTimers.set(key,window.setTimeout(()=>{void run()},delays[index]-delays[index-1]));
      }
    }
  };
  state.terminalRefreshTimers.set(key,window.setTimeout(()=>{void run()},delays[0]));
}
const observeOfficialTurnEventBeforeTerminalRefresh=observeOfficialTurnEvent;
observeOfficialTurnEvent=message=>{
  const result=observeOfficialTurnEventBeforeTerminalRefresh(message);
  if(['turn/completed','turn/failed','turn/error','turn/interrupted','turn/aborted','turn/cancelled','turn/canceled','turn/stopped'].includes(String(message?.method||''))){
    const params=message?.params||{},detail=params.turn&&typeof params.turn==='object'?params.turn:params,threadId=params.threadId||params.thread?.id||detail.threadId||state.currentThread?.id;
    queueTerminalThreadRefresh(threadId,{turnId:params.turnId||detail.id});
  }
  return result;
};

/* If only `turn/completed` is lost on an otherwise healthy SSE connection,
 * heartbeat/reconnect logic cannot help. Reconcile any Turn that still looks
 * active in the selected timeline, including a local Web Turn whose marker
 * was cleared while a restart was being recovered. */
function visibleRunningTurnIds(){return [...($('timeline')?.querySelectorAll(':scope > .turn-block .turn-header-state.active')||[])].map(badge=>String(badge.closest('.turn-block')?.dataset.turnId||'')).filter(Boolean)}
function visibleRunningTurnId(){return visibleRunningTurnIds()[0]||''}
async function reconcileExternalOfficialActivity(){
  const visibleIds=visibleRunningTurnIds();
  if(state.externalActivityReconcileBusy||!state.currentThread?.id||!hasRequest('thread/turns/list')||!(state.officialThreadActive||state.officialActiveTurnId||state.activeTurnId||visibleIds.length))return;
  state.externalActivityReconcileBusy=true;
  const generation=state.navigationGeneration,threadId=String(state.currentThread.id),marker=readLocalTurnMarker();
  const trackedIds=new Set([state.officialActiveTurnId,state.activeTurnId,state.localTurnId,...visibleIds,marker?.threadId===threadId?marker.turnId:''].filter(Boolean).map(String));
  const signature=JSON.stringify([...trackedIds].sort());
  const current=()=>generation===state.navigationGeneration&&String(state.currentThread?.id||'')===threadId&&!state.homeView
    &&(!state.activeTurnId||trackedIds.has(String(state.activeTurnId)))
    &&(!state.officialActiveTurnId||trackedIds.has(String(state.officialActiveTurnId)));
  try{
    const page=await rpc('thread/turns/list',{threadId,limit:6,sortDirection:'desc',itemsView:'notLoaded'},{timeoutMs:8_000});
    if(!current())return;
    const rows=historyPageRows(page),found=new Set(rows.map(turn=>String(turn.id||'')));
    const missing=()=>[...trackedIds].some(id=>!found.has(id));
    let scan=state.externalActivityReconcileScan;
    if(!scan||scan.threadId!==threadId||scan.signature!==signature)scan={threadId,signature,cursor:historyNextCursor(page),seen:new Set(),terminals:new Map()};
    for(const turn of scan.terminals.values()){if(!found.has(String(turn.id))){rows.push(turn);found.add(String(turn.id))}}
    // The API has no exact-turn read. Walk metadata only, at most three older
    // pages per poll, retaining the cursor until every displayed turn is found.
    for(let count=0;missing()&&scan.cursor&&count<3;count++){
      const cursor=scan.cursor;
      if(scan.seen.has(String(cursor))){scan.cursor=null;break}
      const older=await rpc('thread/turns/list',{threadId,limit:50,sortDirection:'desc',itemsView:'notLoaded',cursor},{timeoutMs:8_000});
      if(!current())return;
      scan.seen.add(String(cursor));
      for(const turn of historyPageRows(older)){
        rows.push(turn);found.add(String(turn.id||''));
        if(trackedIds.has(String(turn.id))&&sealedIsTerminalTurn(turn))scan.terminals.set(String(turn.id),turn);
      }
      scan.cursor=historyNextCursor(older);
    }
    state.externalActivityReconcileScan=missing()&&scan.cursor?scan:null;
    const active=rows.find(turn=>isActiveOfficialStatus(turn?.status));
    const terminals=rows.filter(turn=>trackedIds.has(String(turn?.id||''))&&sealedIsTerminalTurn(turn));
    for(const terminal of terminals){
      settleSidebarTurn(threadId,terminal);
      if(!active&&sealedHistoryOwnsActiveTurn(threadId,terminal.id))sealedSettleLocalTurn(threadId,terminal);
      else{
        mergeCompletedTurn(threadId,mergeLiveItemsIntoTurn(threadId,terminal));
        sealedReplaceTurnBlock(sealedHistoryTurn(threadId,terminal.id),{preserveOptimistic:true});
      }
      if(typeof forgetOfficialPlan==='function')forgetOfficialPlan(terminal.id);
      if(state.officialPlanReplayByThread?.get(threadId)===String(terminal.id||''))state.officialPlanReplayByThread.delete(threadId);
      queueTerminalThreadRefresh(threadId,{allowActive:true,turnId:terminal.id});
    }
    if(active){
      state.externalActivityReconcileMisses.delete(threadId);state.officialActiveTurnId=String(active.id||'');state.officialThreadActive=true;return;
    }
    // Absence from a partial page is not a terminal status. In particular it
    // must never clear a newer turn which started while these reads were pending.
    if(missing())return;
    const misses=Number(state.externalActivityReconcileMisses.get(threadId)||0)+1;
    state.externalActivityReconcileMisses.set(threadId,misses);
    if(!terminals.length&&misses<2)return;
    state.externalActivityReconcileMisses.delete(threadId);
    if(marker?.threadId===threadId&&trackedIds.has(marker.turnId))forgetLocalTurn(threadId,marker.turnId);
    if(state.activeTurnId&&trackedIds.has(String(state.activeTurnId)))state.activeTurnId=null;
    state.officialActiveTurnId=null;state.officialThreadActive=false;state.currentThread.status={type:'idle'};
    if(typeof forgetOfficialPlansForThread==='function')forgetOfficialPlansForThread(threadId);
    else state.officialPlanReplayByThread?.delete(threadId);
    renderThreads();updateStatus();
  }catch(error){if(error?.status!==409&&error?.status!==503)console.warn('Official activity reconciliation failed',error?.message||error)}
  finally{state.externalActivityReconcileBusy=false}
}
const probeRuntimeRecoveryBeforeExternalActivityReconcile=probeRuntimeRecovery;
probeRuntimeRecovery=async()=>{const result=await probeRuntimeRecoveryBeforeExternalActivityReconcile();await reconcileExternalOfficialActivity();return result};

/* A config read every five seconds competes with live turn traffic and is not
 * needed while the official runtime is executing. Keep idle polling sparse;
 * focus/visibility events still request an immediate official config read. */
startConfigSync=()=>{
  if(state.configSyncTimer)clearInterval(state.configSyncTimer);
  const sync=()=>{if(document.visibilityState!=='hidden'&&!state.configSyncBusy&&Date.now()-state.controlChangeAt>1200){void loadModelSettings(true);if(!state.homeView&&state.currentThread?.id&&typeof refreshExternalQueue==='function')void refreshExternalQueue(state.currentThread.id);if(!state.activeTurnId&&!state.officialThreadActive)void loadCodexConfig(true)}};
  state.configSyncTimer=window.setInterval(sync,30_000);
  window.addEventListener('focus',sync);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')sync()});
};

/* Initial history must not wait for the optional model catalogue. The pinned
 * official runtime can take several seconds to answer model/list, while the
 * selected thread and its SSE stream are ready much sooner. Keep the model
 * request in the background during boot and suppress duplicate boot resyncs
 * until the first authoritative restore has completed. */
const loadModelsBeforeInitialRestore=loadModels;
loadModels=async()=>{if(state.initializing){void loadModelsBeforeInitialRestore();return}return loadModelsBeforeInitialRestore()};
const resyncAuthoritativeStateBeforeInitialRestore=resyncAuthoritativeState;
resyncAuthoritativeState=async()=>{if(state.initializing)return null;return resyncAuthoritativeStateBeforeInitialRestore()};
const afterLoginBeforeInitialRestore=afterLogin;
afterLogin=async()=>{state.initializing=true;try{return await afterLoginBeforeInitialRestore()}finally{state.initializing=false}};
const applyI18nBeforeInitialTitleRestore=applyI18n;
applyI18n=()=>{const result=applyI18nBeforeInitialTitleRestore();if(state.currentThread)$('threadTitle').textContent=threadTitle(state.currentThread);return result};

/* A gateway restart can drop the terminal notification while the official
 * runtime continues the Turn. Kick the bounded official Turn reconciliation
 * after the new SSE connection has completed its authoritative restore, and
 * also when the official thread announces idle while the local delivery
 * marker still describes an active Web Turn. */
const connectEventsBeforeTurnReconciliationKick=connectEvents;
connectEvents=()=>{
  const result=connectEventsBeforeTurnReconciliationKick(),es=state.eventSource;
  if(!es||es.__cwebTurnReconciliationKick)return result;
  const previous=es.onmessage;
  es.onmessage=async event=>{
    let message=null;try{message=JSON.parse(event.data)}catch{}
    const value=await previous?.call(es,event);
    if(message?.type==='connected')scheduleTurnReconciliation(0);
    return value;
  };
  es.__cwebTurnReconciliationKick=true;
  return result;
};
const appendLiveBeforeTurnReconciliationKick=appendLive;
appendLive=message=>{
  const result=appendLiveBeforeTurnReconciliationKick(message),method=String(message?.method||''),params=message?.params||{},status=params.status||params.state||params.thread?.status,threadId=params.threadId||params.thread?.id||state.currentThread?.id;
  if(method==='thread/status/changed'&&status&&!isActiveOfficialStatus(status)){scheduleTurnReconciliation(0);queueTerminalThreadRefresh(threadId,{allowActive:true});}
  return result;
};
const appendLiveLegacyBeforeTurnReconciliationKick=appendLiveLegacy;
appendLiveLegacy=message=>{
  const result=appendLiveLegacyBeforeTurnReconciliationKick(message),method=String(message?.method||''),params=message?.params||{},status=params.status||params.state||params.thread?.status,threadId=params.threadId||params.thread?.id||state.currentThread?.id;
  if(method==='thread/status/changed'&&status&&!isActiveOfficialStatus(status)){scheduleTurnReconciliation(0);queueTerminalThreadRefresh(threadId,{allowActive:true});}
  return result;
};

/* Keep per-turn protocol notifications visible without maintaining a growing
 * deny-list. Conversation messages and structured official plans keep their
 * dedicated surfaces; every other turn-scoped notification falls into the
 * same compact work-process lane, including future notification names. */
const protocolWorkControlItemMethod=method=>String(method||'')==='turn/plan/updated';
const protocolWorkItemMethod=item=>{
  const direct=item?.method||item?.notification||item?.event;
  if(direct)return String(direct);
  const type=String(item?.type||'');
  return type.includes('/')?type:'';
};
const protocolWorkMethodTitle=method=>{
  const raw=String(method||'').trim(),known={
    'turn/diff/updated':state.lang==='zh'?'执行差异更新':'Execution diff update',
    'turn/moderationMetadata':state.lang==='zh'?'审核元数据':'Moderation metadata',
    'hook/started':state.lang==='zh'?'Hook 开始':'Hook started',
    'hook/completed':state.lang==='zh'?'Hook 完成':'Hook completed',
    'item/commandExecution/terminalInteraction':state.lang==='zh'?'终端交互':'Terminal interaction',
    'thread/status/changed':state.lang==='zh'?'会话状态更新':'Thread status update',
    'thread/settings/updated':state.lang==='zh'?'会话设置更新':'Thread settings update',
    'thread/tokenUsage/updated':state.lang==='zh'?'用量更新':'Token usage update',
    'thread/queue/changed':state.lang==='zh'?'任务队列更新':'Work queue update',
    'thread/compacted':state.lang==='zh'?'上下文压缩完成':'Context compaction complete',
    'turn/started':state.lang==='zh'?'任务开始':'Turn started',
    'turn/completed':state.lang==='zh'?'任务完成':'Turn completed',
    'turn/plan/updated':state.lang==='zh'?'官方计划更新':'Official plan update',
    'item/started':state.lang==='zh'?'工作项开始':'Work item started',
    'item/completed':state.lang==='zh'?'工作项完成':'Work item completed',
  };
  if(known[raw])return known[raw];
  const token=raw.split('/').filter(Boolean).at(-1)||tr('protocolWorkUnknown');
  return token.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]/g,' ').replace(/\b\w/g,x=>x.toUpperCase());
};
const protocolWorkPayload=message=>message?.params&&typeof message.params==='object'?message.params:message;
const protocolWorkPreview=payload=>{
  const p=payload&&typeof payload==='object'?payload:{};
  const candidate=p.reason||p.message||p.command||p.path||p.query||p.text||p.delta||p.outputDelta||p.item?.command||p.item?.path||p.item?.type;
  if(candidate===undefined||candidate===null)return tr('protocolWorkSummary');
  return shortText(typeof candidate==='string'?candidate:JSON.stringify(candidate),140);
};
const protocolWorkJson=value=>{try{const text=JSON.stringify(value,null,2);return text.length>12_000?`${text.slice(0,11_800)}\n… ${text.length-11_800} chars omitted`:text}catch{return String(value||'')}};
function renderProtocolWorkItem(message){
  const method=protocolWorkItemMethod(message)||tr('protocolWorkUnknown'),payload=protocolWorkPayload(message),node=el('details','system-event item protocol-work-event');
  node.dataset.protocolMethod=method;
  const summary=el('summary'),icon=el('span','protocol-event-icon','•'),copy=el('span','protocol-event-copy'),title=el('span','protocol-event-title',protocolWorkMethodTitle(method)),preview=el('span','protocol-event-preview',protocolWorkPreview(payload));
  copy.append(title,preview);summary.append(icon,copy);node.append(summary);
  const body=el('div','protocol-event-body');body.append(el('div','protocol-event-meta',method),el('pre','generic-json',protocolWorkJson(payload)));node.append(body);
  return node;
}
const protocolWorkTurnId=message=>{
  const p=message?.params||message||{};
  // A thread/sourceTurnId is context, not evidence that a turn is doing work.
  // Never assign an unowned notification to the current or latest turn.
  return String(p.turnId||p.turn?.id||p.item?.turnId||p.item?.turn?.id||'');
};
function protocolWorkBlock(message){
  const p=message?.params||message||{},turnId=protocolWorkTurnId(message),itemId=String(p.itemId||p.item?.id||'');
  if(!state.currentThread?.id||String(message?.method||'').startsWith('thread/')||!belongsHere(p))return null;
  if(!turnId){const live=itemId?state.liveItems.get(itemId):null;const existing=live?.closest?.('.turn-block');if(existing&&existing.closest('#timeline'))return existing;return null}
  const turn=state.currentThread.turns?.find(item=>String(item?.id||'')===turnId),active=turnId===String(state.activeTurnId||'')||turnId===String(state.officialActiveTurnId||'');
  // Only native history or a native lifecycle event can introduce a turn.
  // Unknown notifications remain available in the bounded official event log.
  if(!turn&&!active)return null;
  let block=$('timeline')?.querySelector('[data-turn-id="'+CSS.escape(turnId)+'"]');
  if(!block){block=renderTurnBlock(turn||{id:turnId,status:'inProgress'});$('timeline')?.append(block)}
  return block;
}
function appendProtocolWorkEvent(message){
  const p=message?.params||{},block=protocolWorkBlock(message);if(!block)return false;
  let group=block.lastElementChild?.classList?.contains('work-group')?block.lastElementChild:block.querySelector(':scope > .work-group:last-of-type');
  if(!group){group=createWorkGroup({id:block.dataset.turnId,_wgItemId:p.itemId||p.item?.id},false);block.append(group)}
  renderPendingWorkItems(group);
  const method=String(message?.method||protocolWorkItemMethod(message)||tr('protocolWorkUnknown')),itemId=String(p.itemId||p.item?.id||'');
  const coalesce=/^(turn\/(diff\/updated|moderationMetadata)|hook\/(started|completed))$/.test(method)||/\/delta$/.test(method)||method.includes('terminalInteraction')||!itemId;
  const protocolKey=`${method}:${coalesce?itemId:''}`;
  let node=coalesce?[...group.querySelectorAll('.protocol-work-event')].find(item=>item.dataset.protocolKey===protocolKey):null;
  if(node){
    const count=Number(node.dataset.protocolCount||1)+1;node.dataset.protocolCount=String(count);
    const countNode=node.querySelector('.protocol-event-count');if(countNode)countNode.textContent=`${count} ${tr('protocolWorkEventCount')}`;
    const body=node.querySelector('.protocol-event-body');if(body)body.replaceChildren(el('div','protocol-event-meta',method),el('pre','generic-json',protocolWorkJson(p)));
  }else{
    node=renderProtocolWorkItem(message);node.dataset.protocolCount='1';node.dataset.protocolKey=protocolKey;
    if(coalesce){const title=node.querySelector('.protocol-event-copy');if(title)title.append(el('span','protocol-event-count',`1 ${tr('protocolWorkEventCount')}`))}
    group.querySelector('.work-group-items').append(node);
  }
  updateWorkGroup(group);return true;
}
const protocolWorkHandledMethods=new Set([
  'turn/progress','turn/started','turn/completed','thread/compacted','thread/queue/changed','thread/tokenUsage/updated','serverRequest/resolved','thread/name/updated','thread/status/changed',
  'thread/started','thread/archived','thread/unarchived','thread/deleted','thread/closed',
  'thread/realtime/started','thread/realtime/sdp','thread/realtime/transcript/delta','thread/realtime/transcript/done','thread/realtime/item/started','thread/realtime/item/transcript/delta','thread/realtime/item/completed','thread/realtime/itemAdded','thread/realtime/outputAudio/delta','thread/realtime/error','thread/realtime/closed',
  'item/started','item/completed','item/reasoning/summaryPartAdded','turn/plan/updated','error','warning','configWarning','guardianWarning','deprecationNotice',
  ...Object.keys(TIMELINE_DELTA_NOTIFICATIONS),
]);
const shouldRouteProtocolWorkEvent=message=>{
  const method=String(message?.method||''),p=message?.params||{};
  if(!method||protocolWorkControlItemMethod(method)||protocolWorkHandledMethods.has(method))return false;
  const hasOwner=Boolean(p.threadId||p.thread?.id||p.turnId||p.turn?.id||p.itemId||p.item?.id);
  if(hasOwner&&!belongsHere(p))return false;
  if(!hasOwner&&!state.currentThread?.id&&!state.activeTurnId&&!state.officialActiveTurnId)return false;
  return true;
};
const appendLiveBeforeGenericProtocolWork=appendLive;
appendLive=message=>{if(shouldRouteProtocolWorkEvent(message)){appendProtocolWorkEvent(message);return}return appendLiveBeforeGenericProtocolWork(message)};
const appendLiveLegacyBeforeGenericProtocolWork=appendLiveLegacy;
appendLiveLegacy=message=>{if(shouldRouteProtocolWorkEvent(message)){appendProtocolWorkEvent(message);return}return appendLiveLegacyBeforeGenericProtocolWork(message)};
const renderItemBeforeGenericProtocolWork=renderItem;
renderItem=item=>{const method=protocolWorkItemMethod(item);if(method&&!protocolWorkControlItemMethod(method))return renderProtocolWorkItem(item);return renderItemBeforeGenericProtocolWork(item)};
const protocolControlFilterBeforeGenericProtocolWork=isProtocolNoiseItem;
isProtocolNoiseItem=item=>{
  const method=protocolWorkItemMethod(item);return protocolWorkControlItemMethod(method)||protocolControlFilterBeforeGenericProtocolWork(item)&&method==='turn/plan/updated';
};
removeIgnoredProtocolEvents=root=>{pruneEmptyWorkGroups(root)};

/* Official native sub-agent activity. Detail actions use the selected child's
 * official thread and active turn; no separate executor or MCP polling is used. */
const NATIVE_AGENT_DISMISSALS_KEY='cweb_native_agent_dismissals_v1';
const nativeWorkerRows=new Map();
const nativeWorkerSnapshots=createNativeWorkerSnapshotStore();
let workerView=null,workerEpoch=0,workerViewThreadId='';
const workerDismissed=createWorkerDismissalStore(localStorage,scopedStorageKey(NATIVE_AGENT_DISMISSALS_KEY));
Object.assign(T.zh,{workerDirection:'给此子代理补充方向（不会中断当前工作）',workerSendDirection:'发送方向',workerDirectionSent:'已送达子代理；主对话不受影响'});
Object.assign(T.en,{workerDirection:'Guide this sub-agent without interrupting its work',workerSendDirection:'Send guidance',workerDirectionSent:'Guidance delivered to the sub-agent'});
Object.assign(T.zh,{workerNativeInterruptNotice:'官方已中断子代理回合；此前启动的独立后台进程不保证随之结束，必要时需单独检查。'});
Object.assign(T.en,{workerNativeInterruptNotice:'The official child turn was interrupted. Independently started background processes may require separate inspection and cleanup.'});
Object.assign(T.zh,{workerNativeSource:'官方子代理',workerOutput:'输出',workerToolOutput:'工具输出',workerNoOutput:'暂无输出',workerOpenThread:'刷新子代理详情',workerStopUnavailable:'当前官方接口未提供可停止的子代理轮次'});
Object.assign(T.en,{workerNativeSource:'Official sub-agent',workerOutput:'Output',workerToolOutput:'Tool output',workerNoOutput:'No output yet',workerOpenThread:'Refresh agent details',workerStopUnavailable:'No interruptible child turn is available from the official API'});
function getWorkerView(){
  if(workerView)return workerView;
  workerView=createWorkerActivityView({document,panel:$('workerDetailPanel'),body:$('workerDetailBody'),meta:$('workerDetailMeta'),label:tr,
    canStop:task=>sameThread(task.supervisorThreadId,state.currentThread?.id)&&Boolean(task.provenance==='native'&&task.nativeTurnId&&task.childThreadIds?.length===1&&hasRequest('turn/interrupt')),
    canOpenThread:task=>task.childThreadIds?.length===1&&hasRequest('thread/read'),
    onOpenThread:task=>readNativeWorkerDetail(task),
    canSteer:task=>sameThread(task.supervisorThreadId,state.currentThread?.id)&&Boolean(task.provenance==='native'&&task.nativeTurnId&&task.childThreadIds?.length===1&&hasRequest('turn/steer')),
    onSteer:async(task,text)=>{
      await rpc('turn/steer',{threadId:task.childThreadIds[0],expectedTurnId:task.nativeTurnId,input:[{type:'text',text,text_elements:[]}]});await readNativeWorkerDetail(task)
    },
    onStop:async task=>{
      await rpc('turn/interrupt',{threadId:task.childThreadIds[0],turnId:task.nativeTurnId});await readNativeWorkerDetail(task)
    },
    onDismiss:dismissWorkerTask,onError:error=>toast(`${tr('sendFailed')}: ${error.message}`,'error')});
  return workerView;
}
function closeWorkerDetail(){workerView?.close()}
async function readNativeWorkerDetail(task){
  const epoch=workerEpoch,childId=task.childThreadIds?.[0];if(!childId||task.childThreadIds.length!==1||!hasRequest('thread/read'))return;
  const token=nativeWorkerSnapshots.begin(task);
  try{
    const result=await rpc('thread/read',{threadId:childId,includeTurns:true}).catch(async error=>{
      if(error.code!=='CWEB_HISTORY_TOO_LARGE'||!hasRequest('thread/turns/list'))throw error;
      const page=await officialHistoryPage('thread/turns/list',{threadId:childId,itemsView:'summary',sortDirection:'desc',limit:1});
      return {thread:{turns:historyPageRows(page)}};
    });
    if(epoch!==workerEpoch||!sameThread(task.supervisorThreadId,state.currentThread?.id))return;
    const thread=result?.thread||result,turns=Array.isArray(thread.turns)?thread.turns:[],turn=turns.at(-1),items=turn?.items||[];
    const output=items.filter(item=>item.type==='agentMessage').map(item=>item.text||'').join('\n\n');
    const progress=items.filter(item=>['commandExecution','mcpToolCall','dynamicToolCall','fileChange'].includes(item.type)).slice(-8).map(item=>[item.type,item.tool||item.command||'',item.status?.type||item.status||''].filter(Boolean).join(' · ')).join('\n');
    const next=nativeWorkerSnapshots.save({...task,nativeTurnId:inferActiveTurnId(thread)||null,nativeSnapshotTurnId:turn?.id||null,...(turn?.status?{status:turn.status}:{}),latestAction:{text:progress},result:{output}},token);
    if(next){nativeWorkerRows.get(workerActivityKey(next))?.update(next);getWorkerView().update(next)}
  }catch(error){toast(tr(error.code==='CWEB_HISTORY_TOO_LARGE'?'historyDetailsTooLarge':'historyItemsFailed'),'error')}
}
function renderNativeWorkerActivity(item){
  const source=nativeWorkerActivity(item,state.currentThread?.id);
  if(!source)return el('div','item');
  const task=nativeWorkerSnapshots.resolve(source);
  const key=workerActivityKey(task);if(workerDismissed.has(key))return el('div','item hidden');let row=nativeWorkerRows.get(key);
  if(!row){row=getWorkerView().activity(task);nativeWorkerRows.set(key,row);if(nativeWorkerRows.size>160)nativeWorkerRows.delete(nativeWorkerRows.keys().next().value)}else row.update(task);
  row.node.dataset.itemId=itemKey(item);
  return row.node;
}
function observeNativeWorkerLifecycle(message){
  const params=message?.params||{},parent=String(state.currentThread?.id||''),thread=String(params.threadId||params.thread?.id||'');
  if(!parent||!thread)return;
  if(thread!==parent&&['turn/started','turn/completed'].includes(message.method))nativeWorkerSnapshots.observe(parent,thread,{turnId:params.turn?.id||params.turnId,status:params.turn?.status||(message.method==='turn/started'?'inProgress':null)});
  if(thread===parent&&['item/started','item/completed'].includes(message.method)){
    const item=params.item;
    if(item?.type==='subAgentActivity'&&['started','completed','interrupted'].includes(item.kind))nativeWorkerSnapshots.observe(parent,item.agentThreadId,{status:item.kind==='started'?'running':item.kind});
    if(item?.type==='collabAgentToolCall')for(const [child,agent] of Object.entries(item.agentsStates||{})){
      // A spawn acknowledgement is not a new child turn or a current status read.
      if(workerStatusKey(agent.status)==='pendinginit')continue;
      nativeWorkerSnapshots.observe(parent,child,{status:agent.status,output:agent.message});
    }
  }
  const task=workerView?.current;if(task?.provenance==='native')workerView.update(nativeWorkerSnapshots.resolve(task));
}
function dismissWorkerTask(task){
  if(!task||!workerTaskTerminal(task))return;
  const key=workerActivityKey(task);workerDismissed.add(key);
  if(workerActivityKey(workerView?.current)===key)closeWorkerDetail();
  nativeWorkerRows.get(key)?.node.remove();nativeWorkerRows.delete(key);
}
function resetWorkerNavigation(id){
  const key=String(id||'');if(key===workerViewThreadId)return;
  workerViewThreadId=key;workerEpoch++;workerView?.close({restoreFocus:false});
}

/* Composer palette: slash actions call existing official methods; @ mentions
 * use official fuzzy file search and expose the official goal/plan/capability
 * surfaces without inventing a parallel protocol. */
state.composerPalette=state.composerPalette||{mode:'',query:'',items:[],activeIndex:0,searchToken:0,searchTimer:null};
const composerPaletteState=()=>state.composerPalette;
const composerPaletteContext=()=>{
  const input=$('prompt'),value=input?.value||'',cursor=input?.selectionStart??value.length,before=value.slice(0,cursor),match=before.match(/(?:^|\s)([\/@])([^\s]*)$/);
  if(!match)return null;
  return{trigger:match[1],query:match[2]||'',start:cursor-(match[0].length-(match[0].startsWith(' ')?1:0)),end:cursor,cursor};
};
const closeComposerPalette=()=>{const palette=$('composerPalette');if(!palette)return;palette.classList.add('hidden');palette.setAttribute('aria-hidden','true');composerPaletteState().items=[];composerPaletteState().activeIndex=0};
const composerMenuItem=(id,label,description,icon,action,options={})=>({id,label,description,icon,action,...options});
const currentWorkspace=()=>String(state.currentThread?.cwd||state.meta?.workspace||'').trim();
const officialCapabilityAction=async kind=>{openDrawer();await loadCapabilitySummary(true);const group=$('capabilityCards')?.querySelector(`[data-capability-group="${CSS.escape(kind)}"]`);if(group)group.open=true};
const isAgyComposerSelected=()=>String($('modelSelect')?.value||state.currentThread?.model||'').startsWith('agy/');
const insertComposerSlashPrefix=prefix=>{const input=$('prompt');if(!input)return;input.value=prefix;input.setSelectionRange(prefix.length,prefix.length);resizePrompt();closeComposerPalette();input.focus()};
const AGY_SLASH_META={
  usage:{icon:'◔',zh:'查看当前会话的上下文、累计 Token 和账户额度',en:'Check context, total tokens and account quota',space:false},
  swarm:{icon:'⬡',zh:'Antigravity 多 Agent 协同（Coordinator + 并行 Workers + Verifier）',en:'Run an Antigravity multi-agent swarm (Coordinator + Workers + Verifier)',space:true},
  boost:{icon:'⚡',zh:'Antigravity 多层深度推理与独立验证（Boost）',en:'Multi-agent deep reasoning with isolated verification loops',space:true},
  teamwork:{icon:'◈',zh:'Antigravity 长周期跨模块多团队工程协同',en:'Collaborative multi-agent teams for large migrations',space:true},
  goal:{icon:'◎',zh:'持续自主执行与修复直至目标 100% 完成',en:'Autonomous execution until the goal is achieved',space:true},
  plan:{icon:'☼',zh:'先调研代码库并生成可审阅实施方案',en:'Explore codebase and draft a reviewable implementation plan',space:true},
  'grill-me':{icon:'?',zh:'动手前逐题对齐架构边界与设计细节',en:'Step-by-step requirement and edge-case alignment interview',space:true},
  browser:{icon:'⌕',zh:'启动沙箱 Chrome 浏览器子代理调研或验收页面',en:'Launch sandboxed Chrome browser subagent',space:true},
  learn:{icon:'✦',zh:'将本轮修正提炼为持久项目规则或技能',en:'Distill session corrections into persistent rules or skills',space:true},
  compact:{icon:'≋',zh:'立即压缩当前 AGY 会话上下文以释放窗口',en:'Compact the conversation now to free up context window',space:false},
  schedule:{icon:'◷',zh:'设置 AGY 周期性定时任务或一次性定时器',en:'Run an instruction on a recurring schedule or one-time timer',space:true},
  'run-workflow':{icon:'⇄',zh:'编写并运行多代理动态编排工作流脚本',en:'Write and run a dynamic multi-agent workflow script',space:true},
  'agy-customizations':{icon:'⚙',zh:'Antigravity 自定义体系指南（Skills/Rules/Hooks/MCP）',en:'Guide for Antigravity customizations (skills, rules, plugins, hooks, MCP)',space:true},
  'antigravity-guide':{icon:'▤',zh:'Antigravity CLI 与工作流官方参考手册',en:'Reference guide for Antigravity CLI, slash commands, and customizations',space:true},
};
const agySlashItems=()=>{
  if(!isAgyComposerSelected())return[];
  const live=Array.isArray(state.agyAvailableCommands)&&state.agyAvailableCommands.length
    ?state.agyAvailableCommands
    :(Array.isArray(state.meta?.agyAvailableCommands)?state.meta.agyAvailableCommands:[]);
  const source=live.length
    ?live
    :['swarm','boost','teamwork','goal','plan','grill-me','browser','learn'].map(name=>({name}));
  const items=[];
  for(const cmd of source){
    const name=String(cmd?.name||'').trim().replace(/^\/+/, '');
    if(!name)continue;
    const meta=AGY_SLASH_META[name.toLowerCase()];
    const desc=state.lang==='zh'
      ?(meta?.zh||cmd.description||`/${name}`)
      :(cmd.description||meta?.en||`/${name}`);
    const prefix=meta?.space===false?`/${name}`:`/${name} `;
    items.push(composerMenuItem(`agy-slash-${name}`,`/${name}`,desc,meta?.icon||'/',()=>insertComposerSlashPrefix(prefix)));
    if(name.toLowerCase()==='swarm'){
      items.push(
        composerMenuItem('agy-slash-swarm-board','/swarm board',state.lang==='zh'?'查看当前会话的实时 Swarm 成员花名册与共享留言板':'Inspect the current thread Swarm roster and shared message board','▦',()=>insertComposerSlashPrefix('/swarm board')),
        composerMenuItem('agy-slash-swarm-models','/swarm models',state.lang==='zh'?'查看或切换 Swarm 子代理可用模型配置':'List or switch available models for Swarm workers','⚙',()=>insertComposerSlashPrefix('/swarm models')),
      );
    }
  }
  return items;
};
const slashItems=()=>[
  ...agySlashItems(),
  composerMenuItem('account-usage',tr('composerAccountUsage'),tr('composerAccountUsageHint'),'◔',()=>openAccountUsage(),{available:Boolean(hasRequest('account/read')||hasRequest('account/rateLimits/read')||hasRequest('account/usage/read'))}),
  composerMenuItem('apis',tr('composerApis'),tr('composerApisHint'),'⋯',()=>openDrawer()),
  composerMenuItem('mcp',tr('composerMcp'),tr('composerMcpHint'),'⌁',()=>officialCapabilityAction('mcp')),
  composerMenuItem('skills',tr('composerSkills'),tr('composerSkillsHint'),'✦',()=>officialCapabilityAction('skills')),
  ...(state.meta?.capabilities?.experimentalApi?[composerMenuItem('plugins',tr('composerPlugins'),tr('composerPluginsHint'),'◈',()=>officialCapabilityAction('plugins'))]:[]),
  composerMenuItem('apps',tr('composerApps'),tr('composerAppsHint'),'▦',()=>officialCapabilityAction('apps')),
  composerMenuItem('new',tr('composerNew'),tr('composerNewHint'),'+',()=>openNewThreadModal()),
  composerMenuItem('compact',tr('composerCompact'),tr('composerCompactHint'),'≋',()=>compactCurrentThread(),{available:Boolean(state.currentThread?.id&&hasRequest('thread/compact/start'))}),
  composerMenuItem('rollover',tr('composerRollover'),tr('composerRolloverHint'),'⟳',()=>state.currentThread&&rolloverThread(state.currentThread),{available:Boolean(state.currentThread?.id&&!state.archivedView&&!(typeof sandboxInfoForThread==='function'&&sandboxInfoForThread(state.currentThread))&&hasRequest('thread/start')&&hasRequest('thread/delete'))}),
  composerMenuItem('reload',tr('composerReload'),tr('composerReloadHint'),'↻',()=>state.currentThread&&selectThread(state.currentThread.id),{available:Boolean(state.currentThread?.id)}),
  composerMenuItem('archive',tr('composerArchive'),tr('composerArchiveHint'),'▱',()=>state.currentThread&&archiveThread(state.currentThread),{available:Boolean(state.currentThread?.id&&hasRequest('thread/archive'))}),
].filter(item=>item.available!==false);
const mentionStaticItems=()=>[
  composerMenuItem('files',tr('composerFiles'),tr('composerFilesHint'),'⌕',()=>composerPaletteState().mode='files',{available:hasRequest('fuzzyFileSearch')}),
  composerMenuItem('goal',tr('composerGoal'),tr('composerGoalHint'),'◎',()=>editThreadGoal(),{available:Boolean(state.currentThread?.id&&hasRequest('thread/goal/get')&&hasRequest('thread/goal/set'))}),
  composerMenuItem('plan',planModeEnabledForThread()?tr('composerPlanModeOff'):tr('composerPlanMode'),planModeEnabledForThread()?tr('composerPlanModeOffHint'):tr('composerPlanModeHint'),'☼',()=>toggleOfficialPlanMode(),{available:Boolean(state.currentThread?.id&&hasRequest('thread/settings/update'))}),
].filter(item=>item.available!==false);
const mentionCapabilityItems=()=>{
  const groups=state.capabilities?.groups||[],items=[];
  for(const group of groups){for(const row of group.rows||[]){const name=String(row?.name||'').trim();if(!name)continue;items.push(composerMenuItem(`cap-${group.id}-${name}`,name,row.description||tr('composerPluginMention'),group.id==='mcp'?'⌁':group.id==='apps'?'▦':group.id==='skills'?'✦':'◈',()=>insertComposerMention(name)))} }
  return items;
};
const mentionItems=()=>[...mentionStaticItems(),...mentionCapabilityItems()];
const paletteFiltered=(items,query)=>{const q=String(query||'').trim().toLowerCase();return q?items.filter(item=>`${item.label} ${item.description} ${item.id}`.toLowerCase().includes(q)):items};
const setComposerTextSelection=(start,end,replacement)=>{const input=$('prompt');if(!input)return;const value=input.value;input.value=value.slice(0,start)+replacement+value.slice(end);const next=start+replacement.length;input.setSelectionRange(next,next);resizePrompt();input.dispatchEvent(new Event('input',{bubbles:true}))};
const insertComposerMention=(value)=>{const ctx=composerPaletteContext();if(!ctx)return;setComposerTextSelection(ctx.start,ctx.end,`@${value} `);closeComposerPalette();$('prompt')?.focus()};
const renderComposerPalette=()=>{
  const palette=$('composerPalette'),root=$('composerPaletteItems'),title=$('composerPaletteTitle'),hint=$('composerPaletteHint'),s=composerPaletteState();if(!palette||!root)return;
  palette.classList.remove('hidden');palette.setAttribute('aria-hidden','false');title.textContent=s.mode==='/'?tr('slashMenu'):tr('mentionMenu');hint.textContent=tr('composerMenuHint');root.replaceChildren();
  if(!s.items.length){root.append(el('div','composer-palette-empty',s.mode==='files'||(s.mode==='@'&&s.query)?tr('composerFileSearchEmpty'):tr('composerNoResults')));return}
  s.items.forEach((item,index)=>{const button=el('button','composer-palette-item'+(index===s.activeIndex?' active':''));button.type='button';button.setAttribute('role','option');button.setAttribute('aria-selected',String(index===s.activeIndex));const icon=el('span','composer-palette-icon',item.icon||'•'),copy=el('span','composer-palette-copy'),label=el('span','composer-palette-label',item.label),description=el('span','composer-palette-description',item.description||'');copy.append(label,description);button.append(icon,copy);button.onmouseenter=()=>{if(s.activeIndex===index)return;s.activeIndex=index;root.querySelectorAll('.composer-palette-item').forEach((node,nodeIndex)=>{node.classList.toggle('active',nodeIndex===index);node.setAttribute('aria-selected',String(nodeIndex===index))})};button.onclick=()=>{void chooseComposerPaletteItem(item)};root.append(button)});
  root.querySelector('.composer-palette-item.active')?.scrollIntoView({block:'nearest'});
};
async function searchComposerFiles(query){
  const s=composerPaletteState(),token=++s.searchToken,roots=currentWorkspace()?[currentWorkspace()]:[];
  if(!hasRequest('fuzzyFileSearch')||!roots.length){s.items=[];renderComposerPalette();return}
  if(!String(query||'').trim()){s.items=[];renderComposerPalette();return}
  try{
    const result=await rpc('fuzzyFileSearch',{query:String(query),roots},{timeoutMs:8_000});if(token!==s.searchToken)return;
    const files=Array.isArray(result?.files)?result.files.slice(0,24):[],fileItems=files.map((file,index)=>composerMenuItem(`file-${index}`,file.path||file.file_name||'',file.match_type==='directory'?tr('composerFiles'):tr('composerSelectedFile'),file.match_type==='directory'?'□':'▧',()=>insertComposerMention(file.path||file.file_name||'')));s.items=[...paletteFiltered(mentionItems(),query),...fileItems];s.activeIndex=0;renderComposerPalette();
  }catch(error){if(token!==s.searchToken)return;s.items=[];renderComposerPalette();console.warn('Official file search failed',error)}
}
async function editThreadGoal(){
  closeComposerPalette();if(!requireWebWrite(state.currentThread?.id))return;const threadId=state.currentThread?.id;if(!threadId||!hasRequest('thread/goal/get')||!hasRequest('thread/goal/set')){toast(tr('composerMentionUnavailable'),'warning');return}
  try{const current=await rpc('thread/goal/get',{threadId:String(threadId)}),old=String(current?.objective||current?.goal?.objective||current?.goal||'');const objective=window.prompt(tr('composerGoalPrompt'),old);if(objective===null)return;await rpc('thread/goal/set',{threadId:String(threadId),objective:objective.trim()||null,status:objective.trim()?'active':null});toast(tr('composerGoalSaved'))}catch(error){toast(`${tr('sendFailed')}: ${error.message}`,'error')}
}
async function setOfficialPlanMode(){return toggleOfficialPlanMode()}
async function chooseComposerPaletteItem(item){
  const s=composerPaletteState(),ctx=composerPaletteContext(),keepsDraft=item.id==='files'||item.id.startsWith('file-')||item.id.startsWith('cap-')||item.id.startsWith('agy-slash-');
  if(s.mode==='files'&&item.id.startsWith('file-')){await item.action();return}
  if(!keepsDraft&&ctx)setComposerTextSelection(ctx.start,ctx.end,'');
  closeComposerPalette();try{await item.action()}catch(error){toast(`${tr('sendFailed')}: ${error.message}`,'error')}
}
function updateComposerPalette(){
  const ctx=composerPaletteContext(),s=composerPaletteState();if(!ctx){closeComposerPalette();return}
  s.mode=ctx.trigger;s.query=ctx.query;s.activeIndex=0;
  if(ctx.trigger==='/' ){s.items=paletteFiltered(slashItems(),ctx.query);renderComposerPalette();return}
  if(s.mode==='files'||ctx.query){s.mode='@';if(s.searchTimer)clearTimeout(s.searchTimer);s.items=ctx.query?paletteFiltered(mentionItems(),ctx.query):mentionItems();renderComposerPalette();if(ctx.query){s.searchTimer=setTimeout(()=>void searchComposerFiles(ctx.query),180)}return}
  s.items=paletteFiltered(mentionItems(),ctx.query);renderComposerPalette();
  if(!ctx.query&&!state.capabilities){void loadCapabilitySummary().then(()=>{const current=composerPaletteContext();if(current?.trigger==='@'&&!current.query){s.items=mentionItems();renderComposerPalette()}})}
}
function handleComposerPaletteKeydown(event){
  const palette=$('composerPalette');if(!palette||palette.classList.contains('hidden'))return false;const s=composerPaletteState();if(event.key==='Escape'){closeComposerPalette();return true}if(event.key==='ArrowDown'){s.activeIndex=Math.min(Math.max(0,s.items.length-1),s.activeIndex+1);renderComposerPalette();return true}if(event.key==='ArrowUp'){s.activeIndex=Math.max(0,s.activeIndex-1);renderComposerPalette();return true}if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&s.items[s.activeIndex]){event.preventDefault();void chooseComposerPaletteItem(s.items[s.activeIndex]);return true}return false;
}

/* Capability rows double as stable anchors for slash actions. */
const renderCapabilitiesBeforePaletteAnchor=renderCapabilities;
renderCapabilities=model=>{const result=renderCapabilitiesBeforePaletteAnchor(model);document.querySelectorAll('.capability-group').forEach((node,index)=>{const group=model?.groups?.[index];if(group)node.dataset.capabilityGroup=group.id});return result};
$('prompt')?.addEventListener('input',updateComposerPalette);
// Capture palette navigation before the legacy composer Enter handler can
// submit the message behind the menu.
document.addEventListener('keydown',event=>{if(event.target===$('prompt')&&handleComposerPaletteKeydown(event))event.stopImmediatePropagation()},true);
$('prompt')?.addEventListener('keydown',event=>{if(handleComposerPaletteKeydown(event))return;if(event.key==='Escape')closeComposerPalette()});
document.addEventListener('pointerdown',event=>{if(!$('composerCard')?.contains(event.target))closeComposerPalette()});

/* Official plan mode is a persisted per-thread collaboration setting. The
 * composer pill is only visible after the official update succeeds, and the
 * same button clears the setting with collaborationMode: null. */
const PLAN_MODE_STORAGE_KEY='cweb_plan_mode_by_thread_v1';
function readPlanModeStore(){try{const value=JSON.parse(localStorage.getItem(scopedStorageKey(PLAN_MODE_STORAGE_KEY))||'{}');return value&&typeof value==='object'&&!Array.isArray(value)?value:{}}catch{return{}}}
function writePlanModeStore(){try{const entries=Object.entries(state.planModeByThread||{}).slice(-128);localStorage.setItem(scopedStorageKey(PLAN_MODE_STORAGE_KEY),JSON.stringify(Object.fromEntries(entries)))}catch{/* local persistence is optional */}}
state.planModeByThread=state.planModeByThread||readPlanModeStore();
state.planModeBusy=Boolean(state.planModeBusy);
function planModeEnabledForThread(threadId=state.currentThread?.id){const id=String(threadId||'');return Boolean(id&&state.planModeByThread?.[id]===true)}
function setPlanModeEnabled(threadId,enabled){const id=String(threadId||'');if(!id)return;if(enabled)state.planModeByThread[id]=true;else delete state.planModeByThread[id];writePlanModeStore();renderPlanModeToggle();if(composerPaletteContext())updateComposerPalette()}
function officialPlanModeValue(value){const candidates=[value?.collaborationMode,value?.collaboration_mode,value?.thread?.collaborationMode,value?.thread?.collaboration_mode,value?.threadSettings?.collaborationMode,value?.threadSettings?.collaboration_mode,value?.settings?.collaborationMode,value?.thread?.settings?.collaborationMode];const candidate=candidates.find(item=>item!==undefined);if(candidate===undefined)return null;if(candidate===null)return false;return String(candidate?.mode||'')==='plan'}
function syncPlanModeFromOfficial(value,threadId=''){const p=value?.params||value||{},id=String(threadId||p.threadId||p.thread?.id||p.threadSettings?.threadId||'');if(!id)return false;const enabled=officialPlanModeValue(p);if(enabled===null)return false;setPlanModeEnabled(id,enabled);return true}
function renderPlanModeToggle(){const node=$('planModeToggle');if(!node)return;const active=planModeEnabledForThread(),busy=Boolean(state.planModeBusy&&state.currentThread?.id),visible=active||busy,label=$('planModeLabel');node.classList.toggle('hidden',!visible);node.disabled=Boolean(state.planModeBusy);node.setAttribute('aria-hidden',String(!visible));node.setAttribute('aria-pressed',String(active));node.title=busy?tr('planModeSyncing'):tr('planModeExit');if(label)label.textContent=busy?tr('planModeSyncing'):tr('planModeLabel')}
async function toggleOfficialPlanMode(){
  closeComposerPalette();const threadId=state.currentThread?.id;if(!threadId||!requireWebWrite(threadId))return;if(state.planModeBusy)return;if(!hasRequest('thread/settings/update')){toast(tr('composerMentionUnavailable'),'warning');return}
  const enabled=!planModeEnabledForThread(threadId);state.planModeBusy=true;renderPlanModeToggle();
  const model=$('modelSelect')?.value||state.currentThread?.model||state.meta?.model||state.models?.find(m=>m.isDefault)?.id||state.models?.[0]?.id,effort=$('effortSelect')?.value||null,collaborationMode=enabled?{mode:'plan',settings:{model,reasoning_effort:effort||null}}:null;
  if(enabled&&!model){state.planModeBusy=false;renderPlanModeToggle();toast(tr('composerMentionUnavailable'),'warning');return}
  try{const result=await rpc('thread/settings/update',{threadId:String(threadId),collaborationMode});syncPlanModeFromOfficial(result,threadId);toast(tr(enabled?'composerPlanEnabled':'composerPlanDisabled'))}catch(error){toast(`${tr('sendFailed')}: ${error.message}`,'error')}finally{state.planModeBusy=false;renderPlanModeToggle()}
}
protocolWorkHandledMethods.add('thread/settings/updated');
const appendLiveBeforePlanModeState=appendLive;
appendLive=message=>{if(String(message?.method||'')==='thread/settings/updated')syncPlanModeFromOfficial(message);return appendLiveBeforePlanModeState(message)};
const appendLiveLegacyBeforePlanModeState=appendLiveLegacy;
appendLiveLegacy=message=>{if(String(message?.method||'')==='thread/settings/updated')syncPlanModeFromOfficial(message);return appendLiveLegacyBeforePlanModeState(message)};
const renderThreadBeforePlanModeState=renderThread;
renderThread=thread=>{const result=renderThreadBeforePlanModeState(thread);const tid=String(thread?.id||'');syncPlanModeFromOfficial(thread,tid);renderPlanModeToggle();return result};
const clearSelectedThreadBeforePlanModeState=clearSelectedThread;
clearSelectedThread=(threadId,options={})=>{const result=clearSelectedThreadBeforePlanModeState(threadId,options);renderPlanModeToggle();return result};
$('planModeToggle')?.addEventListener('click',()=>{void toggleOfficialPlanMode()});
renderPlanModeToggle();

/* Scoped composer state and one submission boundary for keyboard and touch. */
let draftStorage;try{draftStorage=localStorage}catch{/* storage may be blocked */}
const composerDrafts=new DraftStore(draftStorage),submissionGate=new SubmissionGate(),attachmentDrafts=new Map();
state.submissionGate=submissionGate;state.composerKey=composerKey;
const fileUploadQueue=new UploadQueue(2);
const composerRevisions=new Map(),composerEpoch=globalThis.crypto?.randomUUID?.()||String(Date.now());
function editComposerRevision(key=activeComposerScope){composerRevisions.set(key,(composerRevisions.get(key)||0)+1)}
function deliveryDraftUnedited(attempt){const key=composerKey(attempt?.threadId),revision=composerRevisions.get(key)||0;return attempt?.composerEpoch===composerEpoch?revision===Number(attempt.composerRevision||0):revision===0}
const sidebarActivity=new Map();
const sidebarTimingCache=new Map();
let sidebarTimingReads=0;
function sidebarTimingScope(){const scope=collectionScopeFromLocation();return `${scope.collection||''}:${scope.project||''}`}
function sidebarThreadWithTiming(thread){
  const id=String(thread.id||''),activity=sidebarActivity.get(id);
  if(!id||sidebarStatus(thread,activity,0,runtimeClock.now()).kind!=='running')return thread;
  const {turnId:expectedTurn,since}=sidebarTurnTiming(thread,activity);
  if(since)return thread;
  const current=sameThread(state.currentThread?.id,id)?state.currentThread:thread;
  const turn=[...(current?.turns||[])].reverse().find(t=>isActiveOfficialStatus(t.status)&&(!expectedTurn||t.id===expectedTurn));
  if(turn?.id&&epochMs(turn.startedAt))return {...thread,activeTurnId:turn.id,activeTurnStartedAt:turn.startedAt};
  const scope=sidebarTimingScope(),key=`${scope}:${id}`,cached=sidebarTimingCache.get(key),now=runtimeClock.now();
  const sameTurn=!expectedTurn||expectedTurn===(cached?.turnId||cached?.requestedTurn);
  if(!cached?.pending&&(!cached||!sameTurn||now-cached.at>60_000)&&sidebarTimingReads<2&&historyPagingAvailable()){
    const entry={at:now,pending:true,requestedTurn:expectedTurn};sidebarTimingCache.set(key,entry);sidebarTimingReads++;
    // One bounded official metadata page. Never resume, submit or hydrate work.
    void officialHistoryPage('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'summary'},{timeoutMs:10_000}).then(result=>{
      const latest=(result?.data||result?.turns||[])[0];
      if(sidebarTimingScope()!==scope||sidebarTimingCache.get(key)!==entry)return;
      const latestActivity=sidebarActivity.get(id);
      const latestThread=state.threads.find(t=>String(t.id)===id);
      const latestTurn=sidebarTurnTiming(latestThread,latestActivity).turnId;
      if(latestTurn&&latestTurn!==latest?.id)return;
      if(latest?.id&&isActiveOfficialStatus(latest.status)&&epochMs(latest.startedAt)){
        entry.turnId=latest.id;entry.startedAt=latest.startedAt;
      }
    }).catch(()=>{}).finally(()=>{entry.pending=false;sidebarTimingReads--;while(sidebarTimingCache.size>128)sidebarTimingCache.delete(sidebarTimingCache.keys().next().value);if(sidebarTimingScope()===scope)renderSidebarActivity()});
  }
  return sameTurn&&cached?.startedAt?{...thread,activeTurnId:cached.turnId,activeTurnStartedAt:cached.startedAt}:thread;
}

let collectionsSidebarActivity='idle',threadsSidebarActivity='idle';
function syncSidebarToggleActivity(){
  const kind=(collectionsSidebarActivity==='waiting'||threadsSidebarActivity==='waiting')?'waiting':((collectionsSidebarActivity==='running'||threadsSidebarActivity==='running')?'running':'');
  for(const btn of [$('menuToggle'),$('expandSidebar')]){
    if(!btn)continue;
    if(kind)btn.dataset.sidebarActivity=kind;
    else delete btn.dataset.sidebarActivity;
  }
}
window.addEventListener('cweb:collections-activity',event=>{collectionsSidebarActivity=String(event?.detail?.kind||'idle');syncSidebarToggleActivity()});

function renderSidebarActivity(){
  const waiting=new Map();for(const request of state.pendingRequests.values()){const id=String(request.params?.threadId||request.params?.thread?.id||'');if(id)waiting.set(id,(waiting.get(id)||0)+1)}
  let hasWaiting=false,hasRunning=false;
  for(const row of $('threadList')?.querySelectorAll('.thread[data-thread-id]')||[]){
    const id=row.dataset.threadId,thread=sidebarThreadWithTiming(state.threads.find(item=>String(item.id)===id)||{}),status=sidebarStatus(thread,sidebarActivity.get(id),waiting.get(id)||0,runtimeClock.now());
    if(status.kind==='waiting')hasWaiting=true;
    else if(status.kind==='running'||status.kind==='starting')hasRunning=true;
    const title=row.querySelector('.thread-title'),meta=row.querySelector('.thread-meta');if(!title||!meta)continue;
    let glyph=title.querySelector('.thread-state-glyph');if(!glyph){glyph=el('span','thread-state-glyph');glyph.setAttribute('aria-hidden','true');title.prepend(glyph)}
    glyph.dataset.state=status.kind;glyph.textContent=status.kind==='error'?'!':'';row.dataset.activity=status.kind;
    const zh=state.lang==='zh',time=shortDate(threadRecencyMs(thread,sidebarActivity.get(id)));
    let label=status.kind==='waiting'?(zh?'等待你确认':'Needs your input'):status.kind==='error'?(zh?'失败':'Failed'):status.kind==='starting'?(zh?'启动中':'Starting'):status.kind==='running'?(zh?'运行中':'Running'):'';
    if(status.kind==='running'&&status.elapsed!==null)label+=` ${humanDuration(status.elapsed*1000)||'0s'}`;
    if(status.pendingCount>1)label+=` (${status.pendingCount})`;
    const queuedCount=(state.externalPromptQueue instanceof Map&&state.externalPromptQueue.has(id))?queuedExternalPrompts(id).length:Math.max(0,Number(thread.queuedCount)||0);
    const queuedLabel=queuedCount>0?(zh?`排队 ${queuedCount}`:`Queued ${queuedCount}`):'';
    meta.textContent=[label,queuedLabel,time].filter(Boolean).join(' · ');
  }
  threadsSidebarActivity=hasWaiting?'waiting':(hasRunning?'running':'idle');
  syncSidebarToggleActivity();
}
const renderThreadsBeforeSidebarActivity=renderThreads;
renderThreads=()=>{
  const openMenu=$('threadList')?.querySelector('.thread-menu:not(.hidden)'),openId=openMenu?.closest('.thread')?.dataset.threadId;
  const focusIndex=openMenu?.contains(document.activeElement)?[...openMenu.children].indexOf(document.activeElement):-1;
  const result=renderThreadsBeforeSidebarActivity();renderSidebarActivity();
  if(openId){const menu=$('threadList')?.querySelector(`.thread[data-thread-id="${CSS.escape(openId)}"] .thread-menu`);menu?.classList.remove('hidden');if(focusIndex>=0)menu?.children[focusIndex]?.focus({preventScroll:true})}
  return result;
};
let sidebarOrderTimer=null;
function observeSidebarEvent(message){
  const params=message?.payload?.params||{},id=String(params.threadId||params.thread?.id||params.turn?.threadId||'');
  if(message?.type==='notification'&&id){
    const previous=sidebarActivity.get(id),activityAt=conversationActivityTime(message.payload,message.at||runtimeClock.now());
    const next=observeSidebarActivity(previous,message.payload);
    if(next||activityAt){
      sidebarActivity.set(id,{...next,lastActivityAt:Math.max(previous?.lastActivityAt||0,activityAt)});
      while(sidebarActivity.size>512)sidebarActivity.delete(sidebarActivity.keys().next().value);
    }
    if(activityAt&&!sidebarOrderTimer){
      sidebarOrderTimer=setTimeout(()=>{
        sidebarOrderTimer=null;
        const before=state.threads.map(t=>t.id).join('\n'),sorted=sortThreadsWithPinned(state.threads);
        // Streaming output updates dates without rebuilding an unchanged list.
        if(sorted.map(t=>t.id).join('\n')!==before){state.threads=sorted;renderThreads()}
      },1000);
    }
  }
  if(message?.type==='notification'||message?.type==='serverRequest'||message?.type==='serverRequestResolved')renderSidebarActivity();
}
const connectEventsBeforeSidebarActivity=connectEvents;
connectEvents=()=>{const result=connectEventsBeforeSidebarActivity(),es=state.eventSource;if(!es||es.__cwebSidebarActivity)return result;const previous=es.onmessage;es.onmessage=async event=>{let message;try{message=JSON.parse(event.data)}catch{}if(message)observeSidebarEvent(message);return await previous?.call(es,event)};es.__cwebSidebarActivity=true;return result};
window.setInterval(()=>{if(document.visibilityState!=='hidden')renderSidebarActivity()},1000);
let sidebarReconcileBusy=false;
async function reconcileSidebarRunningTurns(){
  if(sidebarReconcileBusy||document.hidden||!historyPagingAvailable())return;
  const scope=sidebarTimingScope();
  const pending=(state.threads||[]).filter(t=>!sameThread(t.id,state.currentThread?.id)&&sidebarStatus(t,sidebarActivity.get(String(t.id))).kind==='running');
  if(!pending.length)return;
  sidebarReconcileBusy=true;
  try{
    let index=0;
    await Promise.all(Array.from({length:Math.min(2,pending.length)},async()=>{
      for(;;){const row=pending[index++];if(!row||sidebarTimingScope()!==scope)return;
        const before=sidebarActivity.get(String(row.id)),id=sidebarTurnTiming(row,before).turnId;
        try{const page=await officialHistoryPage('thread/turns/list',{threadId:row.id,limit:6,sortDirection:'desc',itemsView:'notLoaded'},{timeoutMs:8000});
          if(sidebarTimingScope()!==scope||sidebarActivity.get(String(row.id))!==before)continue;
          const terminal=historyPageRows(page).find(t=>String(t.id)===String(id)&&sealedIsTerminalTurn(t));
          if(terminal)settleSidebarTurn(row.id,terminal);
        }catch{/* Unknown is not idle. Retry the next bounded poll. */}
      }
    }));
  }finally{sidebarReconcileBusy=false}
}
window.setInterval(()=>{void reconcileSidebarRunningTurns()},8000);

function attachmentStatusText(item){
  const size=attachmentSize(item.size),zh=state.lang==='zh';
  const label=item.remotePath?tr('attachmentUploaded'):item.uploadStatus==='uploading'?`${zh?'上传中':'Uploading'} ${Math.round((item.uploadProgress||0)*100)}%`:item.uploadStatus==='queued'?(zh?'等待上传':'Queued'):item.uploadStatus==='error'?(zh?'上传失败':'Upload failed'):tr('attachmentPending');
  return `${size} · ${label}`;
}
const disposeAttachmentBeforeCancellation=disposeAttachment;
disposeAttachment=item=>{item.uploadController?.abort();disposeAttachmentBeforeCancellation(item);item.previewUrl=''};
let activeComposerScope='',draftSaveTimer=null;
function composerKey(threadId=state.currentThread?.id){
  const scope=collectionScopeFromLocation();
  const host=state.collectionContext?.location||(scope.collection?'collection':'local');
  const key=composerScopeKey({origin:window.location.origin,host,collection:scope.collection||'',project:scope.project||'',thread:threadId||''});
  return scope.collection?`cweb:managed:${scope.collection}:_:${key}`:key;
}
function saveComposerDraft(){
  if(!activeComposerScope)return;
  const pending=state.pendingSubmission||state.preparingSubmission;
  if(pending&&!state.preparingSubmission?.confirmed&&composerKey(pending.threadId)===activeComposerScope&&!$('prompt').value&&!state.attachments.length)return;
  // A background tab may still show an older draft. Flush only local changes.
  const text=$('prompt').value,files=composerAttachmentIds();
  if(text!==(state.savedComposerText??'')){
    composerDrafts.save(activeComposerScope,text);state.savedComposerText=text;
  }
  if(files!==(state.savedComposerFiles??'')){
    attachmentDrafts.set(activeComposerScope,state.attachments);
    composerDrafts.saveAttachments(activeComposerScope,state.attachments);state.savedComposerFiles=files;
  }
}
function composerAttachmentIds(){return state.attachments.map(item=>item.uploadId||item.id||item.remotePath).join('|')}
function switchComposerDraft(threadId=state.currentThread?.id){
  const next=composerKey(threadId);if(next===activeComposerScope)return;
  if(activeComposerScope)saveComposerDraft();
  activeComposerScope=next;$('prompt').value=composerDrafts.read(next);state.attachments=attachmentDrafts.get(next)||composerDrafts.readAttachments(next);
  state.savedComposerText=$('prompt').value;state.savedComposerFiles=composerAttachmentIds();
  renderAttachments();resizePrompt();
}
function flushComposerDraft(){if(draftSaveTimer)clearTimeout(draftSaveTimer);draftSaveTimer=null;saveComposerDraft()}
$('prompt').addEventListener('input',()=>{editComposerRevision();if(draftSaveTimer)clearTimeout(draftSaveTimer);draftSaveTimer=setTimeout(flushComposerDraft,200)});
window.addEventListener('pagehide',flushComposerDraft);
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')flushComposerDraft()});
const renderThreadBeforeDrafts=renderThread;
renderThread=thread=>{flushComposerDraft();const result=renderThreadBeforeDrafts(thread);switchComposerDraft();if(!thread?.cwebHistoryPending&&sameThread(state.composerSelectionPending,thread?.id)){state.composerSelectionPending=null;renderDeliveryState();renderWriteControls()}return result};
const selectThreadBeforeDrafts=selectThread;
selectThread=async(id,options={})=>{
  const switching=!sameThread(id,state.currentThread?.id)||Boolean(state.composerSelectionPending);
  flushComposerDraft();if(switching){state.composerSelectionPending=String(id);switchComposerDraft(id);$('send').disabled=true}
  const pending=selectThreadBeforeDrafts(id,options),serial=state.threadSelectionSerial;
  try{return await pending}
  finally{if(switching&&serial===state.threadSelectionSerial&&state.composerSelectionPending===String(id)){state.composerSelectionPending=null;switchComposerDraft();renderDeliveryState();if(!$('send').dataset.deliveryPending)$('send').disabled=!canWebWrite(state.currentThread?.id)}}
};
const createThreadBeforeHomeDrafts=createThread;
createThread=async(cwd,options)=>{
  const fromHome=!state.currentThread?.id,key=activeComposerScope,text=$('prompt').value,attachments=state.attachments.slice();
  flushComposerDraft();const thread=await createThreadBeforeHomeDrafts(cwd,options);
  if(fromHome&&thread?.id&&sameThread(state.currentThread?.id,thread.id)&&(text||attachments.length)){
    switchComposerDraft();if(!$('prompt').value)$('prompt').value=text;
    if(!state.attachments.length)state.attachments=attachments.filter(item=>!item.cancelled);
    composerDrafts.clear(key);composerDrafts.saveAttachments(key,[]);attachmentDrafts.delete(key);
    saveComposerDraft();renderAttachments();resizePrompt();
  }
  return thread;
};
const goHomeBeforeDrafts=goHome;
goHome=()=>{flushComposerDraft();const result=goHomeBeforeDrafts();switchComposerDraft();return result};
$('homeButton').onclick=goHome;
const clearSelectedThreadBeforeDrafts=clearSelectedThread;
clearSelectedThread=(id,options={})=>{const current=sameThread(state.currentThread?.id,id);if(current)flushComposerDraft();const result=clearSelectedThreadBeforeDrafts(id,options);if(current)switchComposerDraft();return result};
const clearComposerBeforeDrafts=clearComposer;
clearComposer=()=>{
  const preparing=state.preparingSubmission;
  if(preparing?.scopeKey&&preparing.scopeKey!==composerKey())return;
  const key=activeComposerScope,result=clearComposerBeforeDrafts();attachmentDrafts.delete(key);
  state.savedComposerText='';state.savedComposerFiles='';
  if(!submissionGate.busy(key)&&!state.pendingSubmission){composerDrafts.clear(key);composerDrafts.saveAttachments(key,[])}
  return result;
};
const sendPromptBeforeSubmissionGate=sendPrompt;
sendPrompt=(options=null)=>{
  const preserveComposer=Boolean(options&&options.preserveComposer);
  if(state.composerSelectionPending)return Promise.resolve();
  if(state.managedThreadCreation)return state.managedThreadCreation;
  const key=composerKey();flushComposerDraft();
  return submissionGate.run(key,async()=>{
    if(key!==composerKey())return;
    const threadId=String(state.currentThread?.id||''),stored=threadId?readPendingSubmission(threadId):null;
    if(stored&&stored.threadId===threadId&&stored.status!=='retryable'&&!state.preparingSubmission){restorePendingSubmissionForThread(threadId);renderDeliveryState();return}
    const text=preserveComposer?String(options.overrideText||'').trim():$('prompt').value.trim(),attachments=preserveComposer?(Array.isArray(options.attachments)?options.attachments.slice():[]):state.attachments.slice();if(!text&&!attachments.length)return;
    const retry=!preserveComposer&&(state.delivery?.status==='retryable'&&sameThread(state.delivery.threadId,threadId)&&deliveryComposerMatches(state.delivery)?state.delivery:stored?.status==='retryable'&&deliveryComposerMatches(stored)?stored:null)||null;
    const prepared={scopeKey:key,threadId,text,attachments,attachmentsCount:attachments.length,preserveComposer,sentAt:Date.now(),knownTurnIds:new Set((state.currentThread?.turns||[]).map(turn=>String(turn.id))),clientUserMessageId:retry?.clientUserMessageId||makeClientUserMessageId(),method:retry?.method||(localWebTurnActive()?'turn/steer':'turn/start'),expectedTurnId:retry?.expectedTurnId||state.activeTurnId||'',composerEpoch,composerRevision:composerRevisions.get(key)||0,dispatched:false,confirmed:false};
    state.preparingSubmission=prepared;
    if(threadId){persistPendingSubmission(prepared,'preparing');state.delivery={status:'preparing',threadId,clientUserMessageId:prepared.clientUserMessageId};renderDeliveryState()}
    $('send').disabled=true;
    try{return await sendPromptBeforeSubmissionGate(options)}
    finally{
      if(state.preparingSubmission===prepared)state.preparingSubmission=null;
      if(!prepared.dispatched&&threadId){forgetPendingSubmissionStorage(threadId,prepared.clientUserMessageId);if(state.delivery?.clientUserMessageId===prepared.clientUserMessageId)state.delivery=null}
      if(prepared.confirmed&&!preserveComposer){
        if(deliveryDraftUnedited(prepared)&&composerDrafts.read(key).trim()===text)composerDrafts.clear(key);
        if(prepared.attachments.length){
          composerDrafts.removeAttachments(key,prepared.attachments);
          if(typeof attachmentDrafts!=='undefined'&&attachmentDrafts.has(key)){
            const keys=new Set(prepared.attachments.flatMap(item=>[item?.id,item?.uploadId,item?.remotePath]).filter(Boolean).map(String));
            const kept=(attachmentDrafts.get(key)||[]).filter(item=>![item?.id,item?.uploadId,item?.remotePath].some(v=>v&&keys.has(String(v))));
            if(kept.length)attachmentDrafts.set(key,kept);else attachmentDrafts.delete(key);
          }
        }
      }
      if(activeComposerScope===key&&($('prompt').value||state.attachments.length))saveComposerDraft();
      renderDeliveryState();
      if(!$('send').dataset.deliveryPending)$('send').disabled=!canWebWrite(state.currentThread?.id);
    }
  });
};
const rpcBeforeSubmissionConfirmation=rpc;
rpc=async(method,params={},options={})=>{
  const prepared=state.preparingSubmission,isSubmission=method==='turn/start'||method==='turn/steer';
  if(isSubmission&&prepared)prepared.dispatched=true;
  if(method==='turn/start')dispatchWebTurnStart(state.webTurnStartAttempts.get(String(params.threadId||'')),params.model);
  const result=await rpcBeforeSubmissionConfirmation(method,params,options);
  const acceptedId=method==='turn/start'?(result?.turn?.id||result?.id):result?.turnId;
  if(isSubmission&&prepared&&acceptedId){
    prepared.confirmed=true;forgetPendingSubmissionStorage(prepared.threadId,prepared.clientUserMessageId);
    if(deliveryDraftUnedited(prepared)&&composerDrafts.read(prepared.scopeKey).trim()===prepared.text.trim())composerDrafts.clear(prepared.scopeKey);
    if(prepared.attachments?.length){
      composerDrafts.removeAttachments(prepared.scopeKey,prepared.attachments);
      if(typeof attachmentDrafts!=='undefined'&&attachmentDrafts.has(prepared.scopeKey)){
        const keys=new Set(prepared.attachments.flatMap(item=>[item?.id,item?.uploadId,item?.remotePath]).filter(Boolean).map(String));
        const kept=(attachmentDrafts.get(prepared.scopeKey)||[]).filter(item=>![item?.id,item?.uploadId,item?.remotePath].some(v=>v&&keys.has(String(v))));
        if(kept.length)attachmentDrafts.set(prepared.scopeKey,kept);else attachmentDrafts.delete(prepared.scopeKey);
      }
    }
  }
  return result;
};
switchComposerDraft();

/* Small explicit bridge for the optional collection workspace UI.  The
 * collection module owns its management fetches and presentation; this
 * bridge only exposes the already-running official client boundary and the
 * scoped helpers needed to keep its state coherent. */
window.__cwebAppBridge={
  api,
  rpc,
  hasRequest,
  apiUrl:collectionScopedPath,
  storageKey:scopedStorageKey,
  getScope:()=>collectionScopeFromLocation(),
  getState:()=>state,
  getContext:()=>window.__cwebCollectionContext||{...collectionScopeFromLocation(),projectPath:state.meta?.project?.path||''},
  setCollectionContext(context){window.__cwebCollectionContext=context&&typeof context==='object'?{...context}:null;renderCollectionContext();setWorkspaceHeader(state.currentThread?.cwd||context?.projectPath||state.meta?.workspace);},
  mountThreadSection,
  newThread:()=>openNewThreadModal(),
  createCollectionThread:(collectionId,cwd)=>{
    state.archivedView=false;
    return createThread(cwd||'',{dedicatedWorkspace:false,collectionId});
  },
  selectThread:(id,options={})=>{closeMobileSidebar();return selectThread(id,options)},
  async selectCollectionThread(id){
    if(state.archivedView){state.archivedView=false;await refreshThreads()}
    closeMobileSidebar();
    return selectThread(id);
  },
  refreshThreads:()=>refreshThreads(),
  forgetDeletedCollection,
  deleteThread:(thread)=>deleteThread(thread),
  renameThread:(thread)=>renameThread(thread),
  goHome:()=>goHome(),
  closeMobileSidebar:()=>closeMobileSidebar(),
  getCurrentThreadId:()=>(!state.homeView&&state.currentThread?.id?String(state.currentThread.id):''),
  getThreads:()=>(Array.isArray(state.threads)?state.threads:[]),
  listActiveThreads:async()=>normalizeThreads(await rpc('thread/list',{limit:100,archived:false,sortKey:'updated_at',sortDirection:'desc'})),
  openExistingDirectoryConversation,
  reloadModels:()=>loadModels(),
  canWebWrite:(id=state.currentThread?.id)=>canWebWrite(id),
  ensureThreadLoaded,
  ensureVoiceThread:async()=>{
    if(!state.homeView&&state.currentThread?.id)return state.currentThread;
    return createThread('',{dedicatedWorkspace:!collectionScopeFromLocation().collection});
  },
  refreshCurrentThread:async(id)=>{
    const target=String(id||state.currentThread?.id||'');
    if(!target||state.homeView||!sameThread(target,state.currentThread?.id))return;
    await selectThread(target,{quiet:true,force:true});
  },
  copyText,
  getHistoryPagerState:()=>({fullHistoryMode:Boolean(state.fullHistoryMode),hasMore:Boolean(state.historyPager?.hasMore)}),
  toast,
};

const renderThreadBeforeNativeActivity=renderThread;
renderThread=thread=>{resetWorkerNavigation(thread?.id);const result=renderThreadBeforeNativeActivity(thread);window.dispatchEvent(new CustomEvent('cweb:thread-changed',{detail:{threadId:String(thread?.id||'')}}));return result};
const selectThreadBeforeNativeActivity=selectThread;
selectThread=async(id,options={})=>{
  // A terminal/background refresh of the previous thread must not cancel an
  // explicit navigation whose history is still loading.
  if(options.quiet&&(state.homeView||state.composerSelectionPending||(state.currentThread?.id&&!sameThread(id,state.currentThread.id))))return;
  resetWorkerNavigation(id);return selectThreadBeforeNativeActivity(id,options);
};
const clearSelectedThreadBeforeNativeActivity=clearSelectedThread;
clearSelectedThread=(id,options={})=>{const result=clearSelectedThreadBeforeNativeActivity(id,options);if(!state.currentThread){resetWorkerNavigation('');window.dispatchEvent(new CustomEvent('cweb:thread-changed',{detail:{threadId:''}}))}return result};
const appendLiveBeforeNativeActivity=appendLive;
appendLive=message=>{observeNativeWorkerLifecycle(message);return appendLiveBeforeNativeActivity(message)};
const appendLiveLegacyBeforeNativeActivity=appendLiveLegacy;
appendLiveLegacy=message=>{observeNativeWorkerLifecycle(message);return appendLiveLegacyBeforeNativeActivity(message)};
$('closeWorkerDetail')?.addEventListener('click',closeWorkerDetail);

/* Official account / quota / usage surface.  ChatGPT billing settings are
 * intentionally only linked out: App Server exposes account, rate-limit, and
 * token-activity data, but it does not expose payment or invoice controls. */
Object.assign(T.zh,{composerAccountUsage:'使用情况和计费',composerAccountUsageHint:'全渠道实时额度、Colab 显卡算力与 Codex 账户用量',accountUsageTitle:'使用情况和计费',accountUsageSubtitle:'全渠道实时额度、Colab 显卡算力与账户计费中心',accountUsageRefresh:'刷新',accountBillingSettings:'打开官方用量和账单设置',accountUsageLoading:'同步中…',accountUsageUpdated:'已更新 · {time}',accountUsageNoData:'官方接口暂未返回可显示的账户用量',accountUsageError:'部分接口读取失败：{methods}',accountUsageAccount:'账户',accountUsagePlan:'套餐',accountUsageAuth:'接入方式',accountUsageChatgpt:'ChatGPT 账户',accountUsageUnknown:'未知',accountUsageRateLimits:'Codex 额度',accountUsageRateLimitsNote:'官方额度窗口 · 百分比为当前窗口已用',accountUsagePrimary:'主要窗口',accountUsageSecondary:'次要窗口',accountUsageReset:'重置',accountUsageWindow:'窗口',accountUsageCredits:'额度余额',accountUsageUnlimited:'不限额',accountUsageUsage:'令牌用量',codexTokenUsageTitle:'令牌用量（OpenAI Codex）',accountUsageCloudSource:'云端官方接口 · 旁侧显示精确值',accountUsageLifetime:'累计令牌',accountUsagePeakDaily:'单日峰值',accountUsageStreak:'当前连续天数',accountUsageDays:'天',accountUsageDaily:'最近每日用量',accountUsageDate:'日期',accountUsageTokens:'令牌（量级 / 精确值）',accountUsageNoDaily:'官方未返回每日用量',accountUsagePeakBadge:'峰值',accountUsageOfficialNote:'所有账户、额度窗口与令牌用量均严格读取自各平台官方云端接口（未提供官方历史令牌接口的平台自动隐藏，零估算）；账单与订阅管理仍在对应官方页面。',accountUsageUnsupported:'当前官方版本未提供此账户接口'});
Object.assign(T.en,{composerAccountUsage:'Usage & billing',composerAccountUsageHint:'All-channel quotas, Colab GPU controls, and Codex account usage',accountUsageTitle:'Usage & billing',accountUsageSubtitle:'All-channel real-time quotas, Colab GPU compute, and account billing',accountUsageRefresh:'Refresh',accountBillingSettings:'Open official usage & billing settings',accountUsageLoading:'Syncing…',accountUsageUpdated:'Updated · {time}',accountUsageNoData:'The official API returned no account usage data to display',accountUsageError:'Some endpoints failed: {methods}',accountUsageAccount:'Account',accountUsagePlan:'Plan',accountUsageAuth:'Connection',accountUsageChatgpt:'ChatGPT account',accountUsageUnknown:'Unknown',accountUsageRateLimits:'Codex limits',accountUsageRateLimitsNote:'Official quota windows · percentage is used in the current window',accountUsagePrimary:'Primary window',accountUsageSecondary:'Secondary window',accountUsageReset:'Reset',accountUsageWindow:'Window',accountUsageCredits:'Credit balance',accountUsageUnlimited:'Unlimited',accountUsageUsage:'Token usage',codexTokenUsageTitle:'Token usage (OpenAI Codex)',accountUsageCloudSource:'Official cloud API · exact count shown alongside',accountUsageLifetime:'Lifetime tokens',accountUsagePeakDaily:'Peak daily',accountUsageStreak:'Current streak',accountUsageDays:'days',accountUsageDaily:'Recent daily usage',accountUsageDate:'Date',accountUsageTokens:'Tokens (scale / exact)',accountUsageNoDaily:'The official service returned no daily usage',accountUsagePeakBadge:'Peak',accountUsageOfficialNote:'All accounts, quota windows, and token counts are read strictly from official cloud APIs (hidden when an official endpoint does not exist); billing remains on each provider’s official account page.',accountUsageUnsupported:'This official version does not expose this account endpoint'});

state.accountUsage=null;
state.accountUsageLoading=null;
const OFFICIAL_ACCOUNT_SETTINGS_URL='https://chatgpt.com/#settings/Account';
const accountUsageMethods=[['account/read',{refreshToken:false}],['account/rateLimits/read',{}],['account/usage/read',{}]];
const accountUsageMethodLabel=method=>method==='account/read'?tr('accountUsageAccount'):method==='account/rateLimits/read'?tr('accountUsageRateLimits'):tr('accountUsageUsage');
const accountUsageResult=async(method,params)=>{
  if(!hasRequest(method))return{unsupported:true};
  try{return{result:await rpc(method,params)}}catch(error){return{error}}
};
function maskAccountEmail(value){const email=String(value||'').trim();if(!email)return'';const at=email.indexOf('@');if(at<=0)return email.length>4?`${email.slice(0,2)}…${email.slice(-1)}`:'•••';const local=email.slice(0,at),domain=email.slice(at);return`${local.length>2?local.slice(0,2):local.slice(0,1)}…${domain}`}
function formatAccountWindow(minutes){const value=Number(minutes);if(!Number.isFinite(value)||value<=0)return'';if(value%10080===0)return`${value/10080}${state.lang==='zh'?'周':'w'}`;if(value%1440===0)return`${value/1440}${state.lang==='zh'?'天':'d'}`;if(value%60===0)return`${value/60}${state.lang==='zh'?'小时':'h'}`;return`${value}${state.lang==='zh'?'分钟':'m'}`}
function accountUsageLimitEntries(result){const buckets=result?.rateLimitsByLimitId;if(buckets&&typeof buckets==='object'&&Object.keys(buckets).length)return Object.entries(buckets).map(([id,value])=>({id,value:value||{}}));const single=result?.rateLimits;if(single&&typeof single==='object')return[{id:single.limitId||'codex',value:single}];return[]}
function accountUsagePercent(value){const number=Number(value);return Number.isFinite(number)?Math.max(0,Math.min(100,number)):null}
function accountUsageResetText(value){const seconds=Number(value);return Number.isFinite(seconds)&&seconds>0?shortDate(seconds):''}
function accountUsageStatusText(data){const failures=Object.entries(data?.results||{}).filter(([,value])=>value?.error).map(([method])=>accountUsageMethodLabel(method));if(failures.length)return tr('accountUsageError').replace('{methods}',failures.join(state.lang==='zh'?'、':', '));const time=data?.loadedAt?shortDate(data.loadedAt/1000):'';return tr('accountUsageUpdated').replace('{time}',time||'—')}
function accountUsageCodexHost(){return $('ubPanelCodex')||$('accountUsageBody')}
function renderAccountUsageLoading(){const status=$('accountUsageStatus'),host=accountUsageCodexHost();if(status){status.className='account-usage-status ub-sync-pill';status.textContent=tr('accountUsageLoading')}if(host&&!host.children.length)host.replaceChildren(el('div','account-usage-empty',tr('accountUsageLoading')))}
function appendAccountSummaryCard(root,label,value,note=''){const card=el('div','account-summary-card');card.append(el('span','account-summary-label',label),el('strong','account-summary-value',value||'—'));if(note)card.append(el('small','account-summary-note',note));root.append(card)}
function renderAccountLimitSection(root,result){const entries=accountUsageLimitEntries(result);if(!entries.length)return;const section=el('section','account-usage-section'),head=el('div','account-usage-section-head');head.append(el('strong','account-usage-section-title',tr('accountUsageRateLimits')),el('small','',tr('accountUsageRateLimitsNote')));section.append(head);const list=el('div','account-limit-list');for(const {id,value} of entries){const primary=value?.primary||{},secondary=value?.secondary||{},percent=accountUsagePercent(primary.usedPercent),row=el('div','account-limit-row'),copy=el('div','account-limit-copy'),name=String(value?.limitName||id||tr('accountUsageUnknown')),meta=[];if(primary.windowDurationMins)meta.push(`${tr('accountUsagePrimary')} ${formatAccountWindow(primary.windowDurationMins)}`);if(primary.resetsAt)meta.push(`${tr('accountUsageReset')} ${accountUsageResetText(primary.resetsAt)}`);if(secondary.usedPercent!=null){meta.push(`${tr('accountUsageSecondary')} ${secondary.usedPercent}%`);if(secondary.windowDurationMins)meta.push(formatAccountWindow(secondary.windowDurationMins))}copy.append(el('strong','account-limit-name',name),el('small','account-limit-meta',meta.join(' · ')||tr('accountUsageUnknown')));const percentNode=el('strong','account-limit-percent',percent===null?'—':`${Math.round(percent)}%`);row.append(copy,percentNode);const bar=el('div','account-limit-bar'),fill=el('span','account-limit-fill');if(percent!==null){fill.style.width=`${percent}%`;if(percent>=90)fill.classList.add('danger');else if(percent>=70)fill.classList.add('warning')}bar.append(fill);copy.append(bar);list.append(row)}const credits=result?.rateLimits?.credits||Object.values(result?.rateLimitsByLimitId||{}).find(value=>value?.credits)?.credits;if(credits&&typeof credits==='object'){const balance=credits.unlimited?tr('accountUsageUnlimited'):credits.balance??(credits.hasCredits?tr('accountUsageUnknown'):'0');list.append(el('small','account-limit-meta',`${tr('accountUsageCredits')}: ${balance}`))}section.append(list);root.append(section)}
function formatIntuitiveTokens(value){
  const n=Number(value);
  if(!Number.isFinite(n)||n<0)return{compact:'—',exact:''};
  const exact=formatTokenCount(n);
  if(n<10_000)return{compact:exact,exact:''};
  const trimDec=s=>String(s).replace(/\.0+$/,'').replace(/(\.\d*[1-9])0+$/,'$1');
  if(state.lang==='zh'){
    if(n>=1e8){
      const yi=n/1e8;
      return{compact:`${trimDec(yi>=100?yi.toFixed(1):yi.toFixed(2))} 亿`,exact};
    }
    const wan=n/1e4;
    if(wan>=1000)return{compact:`${Math.round(wan).toLocaleString('zh-CN')} 万`,exact};
    return{compact:`${trimDec(wan>=100?wan.toFixed(1):wan.toFixed(2))} 万`,exact};
  }
  if(n>=1e9)return{compact:`${trimDec((n/1e9).toFixed(2))}B`,exact};
  if(n>=1e6)return{compact:`${trimDec((n/1e6).toFixed(1))}M`,exact};
  return{compact:`${trimDec((n/1e3).toFixed(1))}K`,exact};
}
function renderAccountTokenUsage(root,result,opts={}){
  const summary=result?.summary||{},buckets=Array.isArray(result?.dailyUsageBuckets)?result.dailyUsageBuckets:[],hasSummary=Object.values(summary).some(value=>value!=null);
  if(!hasSummary&&!buckets.length)return null;
  const section=el('section','account-usage-section account-token-section');
  if(opts.id)section.id=opts.id;
  const head=el('div','account-usage-section-head');
  head.append(el('strong','account-usage-section-title',opts.title||tr('codexTokenUsageTitle')));
  if(opts.subtitle!==false)head.append(el('small','',opts.subtitle||tr('accountUsageCloudSource')));
  section.append(head);
  if(hasSummary){
    const grid=el('div','account-token-summary');
    const tokenStat=(label,rawVal)=>{
      const fmt=formatIntuitiveTokens(rawVal);
      const node=el('span','account-token-stat');
      if(fmt.exact)node.title=fmt.exact;
      node.append(el('small','',label),el('strong','account-token-primary',fmt.compact));
      if(fmt.exact)node.append(el('em','account-token-exact',fmt.exact));
      return node;
    };
    const streakNode=el('span','account-token-stat');
    streakNode.append(el('small','',tr('accountUsageStreak')),el('strong','account-token-primary',summary.currentStreakDays==null?'—':`${summary.currentStreakDays} ${tr('accountUsageDays')}`));
    grid.append(tokenStat(tr('accountUsageLifetime'),summary.lifetimeTokens),tokenStat(tr('accountUsagePeakDaily'),summary.peakDailyTokens),streakNode);
    section.append(grid);
  }
  const table=el('table','account-usage-table');
  const thead=el('thead',''),headRow=el('tr','');
  headRow.append(el('th','',tr('accountUsageDate')),el('th','',tr('accountUsageTokens')));
  thead.append(headRow);
  table.append(thead);
  const body=el('tbody','');
  if(buckets.length){
    const recent=buckets.slice(-14);
    const maxTokens=Math.max(1,...recent.map(b=>Math.max(0,Number(b?.tokens)||0)));
    for(const bucket of recent){
      const rawTok=Math.max(0,Number(bucket?.tokens)||0);
      const fmt=formatIntuitiveTokens(rawTok);
      const ratio=maxTokens>0?Math.min(100,Math.max(rawTok>0?2:0,Math.round((rawTok/maxTokens)*100))):0;
      const isPeak=recent.length>1&&rawTok>0&&rawTok===maxTokens;
      const row=el('tr',isPeak?'is-peak-day':'');
      const dateCell=el('td','account-usage-date-cell');
      dateCell.append(el('span','account-usage-date-text',String(bucket?.startDate||'—')));
      if(isPeak)dateCell.append(el('span','account-peak-badge',tr('accountUsagePeakBadge')));
      const tokCell=el('td','account-usage-token-cell');
      if(fmt.exact)tokCell.title=fmt.exact;
      const metric=el('div','account-daily-metric');
      const bar=el('span','account-daily-bar'),fill=el('span',`account-daily-bar-fill${isPeak?' is-peak':''}`);
      fill.style.width=`${ratio}%`;
      bar.append(fill);
      const vals=el('span','account-daily-values');
      vals.append(el('strong','account-daily-compact',fmt.compact));
      if(fmt.exact)vals.append(el('small','account-daily-exact',fmt.exact));
      metric.append(bar,vals);
      tokCell.append(metric);
      row.append(dateCell,tokCell);
      body.append(row);
    }
  }else{
    const row=el('tr',''),cell=el('td','',tr('accountUsageNoDaily'));
    cell.colSpan=2;
    row.append(cell);
    body.append(row);
  }
  table.append(body);
  section.append(table);
  if(root)root.append(section);
  return section;
}
function renderAccountUsage(data,opts={}){const status=$('accountUsageStatus'),body=accountUsageCodexHost();if(!body)return;const accountResult=data?.results?.['account/read']?.result||null,account=accountResult?.account||null,limitResult=data?.results?.['account/rateLimits/read']?.result||null,usageResult=data?.results?.['account/usage/read']?.result||null,codexDisabled=Boolean(accountResult?.engineDisabled||limitResult?.engineDisabled||usageResult?.engineDisabled);body.replaceChildren();if(status){status.className='account-usage-status ub-sync-pill'+(Object.values(data?.results||{}).some(value=>value?.error)?' error':'');status.textContent=accountUsageStatusText(data)}if(!(codexDisabled&&!account)){const summary=el('div','account-summary-grid');appendAccountSummaryCard(summary,tr('accountUsageAccount'),maskAccountEmail(account?.email)||account?.type||tr('accountUsageUnknown'),account?.type==='chatgpt'?tr('accountUsageChatgpt'):account?.type||'');appendAccountSummaryCard(summary,tr('accountUsagePlan'),account?.planType||limitResult?.rateLimits?.planType||tr('accountUsageUnknown'));appendAccountSummaryCard(summary,tr('accountUsageAuth'),account?tr('available'):tr('accountUsageUnknown'),account?.type||'');if(account||limitResult||usageResult)body.append(summary);renderAccountLimitSection(body,limitResult);renderAccountTokenUsage(body,usageResult,{id:'codexTokenUsageSection',title:tr('codexTokenUsageTitle'),subtitle:tr('accountUsageCloudSource')})}else{const noteCard=el('div','account-usage-section');noteCard.append(el('small','account-limit-meta',state.lang==='zh'?'OpenAI Codex 引擎当前未启用（可选引擎），仅展示其他已登录引擎的官方云端额度。':'OpenAI Codex engine is disabled (optional). Quotas for other signed-in engines appear below.'));body.append(noteCard)}if(!body.children.length)body.append(el('div','account-usage-empty',tr('accountUsageNoData')));body.append(el('p','account-usage-note',tr('accountUsageOfficialNote')));window.dispatchEvent(new CustomEvent('cweb:account-usage-rendered',{detail:{data,force:Boolean(opts.force)}}))}
async function loadAccountUsage(force=false){if(!force&&state.accountUsage){renderAccountUsage(state.accountUsage,{force:false});return state.accountUsage}if(state.accountUsageLoading)return state.accountUsageLoading;renderAccountUsageLoading();const task=(async()=>{const results={};for(const [method,params] of accountUsageMethods)results[method]=await accountUsageResult(method,params);const data={results,loadedAt:Date.now()};state.accountUsage=data;renderAccountUsage(data,{force});return data})();state.accountUsageLoading=task;try{return await task}finally{if(state.accountUsageLoading===task)state.accountUsageLoading=null}}
function openAccountUsage(){closeComposerPalette?.();const modal=$('accountUsageModal');if(!modal)return;modal.classList.remove('hidden');modal.setAttribute('aria-hidden','false');const link=$('officialBillingLink');if(link)link.href=OFFICIAL_ACCOUNT_SETTINGS_URL;applyI18n();void loadAccountUsage(true)}
window.addEventListener('cweb:open-usage',()=>openAccountUsage());
function closeAccountUsage(){const modal=$('accountUsageModal');if(!modal)return;modal.classList.add('hidden');modal.setAttribute('aria-hidden','true')}
$('closeAccountUsage')?.addEventListener('click',closeAccountUsage);
$('refreshAccountUsage')?.addEventListener('click',()=>void loadAccountUsage(true));
$('accountUsageModal')?.addEventListener('click',event=>{if(event.target===event.currentTarget)closeAccountUsage()});
document.addEventListener('keydown',event=>{if(event.key==='Escape')closeAccountUsage()});
const appendLiveBeforeAccountUsage=appendLive;
appendLive=message=>{const result=appendLiveBeforeAccountUsage(message);const method=String(message?.method||'');if(['account/updated','account/rateLimits/updated'].includes(method)&&!$('accountUsageModal')?.classList.contains('hidden'))void loadAccountUsage(true);return result};
const appendLiveLegacyBeforeAccountUsage=appendLiveLegacy;
appendLiveLegacy=message=>{const result=appendLiveLegacyBeforeAccountUsage(message);const method=String(message?.method||'');if(['account/updated','account/rateLimits/updated'].includes(method)&&!$('accountUsageModal')?.classList.contains('hidden'))void loadAccountUsage(true);return result};
const applyI18nBeforeAccountUsage=applyI18n;
applyI18n=()=>{const result=applyI18nBeforeAccountUsage();if(state.accountUsage&&!$('accountUsageModal')?.classList.contains('hidden'))renderAccountUsage(state.accountUsage);return result};

Object.assign(T.zh,{recoverQueueDraft:'恢复草稿',queueDraftRecovered:'已恢复到输入框，可编辑后发送',queueReattach:'文字已恢复，请重新添加缺失的附件'});
Object.assign(T.en,{recoverQueueDraft:'Restore draft',queueDraftRecovered:'Draft restored. You can edit and send it.',queueReattach:'Text restored. Please reattach the missing files.'});
Object.assign(T.zh,{queueSendLabel:'排队发送',queueSendHint:'运行中发送 = 加入待发队列',queuedExternalToast:'已加入待发队列，当前轮次完成后服务端自动发送',queuedExternalStatus:'已排队 {count} 条（关页或换设备也会自动发送）：{preview}',queuedBadgeSingle:'排队中',queuedBadgeIndexed:'排队 #{index}',sendNowQueue:'立即发送',sendNowQueueHint:'当前会话已空闲，立即发送此排队消息',sendNowRunningQueueHint:'立即插入当前运行轮次并调整方向',editQueue:'重新编辑',editQueueHint:'撤回排队并放回输入框重新编辑',cancelQueue:'取消排队',queueEditedToast:'已撤回排队，内容已放回输入框可重新编辑',queueRemovedToast:'已取消排队消息',queueCancelledToast:'已取消排队，内容已放回输入框',queueStoppedToast:'当前轮次未正常完成，排队消息已放回输入框',queuePausedToast:'当前轮次未完成，排队消息已安全保留在待发队列中',externalReviewUnsupported:'外部模型不支持官方内置代码审查，请切换回 OpenAI Codex 模型。'});
Object.assign(T.en,{queueSendLabel:'Queue',queueSendHint:'Send while running = add to server queue',queuedExternalToast:'Added to server queue; sends automatically when this turn finishes',queuedExternalStatus:'{count} queued on server (auto-sends even if closed): {preview}',queuedBadgeSingle:'Queued',queuedBadgeIndexed:'Queued #{index}',sendNowQueue:'Send now',sendNowQueueHint:'Thread is idle; dispatch this queued message now',sendNowRunningQueueHint:'Steer into the active turn immediately',editQueue:'Edit',editQueueHint:'Withdraw from queue and edit in composer',cancelQueue:'Cancel',queueEditedToast:'Withdrawn from queue; ready to edit in composer',queueRemovedToast:'Queued message cancelled',queueCancelledToast:'Queue cancelled; draft restored to composer',queueStoppedToast:'Turn ended early; queued message restored to composer',queuePausedToast:'Turn stopped; queued messages remain safely in the queue',externalReviewUnsupported:'External models do not support built-in code review. Switch to an OpenAI Codex model.'});
state.tokenUsageByThread=state.tokenUsageByThread instanceof Map?state.tokenUsageByThread:new Map();
state.externalPromptQueue=state.externalPromptQueue instanceof Map?state.externalPromptQueue:new Map();
state.localQueuedAttachments=state.localQueuedAttachments instanceof Map?state.localQueuedAttachments:new Map();
function isCustomModelValue(model){return /^custom\/[^/]+\/.+/.test(String(model||''))}
function isDshModelValue(model){return /^dsh\//.test(String(model||''))}
function isExternalModelValue(model){return /^(agy|dsh|dots|muse|gemini)\//i.test(String(model||''))||isCustomModelValue(model)}
function isAgyModelValue(model){return /^agy\//.test(String(model||''))}
function renderHarnessUsage(usage){
  const node=$('harnessUsage');
  if(!node)return;
  const raw=usage?.nativeUsage;
  node.hidden=!raw;
  if(!raw){
    node.open=false;
    $('harnessUsageData').textContent='';
    return;
  }
  const wire=usage.upstream;
  const title=state.lang==='zh'?'本次调用明细':'Last request details';
  const notice=state.lang==='zh'?'部分字段不可用':'Partial metadata';
  $('harnessUsageSummary').textContent=wire?.incomplete?title+' · '+notice:title;
  $('harnessUsageData').textContent=JSON.stringify({harness:raw,...(wire?{upstream:wire}:{})},null,2);
}
function hasOfficialContextWindow(usage){
  if(!usage||usage.estimated||usage.cleared)return false;
  const snap=contextUsageSnapshot(usage);
  return Boolean(snap&&snap.percent!==null&&Number(snap.contextWindow)>0);
}
function storeThreadUsageBucket(threadId,bucket){
  const id=String(threadId||'');if(!id)return;
  state.tokenUsageByThread.delete(id);
  if(Object.keys(bucket).length){
    state.tokenUsageByThread.set(id,bucket);
    while(state.tokenUsageByThread.size>128)state.tokenUsageByThread.delete(state.tokenUsageByThread.keys().next().value);
  }
}
function effectiveThreadTokenUsage(threadId=state.currentThread?.id){
  const id=String(threadId||'');
  if(!id||state.homeView)return null;
  const selectedModel=$('modelSelect')?.value??state.currentThread?.model;
  return contextUsageForModel(state.tokenUsageByThread.get(id),selectedModel);
}
function externalEnqueueStorageKey(threadId){return submissionStorageKey(scopedStorageKey('cweb_external_enqueue_v1'),threadId)}
function externalEnqueueAttempt(threadId=state.currentThread?.id){
  const id=String(threadId||'');if(!id)return null;
  const attempts=state.externalEnqueueAttempts||(state.externalEnqueueAttempts=new Map());
  if(attempts.has(id))return attempts.get(id);
  let attempt=null;
  try{const stored=JSON.parse(localStorage.getItem(externalEnqueueStorageKey(id))||'null');if(stored?.threadId===id&&stored.clientUserMessageId&&['sending','confirming','unknown'].includes(stored.status))attempt={...stored,scope:composerKey(id),status:'confirming',confirmed:false,dispatched:true,attachments:[]}}catch{/* browser persistence is optional */}
  if(attempt?.attachmentsCount)attempt.attachments=composerDrafts.readAttachments(`${attempt.scope}:enqueue:${attempt.clientUserMessageId}`);
  attempts.set(id,attempt);return attempt;
}
function persistExternalEnqueueAttempt(attempt){
  if(!attempt)return;
  const {threadId,clientUserMessageId,sentAt,text,attachmentsCount,model,effort,composerEpoch,composerRevision}=attempt;
  // Reconciliation needs an ID, not another copy of potentially large inline
  // images. DraftStore only persists uploaded file references.
  if(attachmentsCount)composerDrafts.saveAttachments(`${attempt.scope}:enqueue:${clientUserMessageId}`,attempt.attachments);
  try{localStorage.setItem(externalEnqueueStorageKey(threadId),JSON.stringify({threadId,clientUserMessageId,sentAt,text,attachmentsCount,model,effort,composerEpoch,composerRevision,status:'confirming'}))}catch{/* keep the in-memory attempt even when browser storage is unavailable */}
}
function finishExternalEnqueueAttempt(attempt,confirmed=false){
  if(!attempt)return;
  attempt.confirmed=Boolean(confirmed);attempt.status=confirmed?'confirmed':'failed';
  if(attempt.reconcileTimer){window.clearTimeout(attempt.reconcileTimer);attempt.reconcileTimer=null}
  if(state.externalEnqueueAttempts?.get(attempt.threadId)===attempt)state.externalEnqueueAttempts.set(attempt.threadId,null);
  if(state.pendingExternalEnqueue===attempt)state.pendingExternalEnqueue=null;
  if(attempt.attachmentsCount){
    composerDrafts.saveAttachments(`${attempt.scope}:enqueue:${attempt.clientUserMessageId}`,[]);
    if(confirmed&&attempt.scope&&attempt.attachments?.length)composerDrafts.removeAttachments(attempt.scope,attempt.attachments);
  }
  try{const key=externalEnqueueStorageKey(attempt.threadId),stored=JSON.parse(localStorage.getItem(key)||'null');if(stored?.clientUserMessageId===attempt.clientUserMessageId)localStorage.removeItem(key)}catch{/* optional browser persistence */}
  if(state.delivery?.kind==='externalQueue'&&sameThread(state.delivery.threadId,attempt.threadId)&&state.delivery.clientUserMessageId===attempt.clientUserMessageId)state.delivery=null;
}
function confirmExternalEnqueueSnapshot(threadId,snapshot,attempt=externalEnqueueAttempt(threadId)){
  if(!attempt||!sameThread(attempt.threadId,threadId)||snapshot?.threadId&&!sameThread(snapshot.threadId,threadId))return false;
  const matches=item=>String(item?.clientUserMessageId||item?.id||'')===attempt.clientUserMessageId;
  const accepted=matches(snapshot?.delivery)||matches(snapshot?.entry)||(Array.isArray(snapshot?.queue)&&snapshot.queue.some(matches))||(snapshot?.reason==='dispatched'&&[snapshot.clientUserMessageId,snapshot.dispatchedId].some(id=>id&&String(id)===attempt.clientUserMessageId));
  if(!accepted)return false;
  finishExternalEnqueueAttempt(attempt,true);return true;
}
function scheduleExternalEnqueueReconciliation(attempt,delay=1500){
  if(!attempt||attempt.confirmed||attempt.status!=='confirming'||attempt.reconcileTimer||attempt.reconciling||!sameThread(attempt.threadId,state.currentThread?.id))return;
  attempt.reconcileTimer=window.setTimeout(()=>{attempt.reconcileTimer=null;if(externalEnqueueAttempt(attempt.threadId)===attempt&&sameThread(attempt.threadId,state.currentThread?.id))void refreshExternalQueue(attempt.threadId)},delay);
}
function externalEnqueueEntry(attempt){return{id:attempt.clientUserMessageId,clientUserMessageId:attempt.clientUserMessageId,text:attempt.text,attachmentsCount:attempt.attachmentsCount,model:attempt.model,effort:attempt.effort,queuedAt:attempt.sentAt}}
function externalQueueAdmissionBlocked(threadId){const native=state.pendingSubmission;return Boolean(externalEnqueueAttempt(threadId)||(native&&sameThread(native.threadId,threadId)&&['preparing','sending','confirming','unknown'].includes(native.status)))}
function queuedExternalPrompts(threadId=state.currentThread?.id){const id=String(threadId||'');return id?(state.externalPromptQueue?.get?.(id)||[]):[]}
function setServerExternalQueue(threadId,queue){
  const id=String(threadId||'');if(!id)return;
  const normalized=Array.isArray(queue)?queue.filter(item=>item&&typeof item==='object'):[];
  const pending=externalEnqueueAttempt(id);
  if(pending&&!pending.confirmed&&!normalized.some(item=>String(item?.id||item?.clientUserMessageId||'')===pending.clientUserMessageId))normalized.push(externalEnqueueEntry(pending));
  if(normalized.length)state.externalPromptQueue.set(id,normalized);
  else state.externalPromptQueue.delete(id);
  const cachedEntry=state.threadCache?.get?.(id);
  if(cachedEntry?.value){
    if(cachedEntry.value.thread&&typeof cachedEntry.value.thread==='object')cachedEntry.value.thread.externalQueue=normalized;
    else if(typeof cachedEntry.value==='object')cachedEntry.value.externalQueue=normalized;
  }
  const listed=state.threads.find(item=>sameThread(item?.id,id));
  if(listed)listed.queuedCount=normalized.length;
  if(sameThread(id,state.currentThread?.id)){
    if(state.currentThread)state.currentThread.externalQueue=normalized;
    updateStatus();renderDeliveryState();
  }
  renderSidebarActivity();
}
async function refreshExternalQueue(threadId=state.currentThread?.id){
  const id=String(threadId||'');if(!id)return[];
  const attempt=externalEnqueueAttempt(id),seqBefore=Number(state.externalQueueEventSeq||0);
  if(attempt?.reconciling)return queuedExternalPrompts(id);
  if(attempt){attempt.reconciling=true;if(attempt.reconcileTimer){window.clearTimeout(attempt.reconcileTimer);attempt.reconcileTimer=null}}
  try{
    const r=await api(`/api/external-queue?threadId=${encodeURIComponent(id)}${attempt?`&clientUserMessageId=${encodeURIComponent(attempt.clientUserMessageId)}`:''}`);
    const stillCurrent=externalEnqueueAttempt(id)===attempt;
    if(attempt && stillCurrent && !confirmExternalEnqueueSnapshot(id,r,attempt)
      && attempt.status==='confirming' && r?.threadId===id && Array.isArray(r.queue) && r.delivery===null){
      attempt.missingFromServer=true;
    }
    if(Array.isArray(r?.queue)&&Number(state.externalQueueEventSeq||0)===seqBefore&&stillCurrent){setServerExternalQueue(id,r.queue);return r.queue}
  }catch{/* optional on legacy or offline fixture */}
  finally{if(attempt){attempt.reconciling=false;if(!attempt.confirmed)scheduleExternalEnqueueReconciliation(attempt,5000)}if(sameThread(id,state.currentThread?.id))renderDeliveryState()}
  return queuedExternalPrompts(id);
}
async function recoverExternalQueueDraft(attempt){
  const id=attempt.threadId, cid=attempt.clientUserMessageId;
  if(externalEnqueueAttempt(id)!==attempt || !attempt.missingFromServer || attempt.recovering || !requireWebWrite(id))return;
  attempt.recovering=true;
  renderDeliveryState();
  try{
    const seqBefore=state.externalQueueEventSeq;
    const r=await api('/api/external-queue/recover',{method:'POST',body:JSON.stringify({threadId:id,clientUserMessageId:cid})});
    if(externalEnqueueAttempt(id)!==attempt || r?.threadId!==id || r.clientUserMessageId!==cid)return;
    if(confirmExternalEnqueueSnapshot(id,r,attempt)){
      if(seqBefore===state.externalQueueEventSeq)setServerExternalQueue(id,r.queue);
      else void refreshExternalQueue(id);
      return;
    }
    if(r.recovered!==true)return;
    const files=state.localQueuedAttachments.get(cid)||attempt.attachments||[];
    if(composerKey()===attempt.scope){
      restoreQueuedTextToComposer(attempt.text,files,{focus:true});
    }else{
      const scope=attempt.scope;
      composerDrafts.save(scope,[attempt.text,composerDrafts.read(scope)].filter(Boolean).join('\n\n'));
      const restored=[...files,...(attachmentDrafts.get(scope)||composerDrafts.readAttachments(scope))];
      attachmentDrafts.set(scope,restored);composerDrafts.saveAttachments(scope,restored);
    }
    attempt.recovered=true;
    finishExternalEnqueueAttempt(attempt);
    state.localQueuedAttachments.delete(cid);
    setServerExternalQueue(id,queuedExternalPrompts(id).filter(item=>String(item.clientUserMessageId||item.id)!==cid));
    toast(tr(files.length<attempt.attachmentsCount?'queueReattach':'queueDraftRecovered'));
  }catch(error){toast(error.message,'error')}
  finally{attempt.recovering=false;renderDeliveryState()}
}
function isExternalTurnRunning(threadId=state.currentThread?.id){
  if(!threadId||!sameThread(threadId,state.currentThread?.id))return false;
  const activeId=String(state.activeTurnId||state.officialActiveTurnId||'');
  if(activeId.startsWith('turn-ext-'))return true;
  if((localWebTurnActive()||state.officialThreadActive)&&isExternalModelValue($('modelSelect')?.value))return true;
  return false;
}
function isAnyTurnRunningForThread(threadId=state.currentThread?.id){
  if(!threadId||!sameThread(threadId,state.currentThread?.id))return false;
  if(isExternalTurnRunning(threadId))return true;
  return Boolean(localWebTurnActive()||state.officialThreadActive||state.officialActiveTurnId);
}
async function dispatchQueuedExternalPrompt(threadId=state.currentThread?.id,itemId=''){
  const id=String(threadId||'').trim(),targetKey=String(itemId||'').trim();
  if(!id||!requireWebWrite(id))return false;
  if(state.dispatchingQueueItemId)return false;
  const list=queuedExternalPrompts(id);
  const targetItem=targetKey?list.find(item=>String(item?.id||item?.clientUserMessageId||'')===targetKey):list[0];
  state.dispatchingQueueItemId=targetKey||String(targetItem?.id||targetItem?.clientUserMessageId||'__head__');
  renderDeliveryState();
  try{
    const r=await api('/api/external-queue',{
      method:'POST',
      body:JSON.stringify({action:'dispatch',threadId:id,id:targetKey}),
    });
    if(Array.isArray(r?.queue))setServerExternalQueue(id,r.queue);
    if(r?.steered){
      const steeredTurnId=String(r.turnId||state.activeTurnId||state.officialActiveTurnId||'');
      if(steeredTurnId&&!steeredTurnId.startsWith('turn-ext-')&&sameThread(id,state.currentThread?.id)&&targetItem){
        const cid=String(targetItem.clientUserMessageId||targetItem.id||'');
        const block=$('timeline')?.querySelector(`[data-turn-id="${CSS.escape(steeredTurnId)}"]`);
        const alreadyRendered=block&&[...block.querySelectorAll('.message.user.item')].some(node=>(cid&&node.dataset.clientUserMessageId===cid)||(targetItem.text&&node.textContent?.includes(String(targetItem.text).trim())));
        if(!alreadyRendered){
          const node=optimisticUser(String(targetItem.text||''),[],'steer');
          if(node){
            node.classList.remove('pending');
            if(cid)node.dataset.clientUserMessageId=cid;
          }
        }
      }
      toast(companionKeyForModel(targetItem?.model)?companionDispatchNotice(r,companionLocalize):tr('queuedDirection'));
    }else if(r?.pending){
      toast(companionDispatchNotice(r,companionLocalize),'warning');
    }
    updateStatus();renderDeliveryState();
    return Boolean(r?.dispatched);
  }catch(error){
    toast(`${tr('sendFailed')}: ${error.message}`,'error');
    return false;
  }finally{
    state.dispatchingQueueItemId='';
    renderDeliveryState();
  }
}
function restoreQueuedTextToComposer(text,restoredAttachments=[],{focus=false}={}){
  const promptEl=$('prompt');if(!promptEl)return;
  const clean=String(text||'').trim();
  const current=promptEl.value.trim();
  if(clean&&!current.includes(clean)){
    promptEl.value=[clean,current].filter(Boolean).join('\n\n');
  }
  if(restoredAttachments.length){
    state.attachments=[...restoredAttachments,...state.attachments].map(ensureAttachmentPreview);
    renderAttachments();
  }
  if(!activeComposerScope)activeComposerScope=composerKey();
  editComposerRevision();
  resizePrompt();flushComposerDraft();
  if(focus){
    try{
      promptEl.focus();
      const end=promptEl.value.length;
      promptEl.setSelectionRange?.(end,end);
    }catch{/* focus is optional in headless tests */}
  }
}
async function cancelQueuedExternalPrompts(threadId=state.currentThread?.id,{itemId='',restore=true,focus=false,reason='manual'}={}){
  const id=String(threadId||''),list=queuedExternalPrompts(id),targetId=String(itemId||'').trim();
  const localMatches=targetId?list.filter(item=>String(item?.id||item?.clientUserMessageId||'')===targetId):list;
  if(!localMatches.length&&!targetId)return false;
  try{
    const query=`threadId=${encodeURIComponent(id)}${targetId?`&id=${encodeURIComponent(targetId)}`:''}`;
    const r=await api(`/api/external-queue?${query}`,{method:'DELETE'});
    const removed=Array.isArray(r?.removed)&&r.removed.length?r.removed:localMatches;
    const nextQueue=Array.isArray(r?.queue)?r.queue:(targetId?list.filter(item=>String(item?.id||item?.clientUserMessageId||'')!==targetId):[]);
    setServerExternalQueue(id,nextQueue);
    const restoredAttachments=[];
    const texts=[];
    for(const item of removed){
      const cid=String(item?.clientUserMessageId||item?.id||'');
      const cachedAtt=cid?state.localQueuedAttachments.get(cid):null;
      if(cid)state.localQueuedAttachments.delete(cid);
      if(restore){
        if(cachedAtt?.length){
          restoredAttachments.push(...cachedAtt);
          texts.push(String(item?.text||''));
        }else{
          texts.push(String(item?.text||item?.input?.[0]?.text||''));
        }
      }
    }
    if(restore&&sameThread(id,state.currentThread?.id)){
      restoreQueuedTextToComposer(texts.filter(Boolean).join('\n\n'),restoredAttachments,{focus});
    }
    const toastKey=reason==='stopped'?'queueStoppedToast':(restore?'queueEditedToast':'queueRemovedToast');
    toast(tr(toastKey),reason==='stopped'?'warning':'info');
    return true;
  }catch(error){
    toast(`${tr('sendFailed')}: ${error.message}`,'error');
    return false;
  }
}
async function enqueueExternalPrompt(threadId,text,attachments,options=null){
  const preserveComposer=Boolean(options&&options.preserveComposer);
  const id=String(threadId||''),workspace=currentAttachmentWorkspace(),scope=composerKey(id);
  if(externalQueueAdmissionBlocked(id)){renderDeliveryState();return}
  const revision=composerRevisions.get(scope)||0,model=$('modelSelect')?.value||'',effort=$('effortSelect')?.value||'';
  const turnTier=selectedTurnTier(model);
  const needsUpload=attachments.some(item=>!item?.remotePath);
  $('send').disabled=true;
  let clientUserMessageId='',optimisticAdded=false,pendingEnqueue=null;
  try{
    if(needsUpload){$('statusLine').textContent=tr('uploadingAttachments');await uploadAttachments(attachments,workspace)}
    if(composerKey()!==scope||externalQueueAdmissionBlocked(id))return;
    clientUserMessageId=makeClientUserMessageId();
    const input=buildTurnInput(text,attachments,{model});
    const hasAuthority=typeof state==='object'?state?.planModeAuthority?.get?.(String(id)):null;
    const queuePlanActive=hasAuthority
      ?hasAuthority.mode==='plan'
      :(typeof planModeEnabledForThread==='function'&&planModeEnabledForThread(id));
    const queueCollab=queuePlanActive&&(typeof hasRequest!=='function'||hasRequest('thread/settings/update'))
      ?(typeof buildCollaborationMode==='function'
        ?buildCollaborationMode('plan',model,effort)
        :{mode:'plan',settings:{model,reasoning_effort:effort||null}})
      :null;
    const payload={
      threadId:id,
      clientUserMessageId,
      text,
      input,
      attachmentsCount:attachments.length,
      model,
      effort,
      ...(turnTier?{serviceTierForTurn:turnTier}:{}),
      ...(queueCollab?{collaborationMode:queueCollab}:{}),
      ...(reasoningVisible()&&hasRequestField('turn/start','summary')?{summary:'auto'}:{}),
    };
    if(attachments.length){
      state.localQueuedAttachments.set(clientUserMessageId,attachments.slice());
      while(state.localQueuedAttachments.size>32)state.localQueuedAttachments.delete(state.localQueuedAttachments.keys().next().value);
    }
    pendingEnqueue={threadId:id,clientUserMessageId,scope,text,attachments:attachments.slice(),attachmentsCount:attachments.length,model,effort,payload,sentAt:Date.now(),status:'sending',confirmed:false,dispatched:false,composerEpoch,composerRevision:revision};
    state.externalEnqueueAttempts.set(id,pendingEnqueue);
    state.pendingExternalEnqueue=pendingEnqueue;
    persistExternalEnqueueAttempt(pendingEnqueue);
    if(state.delivery?.status==='retryable'&&sameThread(state.delivery.threadId,id)){
      forgetPendingSubmissionStorage(id,state.delivery.clientUserMessageId);
      state.delivery=null;
    }
    const optimisticEntry=externalEnqueueEntry(pendingEnqueue);
    const priorQueue=queuedExternalPrompts(id);
    if(!priorQueue.some(item=>String(item?.id||item?.clientUserMessageId||'')===clientUserMessageId)){
      setServerExternalQueue(id,[...priorQueue,optimisticEntry]);
      optimisticAdded=true;
    }
    if(!preserveComposer&&composerKey()===scope&&deliveryDraftUnedited(pendingEnqueue)){
      clearComposer();composerDrafts.clear(scope);composerDrafts.saveAttachments(scope,[]);attachmentDrafts.delete(scope);
      pendingEnqueue.composerCleared=true;
    }
    const seqBefore=Number(state.externalQueueEventSeq||0);
    pendingEnqueue.dispatched=true;
    const r=await api('/api/external-queue',{method:'POST',body:JSON.stringify(payload)});
    if(!pendingEnqueue.confirmed&&(!r?.ok||!confirmExternalEnqueueSnapshot(id,r,pendingEnqueue)))throw Object.assign(new Error('Incomplete external queue acknowledgment'),{status:502,code:'CWEB_INVALID_RESPONSE'});
    if(Array.isArray(r?.queue)&&Number(state.externalQueueEventSeq||0)===seqBefore)setServerExternalQueue(id,r.queue);
    updateStatus();renderDeliveryState();
    toast(tr('queuedExternalToast'));
  }catch(error){
    // HTTP and SSE may settle in either order. Acceptance is monotonic, and
    // an absent queue entry can mean immediate dispatch rather than rejection.
    if(pendingEnqueue?.confirmed||pendingEnqueue?.recovered)return;
    if(pendingEnqueue?.dispatched&&isUncertainSendError(error)){
      pendingEnqueue.status='confirming';pendingEnqueue.error=String(error?.message||'');
      persistExternalEnqueueAttempt(pendingEnqueue);renderDeliveryState();scheduleExternalEnqueueReconciliation(pendingEnqueue);
      toast(tr('sendConfirming'),'warning');return;
    }
    if(pendingEnqueue)finishExternalEnqueueAttempt(pendingEnqueue);
    if(clientUserMessageId)state.localQueuedAttachments.delete(clientUserMessageId);
    if(optimisticAdded&&clientUserMessageId){
      setServerExternalQueue(id,queuedExternalPrompts(id).filter(item=>String(item?.id||item?.clientUserMessageId||'')!==clientUserMessageId));
      if(pendingEnqueue?.composerCleared){
        if(composerKey()===scope)restoreQueuedTextToComposer(text,attachments);
        else{const existing=composerDrafts.read(scope);composerDrafts.save(scope,[text,existing].filter(Boolean).join('\n\n'));const restored=[...attachments,...(attachmentDrafts.get(scope)||composerDrafts.readAttachments(scope))];attachmentDrafts.set(scope,restored);composerDrafts.saveAttachments(scope,restored)}
      }
    }
    toast(`${tr('sendFailed')}: ${error.message}`,'error');
  }finally{
    if(!$('send').dataset.deliveryPending)$('send').disabled=!canWebWrite(state.currentThread?.id);
    renderDeliveryState();
  }
}
function handleServerModelSettingsEvent(payload){
  if(!payload||typeof payload!=='object')return;
  state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
  const settings=payload.settings&&typeof payload.settings==='object'?payload.settings:null;
  if(payload.scopeKey&&settings?.model)state.serverModelSettings.scopes[String(payload.scopeKey)]=settings;
  if(payload.threadId){
    const tid=String(payload.threadId);
    if(settings)state.serverModelSettings.threads[tid]=settings;
    else delete state.serverModelSettings.threads[tid];
    if(sameThread(tid,state.currentThread?.id)&&state.currentThread){
      if(settings?.model)state.currentThread.model=settings.model;
      if(settings?.effort!==undefined)state.currentThread.reasoningEffort=settings.effort;
      state.currentThread.pinned=Boolean(settings?.pinned);
      state.currentThread.pinnedAt=settings?.pinned?Number(settings.pinnedAt||0):0;
    }
    const listed=state.threads.find(item=>sameThread(item?.id,tid));
    if(listed){
      if(settings?.model)listed.model=settings.model;
      if(settings?.effort!==undefined)listed.reasoningEffort=settings.effort;
      listed.pinned=Boolean(settings?.pinned);
      listed.pinnedAt=settings?.pinned?Number(settings.pinnedAt||0):0;
    }
    if(typeof sortThreadsWithPinned==='function')state.threads=sortThreadsWithPinned(state.threads);
    renderThreads();
  }
  if(Date.now()-Number(state.controlChangeAt||0)>800){
    renderModelControls();updateStatus();renderContextUsage();
  }
}
function handleServerExternalQueueEvent(payload){
  if(!payload||typeof payload!=='object')return;
  const tid=String(payload.threadId||'');if(!tid)return;
  state.externalQueueEventSeq=Number(state.externalQueueEventSeq||0)+1;
  if(payload.clientUserMessageId)state.localQueuedAttachments.delete(String(payload.clientUserMessageId));
  confirmExternalEnqueueSnapshot(tid,payload);
  setServerExternalQueue(tid,Array.isArray(payload.queue)?payload.queue:[]);
  if((payload.reason==='stopped'||payload.reason==='paused'||payload.reason==='error')&&sameThread(tid,state.currentThread?.id)){
    if(payload.abortedDraftText)restoreQueuedTextToComposer(payload.abortedDraftText);
    const msg=payload.reason==='error'
      ?`${tr('sendFailed')}: ${payload.error||''}`
      :(payload.reason==='paused'?tr('queuePausedToast'):tr('queueStoppedToast'));
    toast(msg,payload.reason==='error'?'error':'warning');
  }
}
function forgetDeletedCollection({id,deletedThreadIds=[]}){
  const removed=new Set(deletedThreadIds.filter(Boolean).map(String));
  // Switch first, because navigating away flushes the previous draft.
  if(!state.homeView&&removed.has(String(state.currentThread?.id||'')))goHome();
  for(const tid of removed){
    const key=composerKey(tid);
    composerDrafts.clear(key);composerDrafts.saveAttachments(key,[]);
    attachmentDrafts.delete(key);composerRevisions.delete(key);sidebarActivity.delete(tid);
    invalidateThreadHistory(tid);forgetPendingSubmissionStorage(tid);forgetOfficialPlansForThread(tid);
    if(readLocalTurnMarker()?.threadId===tid)forgetLocalTurn(tid);
    try{
      localStorage.removeItem(externalEnqueueStorageKey(tid));
      if(localStorage.getItem(scopedStorageKey(LAST_THREAD_KEY))===tid)clearRememberedThread();
    }catch{/* Browser storage may be disabled. */}
  }
  if(id)try{
    for(const key of Object.keys(localStorage))if(key.startsWith('cweb:managed:'+id+':'))localStorage.removeItem(key);
  }catch{/* Browser storage may be disabled. */}
}

async function reconcileDeletedDrafts(keys){
  if(!Array.isArray(keys)||!keys.length||!globalThis.crypto?.subtle)return;
  const deleted=new Set(keys),threads=new Set(),collections=new Set();
  const draftPrefix=composerDrafts.key(composerKey('_home')).slice(0,-'_home'.length);
  const enqueuePrefix=externalEnqueueStorageKey('_home').slice(0,-'_home'.length);
  const deliveryPrefix=submissionStorageKey(scopedStorageKey(DELIVERY_STORAGE_KEY),'_home').slice(0,-'_home'.length);
  for(const key of Object.keys(localStorage)){
    if(key.startsWith('cweb:managed:'))collections.add(key.split(':')[2]);
    for(const prefix of [draftPrefix,enqueuePrefix,deliveryPrefix]){
      if(key.startsWith(prefix))try{threads.add(decodeURIComponent(key.slice(prefix.length).split(':')[0]))}catch{}
    }
  }
  threads.add(localStorage.getItem(scopedStorageKey(LAST_THREAD_KEY)));
  threads.add(readLocalTurnMarker()?.threadId);
  for(const snapshot of Object.values(readOfficialPlanStore()))threads.add(snapshot?.threadId);
  const matches=async key=>{
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
    return deleted.has(Array.from(new Uint8Array(digest,0,16),b=>b.toString(16).padStart(2,'0')).join(''));
  };
  const removed=[];
  for(const tid of threads)if(tid&&await matches('thread:'+tid))removed.push(tid);
  if(removed.length)forgetDeletedCollection({deletedThreadIds:removed});
  for(const id of collections)if(id&&await matches('collection:'+id))forgetDeletedCollection({id});
}

function installSyncAndQueueBridge(es){
  if(!es||es.__cwebSyncQueueBridge)return;
  const previous=es.onmessage;
  es.onmessage=async event=>{
    let message=null;try{message=JSON.parse(event.data)}catch{}
    if(message?.type==='modelSettingsChanged'){handleServerModelSettingsEvent(message.payload);return}
    if(message?.type==='connected')void reconcileDeletedDrafts(message.payload?.deletedBrowserKeys).catch(()=>{});
    if(message?.type==='collectionsChanged'){
      const p=message.payload||{};
      if(p.action==='deleted')forgetDeletedCollection(p);
      if(['deleted','threadDetached','threadAttached','renamed'].includes(p.action)){
        if(p.threadId)invalidateThreadCache(p.threadId);
        for(const id of p.deletedThreadIds||p.collection?.threadIds||[])invalidateThreadCache(id);
        void refreshThreads();
      }
      window.dispatchEvent(new CustomEvent('cweb:collections-changed',{detail:p}));
      return;
    }
    if(message?.type==='externalQueueChanged'){handleServerExternalQueueEvent(message.payload);return}
    const res=await previous?.call(es,event);
    if(message?.type==='connected'&&!state.homeView&&state.currentThread?.id)void refreshExternalQueue(state.currentThread.id);
    return res;
  };
  es.__cwebSyncQueueBridge=true;
}
const connectEventsBeforeSyncAndQueue=connectEvents;
connectEvents=()=>{
  const result=connectEventsBeforeSyncAndQueue();
  installSyncAndQueueBridge(state.eventSource);
  return result;
};
installSyncAndQueueBridge(state.eventSource);
window.addEventListener('cweb:models-rendered',()=>renderContextUsage());
const renderContextUsageBeforeOfficialOnly=renderContextUsage;
renderContextUsage=()=>{
  const root=$('contextUsage');if(!root)return;
  const tid=String(state.currentThread?.id||'');
  const resolved=effectiveThreadTokenUsage(tid);
  state.tokenUsage=resolved;
  state.tokenUsageThreadId=resolved?tid:null;
  renderHarnessUsage(resolved);
  if(!hasOfficialContextWindow(resolved)&&!resolved?.nativeUsage){
    if(!root.classList.contains('hidden')){
      root.classList.add('hidden');
      root.classList.remove('unknown','warning','danger');
      root.removeAttribute('aria-label');
      for(const field of ['Percent','Summary','Used','RemainingValue','LimitValue'])$('contextUsage'+field).textContent='—';
      $('contextUsageTotal').textContent='';
      $('contextUsageFill').style.width='0%';
    }
    root.open=false;
    return;
  }
  return renderContextUsageBeforeOfficialOnly();
};
$('modelSelect')?.addEventListener('change',()=>{updateStatus();renderContextUsage()});
$('effortSelect')?.addEventListener('change',()=>{renderContextUsage()});
window.addEventListener('cweb:models-rendered',renderSpeedTier);
window.addEventListener('cweb:dots-binding', ({ detail }) => {
  if (detail.availabilityChanged && state.models?.some(m => companionKeyForModel(modelId(m)) === 'dots')) {
    renderModelControls();
  }
});
$('modelSelect').addEventListener('change',renderSpeedTier);
$('speedTierSelect').addEventListener('change',event=>{
  const select=event.currentTarget, key=scopedStorageKey('cweb_speed_tier_v1')+':'+select.dataset.model;
  try{if(select.value)localStorage.setItem(key,select.value);else localStorage.removeItem(key)}catch{}
  renderSpeedTier();
});
function observeThreadTokenUsageAndModel(message){
  const method=String(message?.method||''),p=message?.params||{};
  if(method==='turn/started'){
    const tid=String(p.threadId||p.thread?.id||p.turn?.threadId||state.currentThread?.id||'');
    const turnId=String(p.turn?.id||p.turnId||'');
    if(tid&&turnId&&sameThread(tid,state.currentThread?.id)&&Array.isArray(state.currentThread?.turns)){
      for(const prev of state.currentThread.turns){
        const pid=String(prev?.id||'');
        if(pid&&pid!==turnId&&isActiveOfficialStatus(prev.status)){
          prev.status='completed';
          closeAutomaticWorkGroups(pid);
        }
      }
    }
    if(tid&&turnId.startsWith('turn-ext-')&&sameThread(tid,state.currentThread?.id)){
      if(state.currentThread&&Array.isArray(state.currentThread.turns)&&!state.currentThread.turns.some(item=>String(item?.id||'')===turnId)){
        state.currentThread.turns.push(p.turn||{id:turnId,status:'inProgress',items:[]});
      }
      rememberLocalTurn(tid,turnId);
      state.activeTurnId=turnId;
    }
    const startedModel=String(p.turn?.model||p.model||'');
    if(tid&&startedModel){
      state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
      const prev=state.serverModelSettings.threads[tid]||{};
      state.serverModelSettings.threads[tid]={...prev,model:startedModel,effort:String(p.turn?.effort||p.effort||''),updatedAt:Date.now()};
      if(sameThread(tid,state.currentThread?.id)&&state.currentThread){state.currentThread.model=startedModel;renderModelControls()}
    }
    return;
  }
  if(method==='thread/settings/updated'){
    const tid=String(p.threadId||p.thread?.id||'');
    const updatedModel=String(p.threadSettings?.model||p.collaborationMode?.settings?.model||'');
    const updatedEffort=String(p.threadSettings?.effort||p.collaborationMode?.settings?.reasoning_effort||'');
    const hasCollab=Object.hasOwn(p,'collaborationMode')||Object.hasOwn(p,'collaboration_mode')||Object.hasOwn(p.threadSettings||{},'collaborationMode');
    const nextCollab=hasCollab?(p.collaborationMode??p.collaboration_mode??p.threadSettings?.collaborationMode??null):undefined;
    const cachedEntry=tid?state.threadCache?.get?.(tid):null;
    const cachedThread=cachedEntry?.value?.thread||(cachedEntry?.value?.turns?cachedEntry.value:null);
    const listed=tid?state.threads.find(item=>sameThread(item?.id,tid)):null;
    const targets=[tid&&sameThread(tid,state.currentThread?.id)?state.currentThread:null,listed,cachedThread];
    for(const target of targets){
      if(!target)continue;
      if(hasCollab){
        if(nextCollab&&String(nextCollab.mode||'')==='plan')target.collaborationMode=nextCollab;
        else delete target.collaborationMode;
      }
      if(updatedModel){
        target.model=updatedModel;
        if(updatedEffort)target.reasoningEffort=updatedEffort;
        if(!hasCollab&&target.collaborationMode?.mode==='plan'){
          target.collaborationMode={...target.collaborationMode,settings:{...(target.collaborationMode.settings||{}),model:updatedModel,reasoning_effort:updatedEffort||null}};
        }
      }
    }
    if(tid&&updatedModel){
      state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
      const prev=state.serverModelSettings.threads[tid]||{};
      state.serverModelSettings.threads[tid]={...prev,model:updatedModel,effort:updatedEffort,updatedAt:Date.now()};
      if(sameThread(tid,state.currentThread?.id)&&state.currentThread){
        renderModelControls();renderContextUsage();
      }
    }
    return;
  }
  if(method==='thread/tokenUsage/updated'){
    const tid=String(p.threadId||p.thread?.id||state.currentThread?.id||''),usage=p.tokenUsage||p.usage||null;
    if(!tid||!usage)return;
    if(usage.engine==='agy'&&p.agyQuota?.windows?.length){
      const platforms=window.__cwebPlatformUsage||{};
      if((platforms.agy?.at||0)<p.agyQuota.at){
        const agy={...platforms.agy,...p.agyQuota};
        window.dispatchEvent(new CustomEvent('cweb:external-auth-updated',{detail:{usage:{...platforms,agy}}}));
      }
    }
    const incoming=indexContextUsage(usage);
    if(Object.keys(incoming).length){
      const bucket=Object.assign(indexContextUsage(state.tokenUsageByThread.get(tid)),incoming);
      storeThreadUsageBucket(tid,bucket);
    }
    if(sameThread(tid,state.currentThread?.id))renderContextUsage();
  }else if(method==='thread/reverted'||method==='thread/deleted'){
    const tid=String(p.threadId||p.thread?.id||'');if(!tid)return;
    state.tokenUsageByThread.delete(tid);
    state.externalPromptQueue.delete(tid);
    if(sameThread(tid,state.currentThread?.id)){state.tokenUsage=null;state.tokenUsageThreadId=null;renderContextUsage();renderDeliveryState()}
  }
}
const appendLiveBeforeParityBoundary=appendLive;
appendLive=message=>{observeThreadTokenUsageAndModel(message);return appendLiveBeforeParityBoundary(message)};
const appendLiveLegacyBeforeParityBoundary=appendLiveLegacy;
appendLiveLegacy=message=>{observeThreadTokenUsageAndModel(message);return appendLiveLegacyBeforeParityBoundary(message)};
const renderDeliveryStateBeforeExternalQueue=renderDeliveryState;
renderDeliveryState=()=>{
  const preNode=$('deliveryStatus'),preTid=String(state.currentThread?.id||'');
  const enqueue=externalEnqueueAttempt(preTid);
  if(enqueue){state.delivery={kind:'externalQueue',status:enqueue.status,threadId:preTid,clientUserMessageId:enqueue.clientUserMessageId};scheduleExternalEnqueueReconciliation(enqueue)}
  else if(state.delivery?.kind==='externalQueue')state.delivery=null;
  const preActiveDelivery=Boolean(state.delivery&&['preparing','sending','confirming','unknown','retryable'].includes(state.delivery.status)&&(!preTid||sameThread(state.delivery.threadId,preTid)));
  const queued=preTid?queuedExternalPrompts(preTid):[];
  const showQueued=Boolean(preNode&&preTid&&(!preActiveDelivery||enqueue)&&queued.length);
  const isRunning=Boolean(preTid&&isAnyTurnRunningForThread(preTid));
  const canDispatch=Boolean(showQueued&&canWebWrite(preTid));
  const showRecovery=enqueue?.missingFromServer && enqueue.status==='confirming';
  const activeCompanion=showQueued&&isRunning?$('timeline')?.querySelector?.('.companion-task-run-card[data-companion-done="0"]')?.dataset.companion:'';
  const queueSig=showQueued?`${preTid}|${state.lang}|${activeCompanion}|${canDispatch?'dispatch':'readonly'}|${isRunning?'running':'idle'}|${state.dispatchingQueueItemId||''}|${enqueue?.clientUserMessageId||''}:${enqueue?.status||''}:${Boolean(showRecovery)}:${Boolean(enqueue?.recovering)}|${queued.map(item=>`${item?.model}:${item?.id||item?.clientUserMessageId||''}:${item?.deliveryStatus||''}:${item?.text||''}`).join('\x1f')}`:'';
  if(showQueued&&preNode.dataset?.queueSig===queueSig&&preNode.classList?.contains?.('queued')&&preNode.childElementCount===queued.length){
    preNode.setAttribute('aria-hidden','false');
    const send=$('send'),composer=$('prompt');
    if(enqueue){if(send){send.disabled=true;send.dataset.deliveryPending='1'}if(composer)composer.dataset.delivery='pending';return}
    if(send?.dataset?.deliveryPending==='1'){delete send.dataset.deliveryPending;send.disabled=!canWebWrite(state.currentThread?.id)}
    if(composer?.dataset?.delivery)delete composer.dataset.delivery;
    return;
  }
  const result=renderDeliveryStateBeforeExternalQueue(),node=$('deliveryStatus'),tid=String(state.currentThread?.id||'');
  if(!node||!tid){if(node?.dataset?.queueSig)delete node.dataset.queueSig;return result}
  if(!showQueued){if(node.dataset?.queueSig)delete node.dataset.queueSig;return result}
  node.className='delivery-status pending queued';
  node.dataset.queueSig=queueSig;
  node.setAttribute('aria-hidden','false');
  const multi=queued.length>1;
  const rows=queued.map((item,idx)=>{
    const itemId=String(item?.id||item?.clientUserMessageId||'');
    const pendingItem=enqueue?.clientUserMessageId===itemId||item.deliveryStatus==='unknown';
    const row=el('div','queued-delivery-row');
    const copy=el('div','queued-delivery-copy');
    copy.title=tr('editQueueHint');
    copy.onclick=()=>{if(!pendingItem)void cancelQueuedExternalPrompts(tid,{itemId,restore:true,focus:true,reason:'manual'})};
    if(pendingItem)copy.setAttribute('aria-disabled','true');
    const badgeText=pendingItem?tr(enqueue?.status==='sending'?'sendPendingShort':'sendUnknownShort'):multi?tr('queuedBadgeIndexed').replace('{index}',String(idx+1)):tr('queuedBadgeSingle');
    const badge=el('span','queued-delivery-badge',badgeText);
    const previewText=shortText(item?.text||tr('attachmentUploaded'),80);
    const label=el('span','queued-delivery-text',previewText);
    copy.append(badge,label);
    const actions=el('div','queued-delivery-actions');
    if(canDispatch&&showRecovery&&enqueue.clientUserMessageId===itemId){
      const recover=el('button','queue-action-button primary queue-recover-button',tr('recoverQueueDraft'));
      recover.type='button';recover.disabled=Boolean(enqueue.recovering);
      recover.onclick=()=>void recoverExternalQueueDraft(enqueue);
      actions.append(recover);row.append(copy,actions);return row;
    }
    const companion=companionKeyForModel(item.model);
    if(canDispatch&&companion&&(!isRunning||activeCompanion===companion)){
      appendQueueActions(actions,{
        itemId,tr:companionLocalize,running:isRunning,pending:Boolean(pendingItem||state.dispatchingQueueItemId),
        onAction:action=>{
          if(action==='dispatch')return dispatchQueuedExternalPrompt(tid,itemId);
          const restore=action==='edit';
          return cancelQueuedExternalPrompts(tid,{itemId,restore,focus:restore,reason:'manual'});
        },
      });
      row.append(copy,actions);
      return row;
    }
    if(canDispatch){
      const sendNowBtn=el('button','queue-action-button primary queue-send-now-button',tr('sendNowQueue'));
      sendNowBtn.type='button';
      sendNowBtn.title=isRunning&&(companion||activeCompanion)
        ? companionLocalize('停止当前轮次并切换模型发送','Stop this turn and send with the other model')
        : isRunning?tr('sendNowRunningQueueHint'):tr('sendNowQueueHint');
      sendNowBtn.disabled=Boolean(state.dispatchingQueueItemId||pendingItem);
      sendNowBtn.onclick=()=>{void dispatchQueuedExternalPrompt(tid,itemId)};
      actions.append(sendNowBtn);
    }
    const editBtn=el('button','queue-action-button queue-edit-button',tr('editQueue'));
    editBtn.type='button';
    editBtn.disabled=Boolean(pendingItem);
    editBtn.title=tr('editQueueHint');
    editBtn.onclick=()=>{void cancelQueuedExternalPrompts(tid,{itemId,restore:true,focus:true,reason:'manual'})};
    const cancelBtn=el('button','queue-action-button subtle queue-cancel-button',tr('cancelQueue'));
    cancelBtn.type='button';
    cancelBtn.disabled=Boolean(pendingItem);
    cancelBtn.onclick=()=>{void cancelQueuedExternalPrompts(tid,{itemId,restore:false,reason:'manual'})};
    actions.append(editBtn,cancelBtn);
    row.append(copy,actions);
    return row;
  });
  node.replaceChildren(...rows);
  return result;
};
const updateStatusBeforeExternalQueue=updateStatus;
updateStatus=()=>{
  const result=updateStatusBeforeExternalQueue();
  if(!state.meta)return result;
  const tid=String(state.currentThread?.id||''),runningForQueue=Boolean(tid&&isAnyTurnRunningForThread(tid)&&!window.__cwebDirectSteerMode),queuedCount=queuedExternalPrompts(tid).length;
  if(runningForQueue){
    const mode=$('composerMode');if(mode){mode.textContent=tr('queueSendLabel');mode.classList.remove('hidden')}
    const hint=$('composerHint');if(hint)hint.textContent=tr('queueSendHint');
    const send=$('send');if(send)send.setAttribute('aria-label',tr('queueSendLabel'));
  }
  if(queuedCount>0){
    const currentLine=String($('statusLine')?.textContent||'');
    const badge=`${queuedCount} ${tr('workQueued')}`;
    if(!currentLine.includes(badge))setHeaderStatus([currentLine,badge].filter(Boolean).join(' · '));
    renderDeliveryState();
  }
  renderContextUsage();
  return result;
};
function invalidCompanionDraft(attachments){
  if(!companionKeyForModel($('modelSelect')?.value))return false;
  const problem=companionAttachmentError(attachments,companionLocalize);
  if(problem)toast(problem,'warning');
  return Boolean(problem);
}
const steerPromptBeforeExternalQueue=steerPrompt;
steerPrompt=async(text,attachments,options=null)=>{
  if(invalidCompanionDraft(attachments||[]))return;
  const threadId=String(state.currentThread?.id||'');
  if(externalQueueAdmissionBlocked(threadId)){renderDeliveryState();return}
  if(threadId&&isAnyTurnRunningForThread(threadId)&&!window.__cwebDirectSteerMode){
    await enqueueExternalPrompt(threadId,text,attachments,options);
    return;
  }
  return steerPromptBeforeExternalQueue(text,attachments,options);
};
const sendPromptBeforeExternalQueue=sendPrompt;
sendPrompt=async(options=null)=>{
  const preserveComposer=Boolean(options&&options.preserveComposer);
  if(state.composerSelectionPending||state.managedThreadCreation)return sendPromptBeforeExternalQueue(options);
  if(invalidCompanionDraft(preserveComposer?(options.attachments||[]):state.attachments))return;
  const threadId=String(state.currentThread?.id||'');
  if(externalQueueAdmissionBlocked(threadId)){renderDeliveryState();return}
  if(threadId&&isAnyTurnRunningForThread(threadId)&&!window.__cwebDirectSteerMode){
    if(!requireWebWrite(threadId))return;
    const key=composerKey();flushComposerDraft();
    return submissionGate.run(key,async()=>{
      if(key!==composerKey()||externalQueueAdmissionBlocked(threadId))return;
      const text=preserveComposer?String(options.overrideText||'').trim():$('prompt').value.trim(),attachments=preserveComposer?(Array.isArray(options.attachments)?options.attachments.slice():[]):state.attachments.slice();
      if(!text&&!attachments.length)return;
      await enqueueExternalPrompt(threadId,text,attachments,{preserveComposer});
    });
  }
  return sendPromptBeforeExternalQueue(options);
};
const renderThreadBeforeParityBoundary=renderThread;
renderThread=thread=>{
  const tid=String(thread?.id||'');
  if(tid){
    storeThreadUsageBucket(tid,threadContextUsage(thread,state.tokenUsageByThread.get(tid)));
    if(Array.isArray(thread?.externalQueue))setServerExternalQueue(tid,thread.externalQueue);
    else void refreshExternalQueue(tid);
  }
  const result=renderThreadBeforeParityBoundary(thread);
  if(tid&&state.currentThread){
    const inferred=String(inferActiveTurnId(state.currentThread)||'');
    if(inferred.startsWith('turn-ext-')){rememberLocalTurn(tid,inferred);state.activeTurnId=inferred}
    else if(!thread.cwebHistoryPending&&!inferred&&!state.activeTurnId&&!state.officialActiveTurnId){
      const marker=readLocalTurnMarker();
      if(sameThread(state.localTurnThreadId,tid)||sameThread(marker?.threadId,tid))forgetLocalTurn(tid);
    }
  }
  renderModelControls();
  updateStatus();
  renderContextUsage();
  renderDeliveryState();
  return result;
};
const rpcBeforeParityBoundary=rpc;
rpc=async(method,params={},options={})=>{
  if(method==='review/start'){
    const selectedModel=String($('modelSelect')?.value||''),currentCollab=state.currentThread?.collaborationMode?.mode==='plan'?String(state.currentThread?.collaborationMode?.settings?.model||''):'';
    if(isExternalModelValue(selectedModel)||isExternalModelValue(currentCollab)){
      throw Object.assign(new Error(tr('externalReviewUnsupported')),{status:400,code:'EXTERNAL_REVIEW_UNSUPPORTED'});
    }
  }
  if(method==='turn/start'&&params?.threadId&&params?.model){
    const tid=String(params.threadId),model=String(params.model),effort=String(params.effort||'');
    state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
    const prev=state.serverModelSettings.threads[tid]||{};
    state.serverModelSettings.threads[tid]={...prev,model,effort,updatedAt:Date.now()};
    if(sameThread(tid,state.currentThread?.id)&&state.currentThread){
      state.currentThread.model=model;
      if(effort)state.currentThread.reasoningEffort=effort;
    }
    const listed=state.threads.find(item=>sameThread(item?.id,tid));
    if(listed){listed.model=model;if(effort)listed.reasoningEffort=effort}
  }
  return rpcBeforeParityBoundary(method,params,options);
};

/* Sealed Plan-mode boundary.
 *
 * The official settings update response is intentionally empty in the
 * current App Server schema.  A successful official RPC is still an
 * authoritative write acknowledgement; thread/settings/updated remains the
 * preferred live reconciliation event.  This matters for idempotent writes:
 * the official runtime may not emit a second notification when the thread is
 * already in the requested mode.
 * Normal turns also carry an explicit collaboration mode, preventing a
 * stale browser-only flag from silently re-entering Plan mode.
 */
const CWEB_SEALED_PLAN_ACK_TIMEOUT_MS=10000;
state.planModeAuthority=state.planModeAuthority instanceof Map?state.planModeAuthority:new Map();
state.planModeAuthorityRevision=state.planModeAuthorityRevision instanceof Map?state.planModeAuthorityRevision:new Map();
state.planModeWaiters=state.planModeWaiters instanceof Map?state.planModeWaiters:new Map();
state.planModeTransition=state.planModeTransition instanceof Map?state.planModeTransition:new Map();
state.planModeObservedMessages=state.planModeObservedMessages instanceof WeakSet?state.planModeObservedMessages:new WeakSet();

function cwebSealedRemovePlanWaiter(threadId,waiter){
  const id=String(threadId||''),list=state.planModeWaiters.get(id);if(!list)return false;
  const index=list.indexOf(waiter);if(index<0)return false;list.splice(index,1);
  if(list.length)state.planModeWaiters.set(id,list);else state.planModeWaiters.delete(id);
  return true;
}
function cwebSealedResolvePlanWaiters(snapshot){
  const id=String(snapshot?.threadId||''),list=state.planModeWaiters.get(id);if(!id||!list?.length)return;
  const remaining=[];
  for(const waiter of list){
    if(snapshot.revision>waiter.minRevision&&snapshot.mode===waiter.mode){clearTimeout(waiter.timer);waiter.resolve(snapshot)}
    else remaining.push(waiter);
  }
  if(remaining.length)state.planModeWaiters.set(id,remaining);else state.planModeWaiters.delete(id);
}
function cwebSealedPlanAckWaiter(threadId,mode,minRevision){
  const id=String(threadId||''),current=state.planModeAuthority.get(id);
  if(current&&current.revision>minRevision&&current.mode===mode)return{promise:Promise.resolve(current),cancel(){}};
  let record=null,rejectPromise=null;
  const promise=new Promise((resolve,reject)=>{rejectPromise=reject;record={id,mode,minRevision,resolve,reject,timer:null}});
  record.timer=setTimeout(()=>{if(cwebSealedRemovePlanWaiter(id,record))rejectPromise(Object.assign(new Error(tr('planModeSyncFailed')),{code:'PLAN_MODE_UNCONFIRMED'}))},CWEB_SEALED_PLAN_ACK_TIMEOUT_MS);
  const list=state.planModeWaiters.get(id)||[];list.push(record);state.planModeWaiters.set(id,list);
  return{
    promise,
    cancel(reason=new Error(tr('planModeSyncFailed'))){
      if(!cwebSealedRemovePlanWaiter(id,record))return;
      clearTimeout(record.timer);rejectPromise(reason);
    },
  };
}
function cwebSealedObservePlanMode(value,fallbackThreadId=''){
  const snapshot=extractPlanModeState(value,fallbackThreadId);if(!snapshot)return false;
  if(value&&typeof value==='object'){if(state.planModeObservedMessages.has(value))return true;state.planModeObservedMessages.add(value)}
  const id=String(snapshot.threadId),revision=Number(state.planModeAuthorityRevision.get(id)||0)+1;
  const authoritative={...snapshot,revision,observedAt:Date.now()};
  state.planModeAuthority.set(id,authoritative);state.planModeAuthorityRevision.set(id,revision);
  const p=value?.params&&typeof value.params==='object'?value.params:value;
  const cachedEntry=state.threadCache?.get?.(id);
  const cachedThread=cachedEntry?.value?.thread||(cachedEntry?.value?.turns?cachedEntry.value:null);
  const listed=state.threads?.find?.(item=>String(item?.id||'')===id);
  for(const target of [state.currentThread&&String(state.currentThread.id||'')===id?state.currentThread:null,listed,cachedThread]){
    if(!target)continue;
    if(authoritative.enabled){
      const rawModel=p?.collaborationMode?.settings?.model||p?.thread?.collaborationMode?.settings?.model||p?.threadSettings?.collaborationMode?.settings?.model||target.collaborationMode?.settings?.model||target.model||$?.('modelSelect')?.value||state.meta?.model||'';
      const rawEffort=p?.collaborationMode?.settings?.reasoning_effort??p?.thread?.collaborationMode?.settings?.reasoning_effort??p?.threadSettings?.collaborationMode?.settings?.reasoning_effort??target.collaborationMode?.settings?.reasoning_effort??target.reasoningEffort??($?.('effortSelect')?.value||null);
      target.collaborationMode={mode:'plan',settings:{model:String(rawModel),reasoning_effort:rawEffort||null}};
    }else{
      delete target.collaborationMode;
    }
  }
  setPlanModeEnabled(id,authoritative.enabled);cwebSealedResolvePlanWaiters(authoritative);return true;
}
function cwebSealedCommitAcceptedPlanMode(threadId,mode){
  return cwebSealedObservePlanMode({threadId,collaborationMode:{mode,settings:{}}},threadId);
}

const cwebSealedPreviousSyncPlanModeFromOfficial=syncPlanModeFromOfficial;
syncPlanModeFromOfficial=(value,threadId='')=>cwebSealedObservePlanMode(value,threadId)||cwebSealedPreviousSyncPlanModeFromOfficial(value,threadId);
const cwebSealedPreviousPlanModeEnabledForThread=planModeEnabledForThread;
planModeEnabledForThread=(threadId=state.currentThread?.id)=>{
  const id=String(threadId||''),authority=state.planModeAuthority.get(id);
  return authority?authority.enabled:cwebSealedPreviousPlanModeEnabledForThread(threadId);
};

const cwebSealedPreviousEnsureThreadLoaded=ensureThreadLoaded;
ensureThreadLoaded=async(...args)=>{const result=await cwebSealedPreviousEnsureThreadLoaded(...args);cwebSealedObservePlanMode(result,args[0]);return result};

toggleOfficialPlanMode=async()=>{
  closeComposerPalette();const threadId=state.currentThread?.id;if(!threadId||!requireWebWrite(threadId)||state.planModeBusy)return;
  if(!hasRequest('thread/settings/update')){toast(tr('composerMentionUnavailable'),'warning');return}
  const id=String(threadId),enabled=planModeEnabledForThread(id),desiredMode=enabled?'default':'plan';
  const model=$('modelSelect')?.value||state.currentThread?.model||state.meta?.model||state.models?.find(m=>m.isDefault)?.id||state.models?.[0]?.id,effort=$('effortSelect')?.value||null;
  let waiter=null;
  const minRevision=Number(state.planModeAuthorityRevision.get(id)||0);
  state.planModeTransition.set(id,{mode:desiredMode,minRevision,startedAt:Date.now()});state.planModeBusy=true;renderPlanModeToggle();toast(tr('planModeSyncing'));
  try{
    await ensureThreadLoaded(id);
    const result=await rpc('thread/settings/update',{threadId:id,collaborationMode:buildCollaborationMode(desiredMode,model,effort)});
    // The RPC already has a network deadline. Only start confirmation after
    // it returns, so slow resume/settings requests cannot expire this waiter.
    if(!cwebSealedObservePlanMode(result,id))cwebSealedCommitAcceptedPlanMode(id,desiredMode);
    waiter=cwebSealedPlanAckWaiter(id,desiredMode,minRevision);
    await waiter.promise;toast(tr(desiredMode==='plan'?'composerPlanEnabled':'composerPlanDisabled'));
  }catch(error){
    if(waiter){waiter.cancel(error);await waiter.promise.catch(()=>{})}
    const message=error?.code==='PLAN_MODE_UNCONFIRMED'?error.message:`${tr('sendFailed')}: ${error?.message||error}`;toast(message,'error');
  }finally{state.planModeTransition.delete(id);state.planModeBusy=false;renderPlanModeToggle()}
};

const cwebSealedPreviousRpc=rpc;
rpc=async(method,params={},options={})=>{
  const input=params&&typeof params==='object'?params:{};
  if(method==='turn/start'&&hasRequest('thread/settings/update')&&input.threadId&&!Object.hasOwn(input,'collaborationMode')){
    const id=String(input.threadId),mode=planModeEnabledForThread(id)?'plan':'default';
    const model=input.model||(String(state.currentThread?.id)===id&&state.currentThread?.model)||state.meta?.model||state.models?.find(m=>m.isDefault)?.id||state.models?.[0]?.id;
    const effort=input.effort??input.reasoning_effort??$('effortSelect')?.value??null;
    if(model)params={...input,collaborationMode:buildCollaborationMode(mode,model,effort)};
  }
  return cwebSealedPreviousRpc(method,params,options);
};

renderPlanModeToggle();

/* ============================================================================
 * Conversation Pin-to-Top & External/New Thread Preservation
 * ============================================================================ */
function isThreadPinned(threadOrId){
  const tid=typeof threadOrId==='object'?String(threadOrId?.id||''):String(threadOrId||'');
  if(!tid)return false;
  const saved=state.serverModelSettings?.threads?.[tid];
  if(saved&&typeof saved.pinned==='boolean')return saved.pinned;
  if(typeof threadOrId==='object'&&typeof threadOrId?.pinned==='boolean')return threadOrId.pinned;
  const listed=state.threads?.find(item=>sameThread(item?.id,tid));
  return Boolean(listed?.pinned);
}
function threadPinnedAt(threadOrId){
  const tid=typeof threadOrId==='object'?String(threadOrId?.id||''):String(threadOrId||'');
  if(!tid)return 0;
  const saved=state.serverModelSettings?.threads?.[tid];
  if(saved?.pinned&&Number(saved.pinnedAt)>0)return Number(saved.pinnedAt);
  if(typeof threadOrId==='object'&&Number(threadOrId?.pinnedAt)>0)return Number(threadOrId.pinnedAt);
  const listed=state.threads?.find(item=>sameThread(item?.id,tid));
  return Number(listed?.pinnedAt||0);
}
function sortThreadsWithPinned(list){
  if(!Array.isArray(list))return[];
  return list.slice().map(item=>{
    if(!item||typeof item!=='object')return item;
    const pinned=isThreadPinned(item);
    const pinnedAt=pinned?threadPinnedAt(item):0;
    item.pinned=pinned;
    item.pinnedAt=pinnedAt;
    return item;
  }).sort((a,b)=>{
    const ap=a?.pinned?1:0,bp=b?.pinned?1:0;
    if(ap!==bp)return bp-ap;
    if(ap&&bp){
      const at=timestampMs(a?.pinnedAt),bt=timestampMs(b?.pinnedAt);
      if(bt!==at)return bt-at;
    }
    return compareThreadRecency({...a,lastActivityAt:sidebarActivity.get(String(a?.id))?.lastActivityAt||a?.lastActivityAt},{...b,lastActivityAt:sidebarActivity.get(String(b?.id))?.lastActivityAt||b?.lastActivityAt});
  });
}
async function togglePinThread(thread){
  const tid=String(thread?.id||'');if(!tid)return;
  const nextPinned=!isThreadPinned(tid),now=Date.now();
  state.serverModelSettings=state.serverModelSettings||{scopes:{},threads:{}};
  const prev=state.serverModelSettings.threads[tid]||{};
  if(nextPinned)state.serverModelSettings.threads[tid]={...prev,pinned:true,pinnedAt:now,updatedAt:now};
  else if(prev.model)state.serverModelSettings.threads[tid]={...prev,pinned:false,pinnedAt:0,updatedAt:now};
  else delete state.serverModelSettings.threads[tid];
  const listed=state.threads.find(item=>sameThread(item?.id,tid));
  if(listed){listed.pinned=nextPinned;listed.pinnedAt=nextPinned?now:0}
  if(sameThread(tid,state.currentThread?.id)&&state.currentThread){
    state.currentThread.pinned=nextPinned;state.currentThread.pinnedAt=nextPinned?now:0;
  }
  state.threads=sortThreadsWithPinned(state.threads);
  state.openThreadMenuId=null;
  renderThreads();
  try{
    await api('/api/thread-pin',{method:'POST',body:JSON.stringify({threadId:tid,pinned:nextPinned})});
    toast(nextPinned?(state.lang==='zh'?'已置顶会话':'Conversation pinned'):(state.lang==='zh'?'已取消置顶':'Conversation unpinned'));
  }catch(error){
    toast(`${tr('sendFailed')}: ${error.message}`,'error');
  }
}
const MOBILE_THREAD_LIST_PAGE_SIZE=8;
const DESKTOP_THREAD_LIST_PAGE_SIZE=12;
state.threadListPage=Number(state.threadListPage||1);
state.threadListManualPage=Boolean(state.threadListManualPage);
state.lastFollowedThreadId=String(state.lastFollowedThreadId||'');
state.lastThreadSearchQuery=String(state.lastThreadSearchQuery||'');
state.lastThreadArchivedView=Boolean(state.lastThreadArchivedView);

function threadListPageSize(){
  return window.matchMedia?.('(max-width:760px)')?.matches?MOBILE_THREAD_LIST_PAGE_SIZE:DESKTOP_THREAD_LIST_PAGE_SIZE;
}
const refreshThreadsBeforePinAndPreserve=refreshThreads;
refreshThreads=async(...args)=>{
  const currentBefore=!state.homeView&&state.currentThread?.id?state.currentThread:null;
  const result=await refreshThreadsBeforePinAndPreserve(...args);
  if(currentBefore?.id&&Boolean(currentBefore.archived)===Boolean(state.archivedView)&&!state.threads.some(item=>sameThread(item?.id,currentBefore.id))){
    state.threads.unshift(currentBefore);
  }
  state.threads=sortThreadsWithPinned(state.threads);
  const cur=!state.homeView&&state.currentThread;
  const listed=cur&&state.threads.find(item=>sameThread(item?.id,cur.id));
  if(listed&&(cur.collectionId!==listed.collectionId||cur.collectionName!==listed.collectionName)){
    cur.collectionId=listed.collectionId;
    cur.collectionName=listed.collectionName;
    invalidateThreadCache(cur.id);
    setWorkspaceHeader(cur.cwd||state.meta?.workspace);
    window.dispatchEvent(new CustomEvent('cweb:thread-changed',{detail:{threadId:cur.id}}));
  }
  renderThreads();
  return result;
};
const selectThreadBeforeThreadListPaging=selectThread;
selectThread=async(id,options={})=>{
  if(!sameThread(id,state.currentThread?.id)){
    state.threadListManualPage=false;
    state.lastFollowedThreadId='';
  }
  return selectThreadBeforeThreadListPaging(id,options);
};
const renderThreadsBeforePinFeature=renderThreads;
renderThreads=()=>{
  const fullSorted=sortThreadsWithPinned(state.threads.filter(thread=>typeof thread.archived!=='boolean'||thread.archived===Boolean(state.archivedView)));
  state.threads=fullSorted;
  const q=$('threadSearch')?.value.trim().toLowerCase()||'';
  const view=Boolean(state.archivedView);
  if(q!==state.lastThreadSearchQuery||view!==state.lastThreadArchivedView){
    state.lastThreadSearchQuery=q;
    state.lastThreadArchivedView=view;
    state.threadListPage=1;
    state.threadListManualPage=false;
  }
  const filtered=fullSorted.filter(t=>{
    // Collection threads live inside their inline collapsible collection in the sidebar
    // unless the user is actively searching or viewing archived sessions.
    if(!q&&!view&&t?.collectionId)return false;
    return !q||threadTitle(t).toLowerCase().includes(q)||String(t?.id||'').toLowerCase().includes(q)||String(t?.collectionName||'').toLowerCase().includes(q);
  });
  const pageSize=threadListPageSize();
  const totalPages=Math.max(1,Math.ceil(filtered.length/pageSize));
  const activeId=!state.homeView&&state.currentThread?.id?String(state.currentThread.id):'';
  const activeIdx=activeId?filtered.findIndex(t=>sameThread(t?.id,activeId)):-1;
  const activePage=activeIdx>=0?Math.floor(activeIdx/pageSize)+1:0;
  if(activeId!==state.lastFollowedThreadId){
    state.lastFollowedThreadId=activeId;
    state.threadListManualPage=false;
  }
  if(activePage>0&&!state.threadListManualPage){
    state.threadListPage=activePage;
  }
  const page=Math.min(Math.max(1,Number(state.threadListPage||1)),totalPages);
  state.threadListPage=page;
  const pageItems=filtered.slice((page-1)*pageSize,page*pageSize);

  let result;
  state.threads=pageItems;
  try{
    result=renderThreadsBeforePinFeature();
  }finally{
    state.threads=fullSorted;
    window.dispatchEvent(new CustomEvent('cweb:threads-updated',{detail:{threads:fullSorted,currentThreadId:!state.homeView&&state.currentThread?.id?String(state.currentThread.id):''}}));
  }
  const listRoot=$('threadList');if(!listRoot)return result;
  for(const row of listRoot.querySelectorAll('.thread[data-thread-id]')){
    const tid=String(row.dataset.threadId||'');
    const thread=fullSorted.find(item=>sameThread(item?.id,tid))||(sameThread(state.currentThread?.id,tid)?state.currentThread:null);
    if(!thread)continue;
    const pinned=isThreadPinned(thread);
    const sandboxInfo=sandboxInfoForThread(thread);
    row.classList.toggle('pinned',pinned);
    row.classList.toggle('is-sandbox',Boolean(sandboxInfo));
    const titleNode=row.querySelector('.thread-title');
    if(titleNode&&sandboxInfo){
      const frag=document.createDocumentFragment();
      if(pinned){
        const pBadge=el('span','thread-pin-badge','📌');
        pBadge.title=state.lang==='zh'?'已置顶':'Pinned';
        frag.append(pBadge);
      }
      frag.append(el('span','thread-title-text',threadTitle(thread)));
      const sBadge=el('span','thread-sandbox-badge');
      sBadge.title=tr('sandboxBadgeTitle');
      sBadge.setAttribute('aria-label',tr('newSandbox'));
      sBadge.append(createSandboxHourglassIcon(11));
      frag.append(sBadge);
      titleNode.replaceChildren(frag);
    }else if(titleNode&&!titleNode.querySelector('.thread-pin-badge')&&pinned){
      const badge=el('span','thread-pin-badge','📌');
      badge.title=state.lang==='zh'?'已置顶':'Pinned';
      titleNode.prepend(badge);
    }
    const menuWrap=row.querySelector('.thread-menu-wrap');
    if(thread.collectionId&&thread.collectionName){
      const metaRow=row.querySelector('.thread-meta');
      if(metaRow&&!metaRow.querySelector('.thread-collection-tag')){
        const tag=el('span','thread-collection-tag',`📁 ${thread.collectionName}`);
        tag.title=thread.collectionName;
        metaRow.append(tag);
      }
    }
    if(menuWrap&&!menuWrap.querySelector('.thread-pin-button')){
      const pinBtn=el('button','thread-pin-button'+(pinned?' active':''),'📌');
      pinBtn.type='button';
      const pinLabel=pinned?(state.lang==='zh'?'取消置顶':'Unpin'):(state.lang==='zh'?'置顶会话':'Pin to top');
      pinBtn.title=pinLabel;
      pinBtn.setAttribute('aria-label',pinLabel);
      pinBtn.setAttribute('aria-pressed',pinned?'true':'false');
      pinBtn.onclick=event=>{event.stopPropagation();void togglePinThread(thread)};
      menuWrap.insertBefore(pinBtn,menuWrap.firstChild);
    }
    const menu=row.querySelector('.thread-menu');
    const menuTrigger=menuWrap?.querySelector('.thread-menu-button');
    if(menu&&menuTrigger)menuTrigger.addEventListener('click',()=>{
      if(menu.classList.contains('hidden'))return;
      const area=(row.closest('.sidebar-content')||listRoot).getBoundingClientRect();
      const anchor=menuTrigger.getBoundingClientRect();
      const above=anchor.top-Math.max(0,area.top)-6;
      const below=Math.min(innerHeight,area.bottom)-anchor.bottom-6;
      const upwards=below<menu.scrollHeight+6&&above>below;
      menu.style.top=upwards?'auto':'calc(100% + 3px)';
      menu.style.bottom=upwards?'calc(100% + 3px)':'auto';
      menu.style.maxHeight=Math.max(44,upwards?above:below)+'px';
      menu.style.overflowY='auto';
    });
    if(menu&&!state.archivedView&&!thread.collectionId&&!sandboxInfo&&!thread.source?.subagent
       &&!menu.querySelector('.thread-menu-move')){
      const move=el('button','thread-menu-action thread-menu-move',state.lang==='zh'?'移入集合':'Move to collection');
      move.type='button';
      move.setAttribute('role','menuitem');
      move.disabled=!canWebWrite(tid)||isActiveOfficialStatus(thread.status)||state.threadOperationBusy?.has(tid);
      move.onclick=event=>{
        event.stopPropagation();
        menu.classList.add('hidden');
        void window.__cwebCollectionsController?.openMoveDialog(thread,threadTitle(thread));
      };
      menu.insertBefore(move,menu.querySelector('.danger'));
    }
    if(menu&&!menu.querySelector('.thread-menu-pin')){
      const pinLabel=pinned?(state.lang==='zh'?'取消置顶':'Unpin'):(state.lang==='zh'?'置顶会话':'Pin to top');
      const itemBtn=el('button','thread-menu-action thread-menu-pin',pinLabel);
      itemBtn.type='button';
      itemBtn.setAttribute('role','menuitem');
      itemBtn.onclick=event=>{event.stopPropagation();void togglePinThread(thread)};
      menu.insertBefore(itemBtn,menu.firstChild);
    }
  }
  if(totalPages>1){
    const pager=el('nav','thread-list-pager');
    pager.setAttribute('aria-label',state.lang==='zh'?'会话列表分页':'Conversation list pagination');
    const prevBtn=el('button','thread-pager-btn prev',state.lang==='zh'?'‹ 上一页':'‹ Prev');
    prevBtn.type='button';
    prevBtn.disabled=page<=1;
    prevBtn.onclick=event=>{
      event.stopPropagation();
      if(page<=1)return;
      state.threadListPage=page-1;
      state.threadListManualPage=true;
      renderThreads();
      listRoot.closest('.sidebar-content')?.scrollTo?.({top:0,behavior:'smooth'});
    };
    const showLocate=activePage>0&&activePage!==page;
    const infoLabel=state.lang==='zh'
      ?(showLocate?`${page} / ${totalPages} · 定位当前`:`第 ${page} / ${totalPages} 页 (${filtered.length})`)
      :(showLocate?`${page} / ${totalPages} · Locate active`:`Page ${page} / ${totalPages} (${filtered.length})`);
    const infoBtn=el('button','thread-pager-info'+(showLocate?' can-locate':''),infoLabel);
    infoBtn.type='button';
    infoBtn.disabled=!showLocate;
    if(showLocate){
      infoBtn.title=state.lang==='zh'?`跳转到当前会话所在页（第 ${activePage} 页）`:`Jump to active conversation (page ${activePage})`;
      infoBtn.onclick=event=>{
        event.stopPropagation();
        state.threadListPage=activePage;
        state.threadListManualPage=false;
        renderThreads();
      };
    }
    const nextBtn=el('button','thread-pager-btn next',state.lang==='zh'?'下一页 ›':'Next ›');
    nextBtn.type='button';
    nextBtn.disabled=page>=totalPages;
    nextBtn.onclick=event=>{
      event.stopPropagation();
      if(page>=totalPages)return;
      state.threadListPage=page+1;
      state.threadListManualPage=true;
      renderThreads();
      listRoot.closest('.sidebar-content')?.scrollTo?.({top:0,behavior:'smooth'});
    };
    pager.append(prevBtn,infoBtn,nextBtn);
    listRoot.append(pager);
  }
  return result;
};
window.matchMedia?.('(max-width:760px)')?.addEventListener?.('change',()=>{
  renderThreads();
});

// Native Harness request/retry events describe waiting, not useful task progress.
const externalRetryProgress=new Map();
function renderExternalRetryProgress(){
  const threadId=String(state.currentThread?.id||''),turnId=String(state.activeTurnId||state.officialActiveTurnId||'');
  const turn=state.currentThread?.turns?.find(row=>String(row.id)===turnId);
  const progress=externalRetryProgress.has(`${threadId}:${turnId}`)?externalRetryProgress.get(`${threadId}:${turnId}`):turn?.progress;
  if(!turnId)return;
  if(progress?.kind==='background'){
    const parts=[];
    if(progress.children)parts.push(state.lang==='zh'?`${progress.children} 个子任务运行中`:`${progress.children} subagents running`);
    if(progress.jobs)parts.push(state.lang==='zh'?`${progress.jobs} 个后台任务运行中`:`${progress.jobs} background jobs running`);
    if(progress.goal)parts.push(state.lang==='zh'?`自主目标 ${progress.round}/${progress.maxRounds}`:`Goal ${progress.round}/${progress.maxRounds}`);
    setHeaderStatus(parts.join(' · '));
    return;
  }
  if(progress?.kind==='companion'){
    const name=companionProviderDisplay(progress.companion);
    setHeaderStatus(progress.statusText?`${name} · ${progress.statusText}`:`${name} · ${companionLocalize('处理中…','Working…')}`);
    return;
  }
  if(progress?.kind==='model-wait'){
    setHeaderStatus(state.lang==='zh'?'本地模型处理中，等待输出':'Local model processing; waiting for output');
    return;
  }
  if(progress?.kind!=='retry')return;
  const labels=state.lang==='zh'?{INITIALIZE:'Harness 启动超时，正在重试',RATE_LIMIT:'上游限流，正在重试',TIMEOUT:'上游响应超时，正在重试',TRANSPORT:'连接中断，正在重试'}:{INITIALIZE:'Harness startup timed out; retrying',RATE_LIMIT:'Upstream rate limited; retrying',TIMEOUT:'Upstream timed out; retrying',TRANSPORT:'Connection interrupted; retrying'};
  const text=labels[progress.code]||(state.lang==='zh'?'上游请求失败，正在重试':'Upstream request failed; retrying');
  setHeaderStatus(`${text} · ${progress.retry}${progress.maxRetries?`/${progress.maxRetries}`:''}`);
}
const updateStatusBeforeExternalRetry=updateStatus;
updateStatus=()=>{const result=updateStatusBeforeExternalRetry();renderExternalRetryProgress();return result};
const appendLiveBeforeExternalRetry=appendLive;
appendLive=message=>{
  if((message?.method==='item/started'||message?.method==='item/completed')&&message.params?.item?.type==='companionRun'){
    const p=message.params||{},item=p.item,tid=String(p.threadId||state.currentThread?.id||''),turnId=String(p.turnId||state.activeTurnId||state.officialActiveTurnId||'');
    if(belongsHere(p)){
      const old=item.id?findItem(item.id,p.turnId||p.turn?.id):null;
      if(old&&old.classList.contains('companion-task-run-card')){
        rememberLiveTurnItem(tid,turnId,item);
        patchCompanionRunNode(old,item);
        rememberLive(old,item);
        scrollBottom();
        return;
      }
    }
  }
  if(message?.method==='cweb/companionStream'){
    const kind=message.params?.kind,item=message.params?.item;
    if(kind==='run'&&item){
      const p=message.params||{},tid=String(p.threadId||state.currentThread?.id||''),turnId=String(p.turnId||state.activeTurnId||state.officialActiveTurnId||'');
      if(belongsHere(p)){
        const old=item.id?findItem(item.id,p.turnId||p.turn?.id):null;
        if(old&&old.classList.contains('companion-task-run-card')){
          rememberLiveTurnItem(tid,turnId,item);
          patchCompanionRunNode(old,item);
          rememberLive(old,item);
          scrollBottom();
          return;
        }
      }
      return appendLiveBeforeExternalRetry({...message,method:'item/started'});
    }
    if(kind==='replace'&&item){
      const p=message.params||{},tid=String(p.threadId||state.currentThread?.id||''),turnId=String(p.turnId||state.activeTurnId||state.officialActiveTurnId||'');
      if(belongsHere(p)){
        const old=item.id?findItem(item.id,p.turnId||p.turn?.id):null;
        if(old&&old.classList.contains('agent')&&patchCompanionAgentNode(old,item)){
          rememberLiveTurnItem(tid,turnId,item);
          rememberLive(old,item);
          scrollBottom();
          return;
        }
      }
      return appendLiveBeforeExternalRetry({...message,method:'item/started'});
    }
    if(kind==='status'){
      // Route legacy full snapshots through the ordinary keyed rendering and replay caches.
      return appendLiveBeforeExternalRetry({...message,method:'item/started'});
    }
  }
  const method=String(message?.method||''),p=message?.params||{},threadId=protocolThreadId(p),turnId=protocolTurnId(p),key=`${threadId}:${turnId}`;
  if(method==='turn/progress'){
    externalRetryProgress.set(key,p.progress||null);
    while(externalRetryProgress.size>96)externalRetryProgress.delete(externalRetryProgress.keys().next().value);
    if(sameThread(threadId,state.currentThread?.id))updateStatus();
    return;
  }
  if(SEALED_TERMINAL_TURN_METHODS.has(method))externalRetryProgress.delete(key);
  return appendLiveBeforeExternalRetry(message);
};

const canWebWriteBeforeStartup=canWebWrite;
canWebWrite=(...args)=>!state.runtimeSettingsLoading&&canWebWriteBeforeStartup(...args);

/* Keep the pressed sidebar button mounted until its click is dispatched.
 * Background refreshes may arrive between pointerdown and pointerup; replacing
 * the button in that interval silently drops navigation on mouse and touch. */
const renderThreadsBeforePointerStability=renderThreads;
const sidebarPressedPointers=new Set();
let sidebarRenderDeferred=false;
renderThreads=(...args)=>{
  if(sidebarPressedPointers.size){sidebarRenderDeferred=true;return}
  sidebarRenderDeferred=false;return renderThreadsBeforePointerStability(...args);
};
document.addEventListener('pointerdown',event=>{
  if(event.target?.closest?.('#threadList button'))sidebarPressedPointers.add(event.pointerId);
},true);
function releaseSidebarPointer(event){
  if(event?.pointerId===undefined)sidebarPressedPointers.clear();
  else sidebarPressedPointers.delete(event.pointerId);
  // click follows pointerup in the same dispatch task.
  setTimeout(()=>{if(!sidebarPressedPointers.size&&sidebarRenderDeferred)renderThreads()},0);
}
document.addEventListener('pointerup',releaseSidebarPointer,true);
document.addEventListener('pointercancel',releaseSidebarPointer,true);
window.addEventListener('blur',()=>releaseSidebarPointer());
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')releaseSidebarPointer()});

// Archive is a native conversation state, distinct from gateway readiness.
const updateStatusBeforeArchiveState=updateStatus;
updateStatus=()=>{const result=updateStatusBeforeArchiveState();if(!state.homeView&&state.unavailableThreadId&&sameThread(state.currentThread?.id,state.unavailableThreadId))setHeaderStatus(tr('threadUnavailable'));else if(!state.homeView&&state.currentThread?.archived===true)setHeaderStatus(tr('archived'));else if(!state.collectionStopped&&(state.codexReconnecting||state.eventErrorAt))showRestoringStatus();return result};

/* ============================================================================
 * Daily-Clearing Sandbox Sessions (日清沙箱会话)
 * ============================================================================ */
state.sandboxThreads=state.sandboxThreads||new Map();
function createSandboxHourglassIcon(size=11){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','sandbox-hourglass-icon');
  svg.setAttribute('viewBox','0 0 16 16');
  svg.setAttribute('width',String(size));
  svg.setAttribute('height',String(size));
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('fill','none');
  svg.setAttribute('stroke','currentColor');
  svg.setAttribute('stroke-width','1.5');
  svg.setAttribute('stroke-linecap','round');
  svg.setAttribute('stroke-linejoin','round');
  const p=document.createElementNS('http://www.w3.org/2000/svg','path');
  p.setAttribute('d','M4.25 2.25h7.5M4.25 13.75h7.5M5 2.25v2.35c0 .95.52 1.82 1.36 2.28L8 7.8l1.64-.92A2.6 2.6 0 0 0 11 4.6V2.25M5 13.75V11.4c0-.95.52-1.82 1.36-2.28L8 8.2l1.64.92c.84.46 1.36 1.33 1.36 2.28v2.35');
  svg.append(p);
  return svg;
}
function sandboxInfoForThread(threadOrId){
  if(collectionScopeFromLocation().collection)return null;
  if(threadOrId&&typeof threadOrId==='object'){
    const tid=String(threadOrId.id||'');
    if(threadOrId.sandbox&&typeof threadOrId.sandbox==='object'){
      if(tid)state.sandboxThreads.set(tid,threadOrId.sandbox);
      return threadOrId.sandbox;
    }
    if(!tid)return null;
    if(state.sandboxThreads.has(tid))return state.sandboxThreads.get(tid);
    const listed=state.threads?.find(item=>sameThread(item?.id,tid));
    return listed?.sandbox||null;
  }
  const tid=String(threadOrId||'');
  if(!tid)return null;
  if(state.sandboxThreads.has(tid))return state.sandboxThreads.get(tid);
  const listed=state.threads?.find(item=>sameThread(item?.id,tid));
  return listed?.sandbox||null;
}
function syncHeaderSandboxBadge(thread=state.currentThread){
  const badge=$('headerSandboxBadge');
  if(!badge)return;
  const info=(!state.homeView&&thread?.id)?sandboxInfoForThread(thread):null;
  if(!info){
    badge.classList.add('hidden');
    badge.setAttribute('aria-hidden','true');
    badge.removeAttribute('title');
    badge.removeAttribute('aria-label');
    badge.replaceChildren();
    return;
  }
  badge.classList.remove('hidden');
  badge.removeAttribute('aria-hidden');
  badge.title=info.maintenanceError?`${tr('sandboxBadgeTitle')} · ${info.maintenanceError}`:tr('sandboxBadgeTitle');
  badge.setAttribute('aria-label',tr('headerSandboxLabel'));
  const label=document.createElement('span');
  label.textContent=info.maintenanceError?(state.lang==='zh'?'日清待重试':'Cleanup deferred'):tr('headerSandboxLabel');
  badge.replaceChildren(createSandboxHourglassIcon(11),label);
}
async function refreshSandboxSessions(){
  if(collectionScopeFromLocation().collection){
    state.sandboxThreads.clear();
    syncHeaderSandboxBadge(null);
    return;
  }
  try{
    const data=await api('/api/sandbox-sessions');
    const next=new Map();
    for(const [tid,info] of Object.entries(data?.sessions||{})){
      if(tid&&info&&typeof info==='object')next.set(String(tid),info);
    }
    state.sandboxThreads=next;
    for(const item of state.threads||[]){
      if(!item?.id)continue;
      const info=next.get(String(item.id))||null;
      if(info)item.sandbox=info;
      else delete item.sandbox;
    }
    if(state.currentThread?.id){
      const curInfo=next.get(String(state.currentThread.id))||null;
      if(curInfo)state.currentThread.sandbox=curInfo;
      else delete state.currentThread.sandbox;
    }
    syncHeaderSandboxBadge(state.currentThread);
    renderThreads();
  }catch{/* optional on transient disconnect */}
}
function openNewSandboxThread(){
  if(state.sandboxThreadCreation)return state.sandboxThreadCreation;
  if(collectionScopeFromLocation().collection)return Promise.resolve(null);
  if(!requireWebWrite())return Promise.resolve(null);
  const run=(async()=>{
    const button=$('newSandboxThread');
    if(button)button.disabled=true;
    try{
      const p={};
      const scopeDefault=typeof resolveScopeDefaultModelChoice==='function'?resolveScopeDefaultModelChoice():{model:'',effort:''},
        fromExistingThread=Boolean(!state.homeView&&state.currentThread?.id),
        model=fromExistingThread?(scopeDefault.model||$('modelSelect')?.value):$('modelSelect')?.value;
      if(model)p.model=model;
      if(historyPagingAvailable())p.historyMode='paginated';
      const params=autonomousParams('thread/start',p);
      const response=await api('/api/sandbox-sessions',{method:'POST',body:JSON.stringify({action:'create',params})});
      const r=response?.result||response,thread=r?.thread||r;
      if(!thread?.id)return null;
      if(model&&!thread.model)thread.model=model;
      if(thread.sandbox)state.sandboxThreads.set(String(thread.id),thread.sandbox);
      state.navigationGeneration=(state.navigationGeneration||0)+1;
      state.homeView=false;
      closeMobileSidebar();
      closeNewThreadModal();
      await refreshThreads();
      renderThread(thread);
      return thread;
    }catch(error){
      toast(`${tr('threadCreateFailed')}: ${error.message}`,'error');
      return null;
    }finally{
      if(state.sandboxThreadCreation===run)state.sandboxThreadCreation=null;
      if(button)button.disabled=!controlWebWriteEnabled();
    }
  })();
  state.sandboxThreadCreation=run;
  return run;
}
async function handleSandboxSseEvent(message){
  const type=String(message?.type||''),payload=message?.payload||{};
  if(type==='sandboxSessionPurged'){
    const tid=String(payload.threadId||'');
    if(!tid)return;
    state.sandboxThreads.delete(tid);
    invalidateThreadHistory(tid);
    removeThreadFromSidebar(tid);
    if(sameThread(state.currentThread?.id,tid))clearSelectedThread(tid);
    if(!payload.manual)toast(tr('sandboxPurgedNotice'));
    void refreshThreads();
    return;
  }
  if(type==='sandboxSessionCycled'||type==='threadRolledOver'){
    const oldId=String(payload.oldThreadId||''),newId=String(payload.newThreadId||payload.thread?.id||''),nextThread=payload.thread||null;
    if(oldId){state.sandboxThreads.delete(oldId);invalidateThreadHistory(oldId)}
    if(type==='sandboxSessionCycled'&&newId&&nextThread?.sandbox)state.sandboxThreads.set(newId,nextThread.sandbox);
    const wasActive=!state.homeView&&oldId&&sameThread(state.currentThread?.id,oldId);
    if(oldId)state.threads=state.threads.filter(item=>!sameThread(item?.id,oldId)&&(!newId||!sameThread(item?.id,newId)));
    if(nextThread?.id)state.threads.unshift(nextThread);
    state.threads=sortThreadsWithPinned(state.threads);
    renderThreads();
    if(wasActive&&newId){
      invalidateThreadHistory(newId);
      await selectThread(newId,{quiet:false,force:true});
      toast(tr(type==='threadRolledOver'?'rolloverDoneNotice':'sandboxCycledNotice'));
    }
    void refreshThreads();
  }
}
function attachSandboxEventBridge(es){
  if(!es||es.__cwebSandboxBridge)return;
  const previous=es.onmessage;
  es.onmessage=async event=>{
    if(state.eventSource!==es)return previous?.call(es,event);
    let message=null;try{message=JSON.parse(event.data)}catch{}
    if(message?.type==='sandboxSessionPurged'||message?.type==='sandboxSessionCycled'||message?.type==='threadRolledOver'){
      await handleSandboxSseEvent(message);
      return;
    }
    const res=await previous?.call(es,event);
    if(message?.type==='connected'&&!collectionScopeFromLocation().collection)void refreshSandboxSessions();
    return res;
  };
  es.__cwebSandboxBridge=true;
}
const connectEventsBeforeSandbox=connectEvents;
connectEvents=(...args)=>{
  const result=connectEventsBeforeSandbox(...args);
  attachSandboxEventBridge(state.eventSource);
  return result;
};
if(state.eventSource)attachSandboxEventBridge(state.eventSource);
const renderThreadBeforeSandbox=renderThread;
renderThread=thread=>{
  if(thread?.id&&thread?.sandbox)state.sandboxThreads.set(String(thread.id),thread.sandbox);
  const result=renderThreadBeforeSandbox(thread);
  syncHeaderSandboxBadge(state.currentThread||thread);
  return result;
};
const clearSelectedThreadBeforeSandbox=clearSelectedThread;
clearSelectedThread=(...args)=>{
  const result=clearSelectedThreadBeforeSandbox(...args);
  syncHeaderSandboxBadge(null);
  return result;
};
const goHomeBeforeSandbox=goHome;
goHome=()=>{
  const result=goHomeBeforeSandbox();
  syncHeaderSandboxBadge(null);
  return result;
};
$('homeButton').onclick=goHome;
const applyI18nBeforeSandbox=applyI18n;
applyI18n=()=>{
  const result=applyI18nBeforeSandbox();
  syncHeaderSandboxBadge(state.currentThread);
  return result;
};
const refreshThreadsBeforeSandbox=refreshThreads;
refreshThreads=async(...args)=>{
  const result=await refreshThreadsBeforeSandbox(...args);
  for(const item of state.threads||[]){
    if(!item?.id)continue;
    if(item.sandbox)state.sandboxThreads.set(String(item.id),item.sandbox);
    else if(state.sandboxThreads.has(String(item.id)))item.sandbox=state.sandboxThreads.get(String(item.id));
  }
  syncHeaderSandboxBadge(state.currentThread);
  renderThreads();
  return result;
};
const resyncBeforeSandbox=resyncAuthoritativeState;
resyncAuthoritativeState=async(...args)=>{
  const result=await resyncBeforeSandbox(...args);
  void refreshSandboxSessions();
  return result;
};
window.addEventListener('cweb:app-ready',()=>{void refreshSandboxSessions()});
// Sync the optional controls when navigation or authentication changes.
window.addEventListener('cweb:app-ready', syncFlowCreditsMonitor);
window.addEventListener('cweb:workspace-switch', () => setTimeout(syncFlowCreditsMonitor, 0));
/* ===== Google Flow Topbar Credits & Live Controls Studio (Zero-Wake Polling + Real Sync) ===== */
const FLOW_MODELS_DEFAULT=['Nano Banana 3','Nano Banana Pro','Nano Banana 2.1','Nano Banana 2 Lite'];
const FLOW_RATIOS_CATALOG=[
  {value:'1:1',zh:'1:1 · 方图 / 示例项目主图',en:'1:1 · Square'},
  {value:'4:3',zh:'4:3 · 电视 / A+ 场景',en:'4:3 · TV / A+'},
  {value:'3:4',zh:'3:4 · 纵向',en:'3:4 · Portrait'},
  {value:'16:9',zh:'16:9 · 宽屏',en:'16:9 · Widescreen'},
  {value:'9:16',zh:'9:16 · 竖屏故事',en:'9:16 · Story'},
  {value:'4:5',zh:'4:5 · 社交竖图',en:'4:5 · Social'},
  {value:'3:2',zh:'3:2 · 照片',en:'3:2 · Photo'},
  {value:'2:3',zh:'2:3 · 海报',en:'2:3 · Poster'},
  {value:'5:4',zh:'5:4 · 印刷',en:'5:4 · Print'},
  {value:'21:9',zh:'21:9 · 电影宽屏',en:'21:9 · Cinema'},
  {value:'4:1',zh:'4:1 · 全景横幅',en:'4:1 · Panorama'},
  {value:'8:1',zh:'8:1 · 宽横幅',en:'8:1 · Wide Banner'},
  {value:'1:4',zh:'1:4 · 高横幅',en:'1:4 · Tall Banner'},
  {value:'1:8',zh:'1:8 · 摩天大楼',en:'1:8 · Skyscraper'},
];
state.flowCredits=state.flowCredits||{data:null,draft:null,loading:false,refreshing:false,syncingSettings:false,syncingProjects:false,open:false,timer:null,lastFetchedAt:0,bound:false};
function flowControlsEnabled(){
  if(isCompanionWorkspaceActive())return false;
  return Boolean(state.meta?.plugins?.flow);
}
function formatFlowCreditsCompact(n,compact=false){
  if(typeof n!=='number'||!Number.isFinite(n))return '—';
  if(compact&&n>=10000){
    const k=n/1000;
    return (k>=100?Math.round(k):Math.round(k*10)/10)+'k';
  }
  return n.toLocaleString('en-US');
}
function formatFlowSyncAge(iso,zh){
  if(!iso)return zh?'尚未同步':'Not synced';
  const ms=Date.now()-Date.parse(iso);
  if(!Number.isFinite(ms)||ms<0)return zh?'刚刚':'Just now';
  const sec=Math.floor(ms/1000);
  if(sec<45)return zh?'刚刚':'Just now';
  const min=Math.floor(sec/60);
  if(min<60)return zh?(min+' 分钟前'):(min+'m ago');
  const hr=Math.floor(min/60);
  if(hr<24)return zh?(hr+' 小时前'):(hr+'h ago');
  const d=Math.floor(hr/24);
  return zh?(d+' 天前'):(d+'d ago');
}
function flowCreditsTone(n){
  if(typeof n!=='number'||!Number.isFinite(n))return 'neutral';
  if(n<200)return 'low';
  if(n<1000)return 'warn';
  return 'ok';
}
function flowCommittedOptions(d){
  const img=d?.imageDefaults||{};
  const countMatch=String(img.outputCount||'').match(/([1-4])/);
  const thinkRaw=String(img.thinkingLevel||'').trim();
  const thinkMap={low:'低',medium:'中',high:'高',Low:'低',Medium:'中',High:'高'};
  return {
    project:String(d?.pinnedProjectUrl||'').trim(),
    model:String(img.model||'Nano Banana 3').trim()||'Nano Banana 3',
    aspectRatio:String(img.aspectRatio||'1:1').trim()||'1:1',
    outputCount:countMatch?Number(countMatch[1]):1,
    resolution:/^[12]k$/i.test(String(img.resolution||''))?String(img.resolution).toUpperCase():'2K',
    thinkingLevel:thinkMap[thinkRaw]||( /^(低|中|高)$/.test(thinkRaw)?thinkRaw:'中'),
  };
}
function flowChangedFields(d,draft){
  if(!draft)return [];
  const base=flowCommittedOptions(d);
  const changed=[];
  if(draft.project&&base.project&&draft.project!==base.project)changed.push('project');
  if(draft.model&&draft.model!==base.model)changed.push('model');
  if(draft.aspectRatio&&draft.aspectRatio!==base.aspectRatio)changed.push('aspectRatio');
  if(Number(draft.outputCount)&&Number(draft.outputCount)!==base.outputCount)changed.push('outputCount');
  const isNb3=/nano\s*banana\s*3/i.test(draft.model||base.model);
  if(isNb3&&draft.resolution&&draft.resolution!==base.resolution)changed.push('resolution');
  if(isNb3&&draft.thinkingLevel&&draft.thinkingLevel!==base.thinkingLevel)changed.push('thinkingLevel');
  return changed;
}
function ensureFlowDraft(){
  const fc=state.flowCredits;
  if(!fc.draft)fc.draft=flowCommittedOptions(fc.data);
  return fc.draft;
}
function closeFlowCreditsPopover(){
  const pop=$('flowCreditsPopover'),pill=$('flowCreditsPill');
  state.flowCredits.open=false;
  if(pop)pop.hidden=true;
  if(pill)pill.setAttribute('aria-expanded','false');
}
function renderFlowCreditsUi(){
  const wrap=$('flowCreditsWrap'),pill=$('flowCreditsPill');
  if(!wrap||!pill)return;
  const active=flowControlsEnabled();
  wrap.hidden=!active;
  if(!active){
    closeFlowCreditsPopover();
    return;
  }
  const zh=state.lang!=='en';
  const fc=state.flowCredits;
  const d=fc.data;
  const busy=Boolean(fc.refreshing||fc.syncingSettings||fc.syncingProjects);
  const credits=typeof d?.credits==='number'?d.credits:null;
  const isLive=Boolean(d?.cloudBrowser?.running);
  const narrowRunning=window.innerWidth<=430&&!$('interrupt')?.classList.contains('hidden');

  pill.dataset.tone=flowCreditsTone(credits);
  pill.classList.toggle('is-live',isLive);
  pill.classList.toggle('is-refreshing',busy);

  const tierEl=$('flowCreditsTier');
  const tier=String(d?.planTier||'').trim();
  if(tierEl){tierEl.textContent=tier;tierEl.hidden=!tier}
  const valEl=$('flowCreditsValue');
  if(valEl){
    valEl.textContent=credits!==null
      ?formatFlowCreditsCompact(credits,narrowRunning)
      :(fc.loading||busy?'…':'—');
  }
  const unitEl=$('flowCreditsUnit');
  if(unitEl)unitEl.textContent=zh?'点':'cr';

  const pillTip=credits!==null
    ?(zh
      ?('Google Flow 剩余 '+credits.toLocaleString('en-US')+' 点'+(tier?'（'+tier+'）':'')+(d?.resetText?' · '+d.resetText:''))
      :('Google Flow: '+credits.toLocaleString('en-US')+' credits'+(tier?' ('+tier+')':'')))
    :(zh?'Google Flow 剩余点数与参数控制台':'Google Flow Studio Controls');
  pill.title=pillTip;
  pill.setAttribute('aria-label',pillTip);

  const popTier=$('flowCreditsPopTier');
  if(popTier){popTier.textContent=tier;popTier.hidden=!tier}
  const popState=$('flowCreditsPopState');
  if(popState){
    popState.textContent=fc.syncingSettings
      ?(zh?'正在同步设置…':'Syncing…')
      :(fc.refreshing?(zh?'读取点数…':'Refreshing…'):(isLive?(zh?'浏览器运行中':'Browser live'):(zh?'0 MB 休眠':'0 MB sleep')));
    popState.classList.toggle('is-live',isLive&&!busy);
  }
  const popNum=$('flowCreditsPopNumber');
  if(popNum)popNum.textContent=credits!==null?credits.toLocaleString('en-US'):'—';

  const popCost=$('flowCreditsPopCost');
  if(popCost){
    const costText=String(d?.imageDefaults?.creditCostText||'').trim();
    popCost.textContent=costText;
    popCost.hidden=!costText;
  }

  const barFill=$('flowCreditsPopBarFill');
  if(barFill){
    const pct=credits===null?12:Math.max(6,Math.min(100,Math.round((credits/12500)*100)));
    barFill.style.width=pct+'%';
  }

  const popReset=$('flowCreditsPopReset');
  if(popReset){
    const rt=String(d?.resetText||'').trim();
    popReset.textContent=rt;
    popReset.hidden=!rt;
  }

  // Render real interactive controls bound to committed Flow state or active user draft
  const base=flowCommittedOptions(d);
  const activeVals=fc.draft||base;
  const changed=flowChangedFields(d,fc.draft);

  const projSel=$('flowCtrlProject');
  if(projSel){
    const list=Array.isArray(d?.knownProjects)&&d.knownProjects.length
      ?[...d.knownProjects]
      :(base.project?[{id:'',name:d?.projectTitle||'Project',url:base.project}]:[]);
    if(base.project&&!list.some(p=>p.url===base.project)){
      list.unshift({id:'',name:d?.projectTitle||'Project',url:base.project});
    }
    const sig=list.map(p=>p.url+'|'+p.name).join(';;');
    if(projSel.dataset.sig!==sig){
      projSel.replaceChildren(...list.map(p=>{
        const opt=document.createElement('option');
        opt.value=p.url;
        opt.textContent=p.name||p.url;
        return opt;
      }));
      projSel.dataset.sig=sig;
    }
    if(activeVals.project)projSel.value=activeVals.project;
    projSel.disabled=busy;
    projSel.classList.toggle('is-dirty',changed.includes('project'));
  }
  const syncProjBtn=$('flowSyncProjectsBtn');
  if(syncProjBtn){
    syncProjBtn.disabled=busy;
    syncProjBtn.classList.toggle('is-busy',Boolean(fc.syncingProjects));
  }

  const modelSel=$('flowCtrlModel');
  if(modelSel){
    const dynModels=Array.isArray(d?.imageDefaults?.availableModels)&&d.imageDefaults.availableModels.length
      ?d.imageDefaults.availableModels.map(m=>String(m?.name||'').trim()).filter(Boolean)
      :FLOW_MODELS_DEFAULT;
    const uniqueModels=[...new Set([...dynModels,...FLOW_MODELS_DEFAULT])];
    if(activeVals.model&&!uniqueModels.includes(activeVals.model))uniqueModels.unshift(activeVals.model);
    const sig=uniqueModels.join(';;');
    if(modelSel.dataset.sig!==sig){
      modelSel.replaceChildren(...uniqueModels.map(m=>{
        const opt=document.createElement('option');
        opt.value=m;
        opt.textContent='🍌 '+m;
        return opt;
      }));
      modelSel.dataset.sig=sig;
    }
    modelSel.value=activeVals.model;
    modelSel.disabled=busy;
    modelSel.classList.toggle('is-dirty',changed.includes('model'));
  }

  const ratioSel=$('flowCtrlRatio');
  if(ratioSel){
    const sig=(zh?'zh':'en')+'|'+FLOW_RATIOS_CATALOG.length;
    if(ratioSel.dataset.sig!==sig){
      ratioSel.replaceChildren(...FLOW_RATIOS_CATALOG.map(r=>{
        const opt=document.createElement('option');
        opt.value=r.value;
        opt.textContent=zh?r.zh:r.en;
        return opt;
      }));
      ratioSel.dataset.sig=sig;
    }
    ratioSel.value=activeVals.aspectRatio;
    ratioSel.disabled=busy;
    ratioSel.classList.toggle('is-dirty',changed.includes('aspectRatio'));
  }

  for(const btn of document.querySelectorAll('#flowCtrlCountGroup .flow-ctrl-seg-btn')){
    btn.setAttribute('aria-checked',String(Number(btn.dataset.flowCount)===Number(activeVals.outputCount)));
    btn.disabled=busy;
  }
  const isNb3=/nano\s*banana\s*3/i.test(activeVals.model||'');
  const advRow=$('flowCtrlAdvancedRow');
  if(advRow)advRow.hidden=!isNb3;
  for(const btn of document.querySelectorAll('#flowCtrlResGroup .flow-ctrl-seg-btn')){
    btn.setAttribute('aria-checked',String(String(btn.dataset.flowRes).toUpperCase()===String(activeVals.resolution).toUpperCase()));
    btn.disabled=busy;
  }
  for(const btn of document.querySelectorAll('#flowCtrlThinkGroup .flow-ctrl-seg-btn')){
    btn.setAttribute('aria-checked',String(String(btn.dataset.flowThink)===String(activeVals.thinkingLevel)));
    btn.disabled=busy;
  }

  const dirtyBar=$('flowCreditsDirtyBar'),dirtyText=$('flowCreditsDirtyText');
  if(dirtyBar&&dirtyText){
    dirtyBar.hidden=changed.length===0;
    if(changed.length>0){
      dirtyText.textContent=zh
        ?('已修改 '+changed.length+' 项参数，点击下方按钮立即写入 Flow')
        :(changed.length+' pending change'+(changed.length>1?'s':'')+' — sync to Flow');
    }
  }

  const popAcct=$('flowCreditsPopAccount');
  if(popAcct)popAcct.textContent=String(d?.accountEmail||'').trim()||'—';
  const popSync=$('flowCreditsPopSynced');
  if(popSync)popSync.textContent=(zh?'同步于 ':'Synced ')+formatFlowSyncAge(d?.updatedAt,zh);

  const notice=$('flowCreditsPopNotice');
  if(notice){
    if(d?.needsHumanTakeover&&d?.message){
      notice.textContent=d.message;
      notice.hidden=false;
    }else if(d&&d.available===false){
      notice.textContent=zh?'Google Flow MCP 服务暂不可达，请检查 google-flow-mcp.service。':'Google Flow MCP service unavailable.';
      notice.hidden=false;
    }else{
      notice.textContent='';
      notice.hidden=true;
    }
  }

  const primaryBtn=$('flowCreditsPrimaryBtn'),primaryLbl=$('flowCreditsPrimaryLabel');
  if(primaryBtn){
    primaryBtn.disabled=busy;
    primaryBtn.classList.toggle('is-busy',Boolean(fc.refreshing||fc.syncingSettings));
    primaryBtn.classList.toggle('flow-credits-pop-btn-sync',changed.length>0);
  }
  if(primaryLbl){
    if(fc.syncingSettings){
      primaryLbl.textContent=zh?'同步到 Flow 中…':'Syncing to Flow…';
    }else if(fc.refreshing){
      primaryLbl.textContent=zh?'唤醒读取中…':'Refreshing…';
    }else if(changed.length>0){
      primaryLbl.textContent=zh?('同步到 Flow（'+changed.length+' 项）'):('Sync to Flow ('+changed.length+')');
    }else{
      primaryLbl.textContent=zh?'刷新实时点数':'Refresh live';
    }
  }

  const openLink=$('flowCreditsOpenBrowser');
  const cbUrl=String(d?.cloudBrowser?.url||'').trim();
  if(openLink){
    if(/^https?:\/\//i.test(cbUrl)){
      openLink.href=cbUrl;
      openLink.hidden=false;
    }else{
      openLink.hidden=true;
    }
  }
}
async function loadFlowCredits({silent=true}={}){
  if(!flowControlsEnabled())return null;
  const fc=state.flowCredits;
  if(fc.loading)return fc.data;
  fc.loading=true;
  if(!silent)renderFlowCreditsUi();
  try{
    const res=await api('/api/flow/credits');
    if(res&&typeof res==='object'){
      fc.data=res;
      fc.lastFetchedAt=Date.now();
    }
    return fc.data;
  }catch{
    return fc.data;
  }finally{
    fc.loading=false;
    renderFlowCreditsUi();
  }
}
async function refreshFlowCreditsLive(){
  const fc=state.flowCredits;
  if(fc.refreshing||fc.syncingSettings)return;
  fc.refreshing=true;
  renderFlowCreditsUi();
  const zh=state.lang!=='en';
  try{
    const res=await api('/api/flow/credits/refresh',{method:'POST',body:'{}'});
    if(res&&typeof res==='object'){
      fc.data=res;
      fc.lastFetchedAt=Date.now();
    }
    if(res?.needsHumanTakeover){
      toast(res.message||(zh?'请打开云端浏览器完成 Google 登录/验证':'Open Cloud Browser to sign in/verify'),'warning');
    }else if(typeof res?.credits==='number'){
      toast(zh?('Flow 实时点数已同步：'+res.credits.toLocaleString('en-US')+' 点'):('Flow credits synced: '+res.credits.toLocaleString('en-US')));
    }
  }catch(err){
    toast((zh?'刷新 Flow 点数失败：':'Flow credits refresh failed: ')+(err?.message||'error'),'error');
  }finally{
    fc.refreshing=false;
    renderFlowCreditsUi();
  }
}
async function syncFlowSettingsLive(){
  const fc=state.flowCredits;
  if(fc.syncingSettings||fc.refreshing)return;
  const changed=flowChangedFields(fc.data,fc.draft);
  if(changed.length===0){
    await refreshFlowCreditsLive();
    return;
  }
  const draft=ensureFlowDraft();
  const isNb3=/nano\s*banana\s*3/i.test(draft.model||'');
  const payload={
    ...(changed.includes('project')?{project:draft.project}:{}),
    ...(changed.includes('model')?{model:draft.model}:{}),
    ...(changed.includes('aspectRatio')?{aspectRatio:draft.aspectRatio}:{}),
    ...(changed.includes('outputCount')?{outputCount:Number(draft.outputCount)}:{}),
    ...(isNb3&&changed.includes('resolution')?{resolution:draft.resolution}:{}),
    ...(isNb3&&changed.includes('thinkingLevel')?{thinkingLevel:draft.thinkingLevel}:{}),
  };
  fc.syncingSettings=true;
  renderFlowCreditsUi();
  const zh=state.lang!=='en';
  try{
    const res=await api('/api/flow/credits/settings',{method:'POST',body:JSON.stringify(payload)});
    if(res&&typeof res==='object'){
      fc.data=res;
      fc.draft=null;
      fc.lastFetchedAt=Date.now();
    }
    if(res?.needsHumanTakeover){
      toast(res.message||(zh?'请打开云端浏览器完成 Google 登录/验证':'Open Cloud Browser to sign in/verify'),'warning');
    }else if(res?.ok!==false){
      const img=res?.imageDefaults||{};
      const summary=[res?.projectTitle,img.model,img.aspectRatio,img.outputCount,img.resolution].filter(Boolean).join(' · ');
      toast(zh?('已同步到 Google Flow：'+(summary||'设置已更新')):('Synced to Google Flow: '+(summary||'Updated')));
    }else{
      toast(zh?'部分参数同步未完成，请检查云端浏览器状态':'Flow settings sync incomplete','warning');
    }
  }catch(err){
    toast((zh?'同步到 Flow 失败：':'Sync to Flow failed: ')+(err?.message||'error'),'error');
  }finally{
    fc.syncingSettings=false;
    renderFlowCreditsUi();
  }
}
async function syncFlowProjectsLive(){
  const fc=state.flowCredits;
  if(fc.syncingProjects||fc.syncingSettings||fc.refreshing)return;
  fc.syncingProjects=true;
  renderFlowCreditsUi();
  const zh=state.lang!=='en';
  try{
    const res=await api('/api/flow/credits/projects',{method:'POST',body:'{}'});
    if(res&&typeof res==='object'){
      fc.data=res;
      fc.lastFetchedAt=Date.now();
      const count=Array.isArray(res.knownProjects)?res.knownProjects.length:0;
      toast(zh?('已同步 '+count+' 个 Flow 项目'):('Synced '+count+' Flow projects'));
    }
  }catch(err){
    toast((zh?'同步项目列表失败：':'Project sync failed: ')+(err?.message||'error'),'error');
  }finally{
    fc.syncingProjects=false;
    renderFlowCreditsUi();
  }
}
function refreshFlowCreditsAfterTurn(){
  if(!flowControlsEnabled())return;
  setTimeout(()=>{void loadFlowCredits({silent:true})},900);
}
function bindFlowCreditsEventsOnce(){
  const fc=state.flowCredits;
  if(fc.bound)return;
  const pill=$('flowCreditsPill'),pop=$('flowCreditsPopover'),primaryBtn=$('flowCreditsPrimaryBtn'),openLink=$('flowCreditsOpenBrowser');
  if(!pill||!pop)return;
  fc.bound=true;
  pill.addEventListener('click',(e)=>{
    e.stopPropagation();
    fc.open=!fc.open;
    pop.hidden=!fc.open;
    pill.setAttribute('aria-expanded',fc.open?'true':'false');
    if(fc.open){
      renderFlowCreditsUi();
      if(Date.now()-fc.lastFetchedAt>10_000)void loadFlowCredits({silent:true});
    }
  });
  pop.addEventListener('click',(e)=>e.stopPropagation());
  if(primaryBtn)primaryBtn.addEventListener('click',()=>void syncFlowSettingsLive());
  const undoBtn=$('flowCreditsResetDraftBtn');
  if(undoBtn)undoBtn.addEventListener('click',()=>{fc.draft=null;renderFlowCreditsUi()});
  const syncProjBtn=$('flowSyncProjectsBtn');
  if(syncProjBtn)syncProjBtn.addEventListener('click',()=>void syncFlowProjectsLive());

  const projSel=$('flowCtrlProject');
  if(projSel)projSel.addEventListener('change',()=>{const d=ensureFlowDraft();d.project=projSel.value;renderFlowCreditsUi()});
  const modelSel=$('flowCtrlModel');
  if(modelSel)modelSel.addEventListener('change',()=>{const d=ensureFlowDraft();d.model=modelSel.value;renderFlowCreditsUi()});
  const ratioSel=$('flowCtrlRatio');
  if(ratioSel)ratioSel.addEventListener('change',()=>{const d=ensureFlowDraft();d.aspectRatio=ratioSel.value;renderFlowCreditsUi()});

  for(const btn of document.querySelectorAll('#flowCtrlCountGroup .flow-ctrl-seg-btn')){
    btn.addEventListener('click',()=>{const d=ensureFlowDraft();d.outputCount=Number(btn.dataset.flowCount)||1;renderFlowCreditsUi()});
  }
  for(const btn of document.querySelectorAll('#flowCtrlResGroup .flow-ctrl-seg-btn')){
    btn.addEventListener('click',()=>{const d=ensureFlowDraft();d.resolution=String(btn.dataset.flowRes||'2K');renderFlowCreditsUi()});
  }
  for(const btn of document.querySelectorAll('#flowCtrlThinkGroup .flow-ctrl-seg-btn')){
    btn.addEventListener('click',()=>{const d=ensureFlowDraft();d.thinkingLevel=String(btn.dataset.flowThink||'中');renderFlowCreditsUi()});
  }

  if(openLink){
    openLink.addEventListener('click',()=>{
      closeFlowCreditsPopover();
      try{
        void fetch('/api/flow/credits/open',{
          method:'POST',
          credentials:'same-origin',
          keepalive:true,
          headers:{'Content-Type':'application/json'},
          body:'{}',
        }).then(()=>setTimeout(()=>{if(flowControlsEnabled())void loadFlowCredits({silent:true})},1200)).catch(()=>{});
      }catch{}
    });
  }
  document.addEventListener('click',(e)=>{
    if(!fc.open)return;
    const wrap=$('flowCreditsWrap');
    if(wrap&&!wrap.contains(e.target))closeFlowCreditsPopover();
  });
  document.addEventListener('keydown',(e)=>{
    if(e.key==='Escape'&&fc.open)closeFlowCreditsPopover();
  });
  window.addEventListener('resize',()=>{if(flowControlsEnabled())renderFlowCreditsUi()});
}
function markFlowDeliverableExpired(fileName){
  if(!fileName)return;
  const isEn=state.lang==='en';
  for(const card of document.querySelectorAll('.flow-delivery-card')){
    if(card.dataset.flowCard!==fileName||card.classList.contains('is-expired'))continue;
    card.classList.add('is-expired');
    const media=card.querySelector('.flow-delivery-media');
    if(media){
      media.removeAttribute('href');
      media.replaceChildren(el('div','flow-delivery-expired-box',isEn?'Downloaded & cleaned up · Original stays in Google Flow':'已下载并自动清理 · 原图仍保留于 Google Flow'));
    }
    const hint=card.querySelector('.flow-delivery-hint');
    if(hint)hint.textContent=isEn?'Cleaned up from VPS':'服务器副本已清理';
    const btn=card.querySelector('.flow-delivery-btn');
    if(btn){
      btn.textContent=isEn?'Cleaned':'已清理';
      btn.setAttribute('aria-disabled','true');
    }
  }
  for(const link of document.querySelectorAll('a.inline-flow-download')){
    if(link.dataset.flowDownload===fileName){
      link.classList.add('is-expired');
      link.setAttribute('aria-disabled','true');
    }
  }
}
if(typeof document!=='undefined'){
  document.addEventListener('error',(event)=>{
    const img=event.target;
    if(img&&img.tagName==='IMG'&&img.dataset?.flowPreviewImg){
      markFlowDeliverableExpired(img.dataset.flowPreviewImg);
    }
  },true);
  document.addEventListener('click',(event)=>{
    const link=event.target?.closest?.('a[data-flow-download]');
    if(!link||link.classList.contains('is-expired'))return;
    const name=link.dataset.flowDownload;
    if(!name)return;
    const isEn=state.lang==='en';
    toast(isEn?`Downloading ${name} · VPS copy auto-deletes in 60s`:`开始下载 ${name} · 下载完成后 60 秒自动销毁服务器副本`);
    setTimeout(()=>{
      fetch(`/api/flow/outputs/${encodeURIComponent(name)}`,{method:'HEAD',credentials:'same-origin'})
        .then(r=>{if(r.status===404)markFlowDeliverableExpired(name)})
        .catch(()=>{});
    },64_000);
  });
}
function syncFlowCreditsMonitor(){
  bindFlowCreditsEventsOnce();
  const fc=state.flowCredits;
  const active=flowControlsEnabled();
  renderFlowCreditsUi();
  if(!active){
    if(fc.timer){clearInterval(fc.timer);fc.timer=null}
    return;
  }
  if(!fc.data||Date.now()-fc.lastFetchedAt>15_000){
    void loadFlowCredits({silent:true});
  }
  if(!fc.timer){
    fc.timer=setInterval(()=>{
      if(!flowControlsEnabled()){
        clearInterval(fc.timer);
        fc.timer=null;
        return;
      }
      if(document.visibilityState==='visible'&&!fc.refreshing&&!fc.syncingSettings&&!fc.draft){
        void loadFlowCredits({silent:true});
      }
    },20_000);
  }
}
if(typeof navigator!=='undefined'&&navigator.serviceWorker){
  navigator.serviceWorker.addEventListener('message',event=>{
    const data=event?.data;
    if(!data||data.type!=='cweb:notification-navigate')return;
    try{event.ports?.[0]?.postMessage({ok:true});event.ports?.[0]?.close?.()}catch{}
    const thread=String(data.thread||'').trim();
    if(!thread)return;
    if(thread==='colab:usage'){
      window.dispatchEvent(new CustomEvent('cweb:open-usage',{detail:{tab:'overview'}}));
      return;
    }
    if(isCompanionThreadId(thread)){
      window.dispatchEvent(new CustomEvent('cweb:notification-open',{detail:{thread}}));
      return;
    }
    try{localStorage.setItem('cweb_last_workspace','codex')}catch{}
    window.dispatchEvent(new CustomEvent('cweb:workspace-switch',{detail:{workspace:'codex'}}));
    if(isCompanionHash())history.replaceState(history.state,'',location.pathname+location.search);
    state.homeView=false;
    void selectThread(thread,{force:true});
  });
}

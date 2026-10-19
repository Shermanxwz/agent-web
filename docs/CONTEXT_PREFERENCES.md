# Context preferences / 上下文设置

## 中文

两套 Web 都提供“提前自动压缩”，新安装默认关闭，预填 200000 token。配置按执行主机保存，普通会话和项目集合共享；本机和开发机分别保存。阈值是当前上下文，不是累计用量。

- Claude：初始化后、首条消息前通过官方 SDK 的 `applyFlagSettings({autoCompactWindow})` 设置原生窗口（100000–1000000 token），之后也用该可撤回控制层更新。跨 worker 每 15 秒同步。官方引擎在长任务内选择安全点，不再排队 `/compact`。
- Codex：`thread/start`、`thread/resume`、`thread/fork` 的官方 `config` 覆盖设置 `model_auto_compact_token_limit`，范围计数明确为 `total`。当前 0.163.0 协议没有更新已加载线程该参数的接口；设置在下次真正加载会话时生效，浏览器刷新不保证重新加载原生线程。不强制恢复、不停止现有任务。移除 Web 空闲后的额外 `thread/compact/start` 调度，原生引擎管理中途压缩。
- 关闭仅撤回 Web 覆盖，保留原生默认或已有配置；Codex 同样要等下次原生加载。只读模式不设置覆盖。手动压缩保留。模型、思考强度、子代理策略不变。

Claude 仅对失败的**设置同步控制请求**做 1、5、15 分钟退避，最多三次自动重试，支持手动重试同步。它不重发用户输入或压缩模型请求；原生压缩成败由引擎事件报告，子代理边界不代表主会话完成。旧版人工压缩请求检查点不再重放。损坏的配置会明确报错，不清除已应用的窗口。

压缩会消耗摘要 token，并使后续会话缓存重建。它不是免费的，也不保证精确 token 点触发；模型容量和原生保护决定实际时机。不承诺固定额度节省比例。

Codex 的推理摘要显示开关仍只影响展示及官方 `turn/start.summary` 请求，不改变推理强度。

## English

Both apps offer an opt-in host-wide native auto-compaction threshold (default off, prefilled 200000 tokens). Ordinary sessions and collections share their execution host's policy; local and development hosts keep separate policies. It measures current context, not cumulative consumption.

Claude applies SDK `applyFlagSettings({autoCompactWindow})` (100000–1000000 tokens) after initialization, before the first message, and for subsequent updates. This removable control layer restores inherited settings when cleared. Workers reconcile shared policy every 15 seconds. The native engine chooses safe points within long turns; the Web no longer schedules automatic `/compact` prompts.

Codex supplies `config.model_auto_compact_token_limit` and `model_auto_compact_token_limit_scope: total` on official thread start/resume/fork requests. Protocol 0.163.0 has no live setter for this parameter on already-loaded threads. Changes apply on the next actual native load, not necessarily a browser refresh. Existing work is never interrupted or force-resumed. The extra Web idle-only `thread/compact/start` scheduler is removed.

Disabling withdraws only the Web override and restores inherited native settings/defaults; Codex does so on the next native load. Read-only mode does not install overrides. Manual compaction, model, effort and subagent policies are unchanged.

Claude retries only idempotent failed settings controls after 1, 5 and 15 minutes, with an explicit manual settings retry. It never retries a model prompt. Main-query native events determine compaction outcome; subagent boundaries cannot mark main compaction complete. Obsolete manual-request checkpoints are not replayed. Corrupt settings are surfaced without clearing the applied flag.

Compaction has summary-generation and cache-rebuilding costs. Native safeguards/model capacity determine actual timing; there is no fixed quota-saving promise. Codex's reasoning-summary display option is unchanged.

References: [Claude native window](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window), [Codex native configuration](https://learn.chatgpt.com/docs/config-file/config-reference), [Codex App Server](https://learn.chatgpt.com/docs/app-server).

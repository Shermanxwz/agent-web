# Context preferences / 上下文设置

## 中文

Codex Web 的设置中可以显示或隐藏官方返回的推理摘要，默认显示。开启时，新任务会在官方协议支持时通过 `turn/start.summary: auto` 请求摘要，不改变推理强度；关闭只隐藏展示，不修改官方配置。流式摘要保留到本次会话历史中，无内容的条目不显示；不会生成或推测未返回的思考内容。

两个独立 Web 项目的设置都提供“提前自动压缩”，默认关闭，预填 **200000 token**。配置在执行主机保存，由该主机的普通 Web 会话和项目集合共用；本机与远程主机分别保存。

阈值指官方报告的当前上下文用量，不是整段会话累计消耗。达到阈值后，在官方确认的安全空闲点调用官方压缩。正在运行的任务不被中断；Claude 的已知后台任务也会推迟压缩。Codex 通过 `thread/compact/start`；Claude 通过其官方 `/compact` 命令执行，不用另一个模型生成摘要替换历史。

关闭开关只停止 Web 提前压缩，不会关闭官方本身的自动压缩。模型容量及官方安全阈值可能使官方更早压缩，不能保证精确在某一个 token 数触发。没有当前用量、只读、未知执行状态时不主动压缩；失败或压缩后仍高于阈值时不反复调用，待用量降到阈值以下再重新越过，或用户更改配置后重新判断。

## English

Codex Web can show or hide official reasoning summaries in Settings (shown by default). When enabled, new turns request `turn/start.summary: auto` if the official schema supports it. Hiding summaries does not rewrite native configuration or change reasoning effort. Received summaries survive live history refreshes; empty items are omitted. Reasoning the runtime has not returned is never invented.

Both independent Web apps offer early automatic compaction, **off by default**, with a prefilled **200000-token** threshold. The execution host persists the policy for its ordinary Web sessions and collections; local and remote hosts keep separate policies.

The threshold uses current context usage reported by the runtime, not cumulative session consumption. Compaction starts at a safe idle boundary without interrupting a running turn; known Claude background tasks defer it too. Codex calls `thread/compact/start`; Claude runs the native `/compact` command. No replacement summarization agent rewrites history.

Turning this feature off leaves native automatic compaction unchanged. The native runtime may compact earlier according to model capacity and its own safety limits; exact token timing is not guaranteed. Unknown usage, unknown activity, and read-only access do not trigger writes. A failed attempt or context that remains above the threshold cannot create a repeated compaction loop.

Official references: [Codex compaction](https://learn.chatgpt.com/docs/app-server#trigger-thread-compaction), [Claude context management](https://code.claude.com/docs/en/best-practices#manage-context-aggressively).

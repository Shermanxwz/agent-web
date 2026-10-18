# Background requests and MCP connector migration

## Web-owned token use

The managed ChatGPT login is renewed by the official App Server's
`account/read` with `{refreshToken: true}` (`src/owner-auth.mjs`). The private
client starts no thread, sends no turn and always closes. The owner alone may
rotate its refresh token; collections receive access-token copies without a
refresh token. A shared in-flight attempt and five-minute cooldown bound retries.

| Web behavior | Model generation requested by this Web host? |
| --- | --- |
| Owner login renewal | No: official account control only |
| Quota refresh, heartbeat, timers, history and task snapshots | No: reads or presentation |
| Entering plan mode | No: official collaboration-mode setting, not a hidden prompt |
| User send, steer, or explicit code review | Yes: the requested official workflow |
| Optional early compaction | Yes: official `thread/compact/start`, enabled threshold and safe-idle checks |
| Collection/project memory | Input context, not a separate inference request |

The two memory context sources also carry a short empty-state message when
notes are cleared. This supersedes earlier notes; deleting that message blindly
can leave stale preferences active. Stable source keys let App Server recognize
updates. Context bytes are not a measurement of newly billed tokens: provider
caching and native context handling still apply.

No Web-owned model keepalive, automatic next-message generation or AI task-summary
poll was found in this audit. This is not a claim that official native agents,
automatic compaction, user hooks/plugins, goals or user-run tools never consume
tokens. Exact provider billing cannot be reconstructed from a percentage meter.

## Prefer one MemoryBridge entry point

An account App and a hand-configured `mcp_servers.memorybridge` are independent
entry points. Verify the actual execution host and collection, not just the
ChatGPT login or the presence of a plugin name. `app/installed` must report the
App callable; the native `codex_apps` inventory must expose its tools. Read-only
`memory_status` and `credential_list` calls verify the data source and operation
permissions without running a model or exercising stored credentials.

The checked deployment's account connector covered all ten direct tools with
identical input/output schemas and the same credential operation metadata. It
additionally exposed two explicit archive-card tools. Host-normalized annotations
and UI metadata differ; catalogs are not byte-identical. Transport/authentication
also differ: platform OAuth and the public service versus direct client settings.
Do not promise identical availability if the platform connector is unavailable.
No memory write, archive write, credential execution or cursor acknowledgment is
needed to verify a migration.

After those checks, back up private configuration outside Git, remove only the
direct name from collection MCP choices, and retain the account App. Do not add
`codex_apps` as a hand-configured server. The collection allowlist applies to
configured MCP servers; the native account-App provider remains independent.
Busy collection workers defer their MCP restart until official work ends.

Remove the redundant source entry with `codex mcp remove memorybridge` under the
execution owner's actual `CODEX_HOME`. The managed MCP synchronizer removes its
previously managed development-host copy too; deleting only the copy would be
undone on the next synchronization. Other servers, Apps and collection settings
must remain unchanged. Use official MCP reload or an idle-safe backend update
before declaring an already-loaded runtime migrated.

Stop a dedicated MCP forwarding service only after no active old runtime or
other client still needs it. Do not stop shared SSH, Web forwarding, the public
MemoryBridge service, its database, OAuth/Keycloak, capture or backup services.
Keep the private configuration backup for rollback; never commit tokens or the
real administrator configuration.

Official references: [App Server authentication](https://learn.chatgpt.com/docs/app-server#authentication),
[plugin architecture](https://developers.openai.com/plugins/concepts/plugins).

中文：Codex Web 的续期走官方 `account/read`，不发送模型提示词。额度、计时、
历史与任务状态刷新也不是生成请求；项目记忆占输入上下文，可选提前压缩会调用模型。
MemoryBridge 迁移须核对执行主机的工具、数据和凭据操作权限，再备份并移除重复源配置。
账号入口覆盖直连工具，但鉴权、平台可用性与归档界面有区别；不应说成完全没有差别。
只清理客户端入口，不删除服务或数据；旧任务仍使用直连时不停止专用转发。

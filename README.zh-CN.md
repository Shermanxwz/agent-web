# Official Codex App Server Web

[后台请求消耗审计与账号连接器迁移](docs/BACKGROUND_REQUESTS.md)。

[开发机代码与托管 MCP 自动同步](docs/NATIVE_WEB_SYNC.md)：可选运维工具，忙时延后、失败回滚，不复制官方登录与项目数据。

[推理摘要显示开关及可自定义 token 阈值的提前压缩](docs/CONTEXT_PREFERENCES.md)。

[English](README.md)

一个自托管的 **OpenAI 官方 Codex App Server Web Host**。浏览器不重新实现 Codex Runtime：网关启动官方 `codex app-server`，从当前 Codex 二进制生成官方协议，再提供原生 Thread / Turn / Item Web UX 和全量 schema 驱动的官方接口调用面。

[原生分支、会话回退、代码审查、无模型续期与长期浏览器回归说明](docs/NATIVE_WORKFLOWS.md)。

## v0.4.0 兼容性约定

- **只使用官方 App Server：**Linux 安装器把官方 `codex app-server --listen ws://127.0.0.1:43999` 作为独立 user service 运行，Web 网关通过官方 WebSocket 接入；便携手动启动仍支持 stdio 兼容模式。
- **不维护手写 ClientRequest 白名单：**启动时同时生成官方 JSON Schema 与 TypeScript；JSON wire method 没有对应 TS 导出就 fail closed。
- **Stable ClientRequest / ClientNotification 全量覆盖：**`initialize` / `initialized` 由网关管理，其余官方导出方法全部经过 schema gate，可从原生 UI 或“工具与扩展 → 开发者控制台”面板调用。
- **ServerRequest 有明确宿主处置：**审批、用户输入、MCP elicitation、权限、Dynamic Tool，以及 experimental 外部时钟请求都进入明确 Host 流程；平台专属 token refresh / attestation 不进入浏览器信任边界。
- **MCP Apps Host：**正式声明 `io.modelcontextprotocol/ui` + `text/html;profile=mcp-app`，实现稳定 `2026-01-26` Host 协议，并按规范使用 Web 必须的双 iframe sandbox。
- **Dynamic Tool 自动 Host：**可选本机 process handler 通过官方 experimental `thread/start.dynamicTools` 自动注入；执行不经过 shell，并限制环境变量、超时、请求与输出大小。未配置或未匹配的 Dynamic Tool 由官方协议返回 `-32601`，不会伪造审批 UI。
- **Stable + Experimental 双协议兼容检查：**CI 对最新版官方 CLI 和历史回归版本分别重新生成两套协议，两组检查都必须通过；新增 ThreadItem / ServerRequest 没有明确处置时检查失败。每个 schema 允许的 ServerNotification 都会先进入有界“官方事件”日志，包括不适合进入对话时间线的通知。
- **运行时 npm 依赖为 0。**要求 Node.js 22.12+。
- **不接私有 ChatGPT backend，不改写宿主 `auth.json` / `config.toml`，不安装/升级 Codex，不做 process-wide kill。**集合只使用移除 refresh token 的私有登录副本，续期由宿主官方 App Server 完成，不调用模型。

生产环境跟随当前安装的官方 Codex CLI。网关从该可执行文件生成协议，按实际导出的能力启用功能，不设置固定版本白名单。CI 在 push、pull request 和每日定时任务中验证 `@openai/codex@latest`，失败会直接使兼容性检查不通过。`0.150.1` 仅保留为历史回归测试和真实账号验证记录，不是生产版本要求。可选历史接口有稳定读取回退；遇到上游破坏性变更仍需适配并通过检查，不承诺所有未来版本都无需修改即可运行。

精确边界见 [兼容性契约](docs/ARCHIVE_CONTRACT.md)、[协议一致性](docs/PROTOCOL_PARITY.md)、[产品级 Host](docs/HOSTS.md)。

## 全量特性总览

浏览器登录有效期为七天：打开页面、返回前台，以及前台每十五分钟会自动顺延；后台标签页不发送续期心跳。
只保存 Cookie 摘要与有效期，正常重启后保留登录；过期、主动退出或更换登录令牌后不会自动恢复。

复制：消息下方可复制原始文字／Markdown，代码块可独立复制；“会话操作”可复制当前已加载对话或指定轮次。只读和运行中仍可复制，不包含隐藏工作记录与未加载历史；剪贴板权限受限时尝试备用方式，失败会明确提示。

| 领域 | 已实现能力 |
| --- | --- |
| 官方协议 | 启动时从官方 Codex 二进制生成 JSON Schema 与 TypeScript 契约，支持 Stable/Experimental 协商，schema gate 失败即关闭；覆盖当前官方 ThreadItem，为每个官方 ServerNotification 提供有界观察日志，并提供“工具与扩展 → 开发者控制台”面板调用其余导出方法。 |
| 会话体验 | 会话列表、新建/读取/列表/恢复，官方重命名/归档/取消归档/删除，模型与推理强度，官方图片输入，工作区文件附件，停止任务，实时调整方向，上下文压缩，以及官方 Turn 耗时。 |
| 无人值守执行 | “设置”提供显式的“无人值守”开关；开启后将官方 `approvalPolicy:'never'` 与 `danger-full-access` 接到新建、恢复、设置、Turn 和命令执行路径，关闭后恢复官方默认审批。 |
| 快速会话 | 显示最近 10 条 Turn；优先用官方 `itemsView: summary` 返回对话正文，缺失内容通过有界的 `thread/items/list` 补读，工作过程完整记录按需加载。活动任务也能手动加载详情。可选历史接口在运行时被拒绝时，一次性回退至稳定的 `thread/read` 并隐藏不可用分页。 |
| 历史完整会话 | 只有历史完整会话会沿官方游标逐页读取更早内容；更早 Turn 的会话内容和工作过程按 Turn、按可视区或明确操作懒加载，快速会话不显示更早分页按钮。 |
| 会话搜索 | 使用官方 `thread/searchOccurrences` 分页和官方匹配摘要进行完整历史关键词搜索，并补充已经渲染的工作过程文本。 |
| 实时运行 | 每个 SSE 客户端独立队列、数据心跳、断线重连与权威重同步、官方活动状态、实时 Item/delta、运行读秒、常驻官方计划卡片、终态核对，以及 Turn 完成后保留已收到的工作过程。 |
| 可靠发送 | 键盘、点击、触控和附件上传共用同步发送锁；固定消息 ID 随网关请求传递，并在运行时支持时使用官方 `clientUserMessageId`。按会话保存发送恢复状态、有界权威核对与 10 分钟结果缓存防止重复 Turn；上游结果不确定时保留消息占位，不盲目重发。 |
| 日常交互 | 按主机/集合/会话保存浏览器本地草稿，附件逐个显示上传进度并支持取消、重试，保留已上传文件引用；44px 触控区域、侧栏实时状态、应用内重命名/删除弹窗，以及归档撤销。 |
| 远程恢复 | 多标签页共用一次集合列表读取，私有认证过期时安全重试读取；列表暂未同步时自动恢复，不误判正在工作的会话离线。公网入口同时保护远程消息 ID，无需重启正在运行的隔离后端；SSE 和文件仍按流转发。 |
| 共享历史 | 只保留一个持久化的“网页写入”开关。其他官方客户端运行时网页仍可查看；是否允许并发写入由官方 App Server 决定，不再增加额外的桌面占用保护。 |
| MCP Apps | 稳定 MCP Apps `2026-01-26` Host、官方资源/工具代理、可见性校验、不透明源双 iframe 沙箱、CSP/权限控制，以及有界 JSON-RPC bridge。 |
| Dynamic Tools | 可选的 experimental 本机进程 Host，使用官方 `thread/start.dynamicTools`、`shell:false`、stdin JSON、严格资源边界；未匹配工具由官方返回 `-32601`。 |
| 安全与运维 | 默认鉴权、写入 exact-origin 防护、访问配置、资源队列上限、凭据/环境隔离、Linux 独立托管官方 App Server，以及便携 stdio 启动模式。 |

项目明确不调用 ChatGPT 私有接口、不复制 Codex 凭据或历史文件、不安装/升级 Codex，也不终止无关 Codex 进程。协议行为、账号状态、会话持久化、并发写入和上游限制始终由官方 App Server 负责。

## 架构

```text
浏览器
  | 同源 HTTP + SSE
  | MCP App Host bridge
  v
Official Codex App Server Web
  | 官方 JSON/TS schema + access-profile gate
  | 有界 Dynamic Tool process host
  | 官方 WebSocket（Linux service）/ stdio JSONL（便携模式）
  v
codex app-server
  | Thread / Turn / Item / MCP / approvals / models / account
  v
官方 Codex Runtime

MCP App：
Host 页面
  -> 外层 Sandbox Proxy（opaque data: origin；allow-scripts + allow-same-origin）
     -> 内层不可信 App iframe（allow-scripts + allow-same-origin + allow-forms；仍由外层跨源 Proxy 与产品 Host 隔离）
```

## Web 产品能力

侧栏使用**项目集合 → 官方会话**两层结构，集合下直接新建会话，不展示工作目录分支或单独的工作目录记忆。运行所需的目录由后台管理，旧会话保留原路径并统一显示在集合中。集合可创建、改名、查看文件占用、归档停机、恢复，以及输入名称后完整删除。“指令与记忆”统一管理集合的自定义指令和资料，从下一次提问起供集合会话使用。旧版本单独保存的记忆仅作为未应用的历史资料显示，可手动整理到集合记忆后保存。公共工具共享，项目文件、依赖、缓存、临时文件与官方会话状态归集合管理。根目录可配置，新集合默认使用本地磁盘。该模式要求 Linux 与可用的 `bubblewrap`，不安装虚拟机、不新增运行时 npm 依赖。使用方式、清理范围和真实验收命令见 [项目集合说明](docs/PROJECT_COLLECTIONS.md)。

也可启用[原生远端集合后端](docs/REMOTE_COLLECTIONS.md)：通过私有 SSH 隧道，把整个集合的运行与生命周期放到开发机本地磁盘上，避免数据库经过网络挂载；普通会话仍留在原设备。后端使用实际安装的官方 CLI 与协议，不固定版本或模型列表。

普通工作区也支持一键新建会话：每次在**普通会话根目录**下自动建立独立文件夹，再使用官方 `thread/start` 创建会话。根目录默认 `~/CodexConversations`，可在设置或“最近”旁的齿轮中修改；`CWEB_CONVERSATION_ROOT` 可指定初始值。修改只影响之后的新会话，已有会话的路径保持不变。设置里还保留“在已有目录中新建会话”入口。普通会话文件夹用于整理文件，不具备集合级隔离；**删除普通会话保留文件**。

会话中的用户消息和助手回复保留在主对话，其余带有回合归属的协议事件统一进入默认折叠的“工作过程”；高频事件会合并计数，原始参数可展开查看，新增协议事件自动使用通用工作项承载。计划仍使用结构化计划卡。输入框支持 `/` 打开官方能力与会话操作，支持 `@` 使用官方文件搜索并引用已发现的能力、插件和 App。

网页新建会话在当前安装的运行时声明分页接口时，会明确请求官方 `historyMode:'paginated'` 契约。已有的 `legacy` 会话仍然是官方会话，网页改用稳定的 `thread/read(includeTurns:true)` 读取，并对它隐藏实验性分页控件。

快速会话的显式会话选择会绕过旧浏览器缓存，重新读取官方最近 10 条摘要页，并显示快速视图边界；SSE 新连接会接收网关保存的有界活动官方计划快照，终态或空计划会清理它。

原生界面包括历史/read/resume、官方 `thread/turns/list` 摘要分页、按 Turn 通过 `thread/items/list` 读取完整项、会话顶部“历史完整会话”模式、完整历史关键词筛选、实时 Turn/Item、流式 delta、模型与 reasoning、官方 Turn 处理时长、interrupt、命令/文件/权限审批、用户输入、MCP elicitation、断线权威重同步，以及 MCP App 渲染。执行项会像 Codex 一样收进默认折叠的“工作过程”，主回答保持在对话主线上；官方返回非空计划时，计划卡固定在输入框上方，桌面端悬停/聚焦查看步骤，触屏端点击展开；活动 Turn 中继续输入会走官方 `turn/steer` 调整方向，手动上下文整理走官方 `thread/compact/start`，并显示压缩动画。运行中标题和运行指示跟随官方 Turn/线程活动事件，包括不携带 `turnId` 的官方线程级 active 状态；停止、调整方向、上下文用量和网页写入权限仍只属于持有本地 Turn 标记的网页标签。即使只丢失 `turn/completed`，网页也会用有界的官方只读核对清除本地运行状态，空闲时不伪造运行状态。能力摘要读取官方 MCP、Skills 和已安装 App 清单；仍在开发中的官方 Plugin 清单与生命周期接口（`plugin/list`、`plugin/read`、`plugin/install`、`plugin/uninstall`）只有在 experimental 模式开启时才读取。其余不常用官方方法仍可在 **工具与扩展 → 开发者控制台** 面板 中按当前官方 schema 直接调用。发送消息会携带官方 `clientUserMessageId`；如果官方已接受但响应在网络中丢失，输入框会立即清空并进入可持久化的“正在确认”状态，再通过官方分页会话列表核对，而不是允许误发重复消息。网关还会为相同会话与官方消息标识保留有界十分钟结果缓存，用户明确重试时可恢复丢失的响应而不重复向上游发送。运行时长依据官方开始时间、校正主机与浏览器时差后实时读秒，终止 Turn 替换摘要表示时会保留已经收到的工作过程。

“设置”中的“写入控制”同时提供“网页写入”和“无人值守”两个独立开关。无人值守只在网页可写且当前官方 schema 导出所需字段时生效；它不修改 `auth.json` / `config.toml`，而是由网关在官方 RPC 进入 App Server 前附加对应的官方执行策略。用户输入、MCP elicitation、第三方工具的副作用确认等并非普通命令审批的官方请求仍按协议显示交互卡片。点击左上角 Codex 标志或顶部右侧的首页图标可返回首页，不会删除官方会话。

共享历史遵循单写入者边界：选择会话和重连恢复只使用官方 `thread/read` 与分页读取，不自动 `thread/resume`；只有明确发送或管理操作时才尝试写入。网页不再额外增加“桌面占用保护”闸门：官方活动只负责真实显示运行状态，只有官方实际返回 active-writer 冲突时，网页才临时进入只读并在任务结束后恢复。“设置”保留默认开启的“网页写入”开关，并由官方 App Server 决定并发写入是否被接受。会话菜单使用官方 `thread/name/set`、`thread/archive`、`thread/unarchive`、`thread/delete`，不直接改历史文件。

当前安装的 Codex 官方协议导出 `thread/turns/list`、`thread/items/list` 分页和 `thread/searchOccurrences` 时，网页按能力启用这些功能。快速会话固定显示最近 10 条 Turn，优先读取官方 `itemsView: summary`，先显示对话正文；缺失内容按最新优先、并发上限 2 补读，每个 Turn 自动补读最多一页最近工作记录，完整工作记录按需加载，活动任务也可明确点击。只有“历史完整会话”提供更早分页；更早内容在可见或明确请求时读取。实时 SSE、乐观用户消息和官方回显原位合并，避免图片消息重复或回答前后顺序颠倒。搜索使用官方 occurrence 索引和摘要，并检查已渲染的工作文本。详情分页有超时边界，同游标重试时缩小页大小，并在有界内存中保留读取进度，可明确重试继续；详情失败不再误报成发送失败。分页控制整段会话聚合读取量；单个异常巨大的官方项仍可能触发上游传输限制。

每次网关启动都会生成运行代际标识，并同时通过 `/api/meta`、SSE `connected` 帧提供。浏览器在 SSE 断线重连、页面重新获得焦点或检测到代际变化时，只用官方权威历史重新读取页面，不会因为恢复页面而尝试抢占会话；`thread/resume` 仅在明确的网页写入动作中调用。若官方返回 active-writer 冲突，网关返回明确的只读状态，网页不会把它伪装成 502。Linux 安装器把官方 App Server 放在独立的 `codex-official-app-server.service` 中，网关重启不会终止官方 Turn；断线期间没有缓存的增量不会被伪造重放。若官方 App Server 自身被停止、崩溃或机器关机，操作系统仍会终止正在生成的 Turn；官方协议没有把已被终止的模型生成凭空续跑的接口。

独立 App Server 不会自动继承桌面 Codex 的内置浏览器会话。本项目不捆绑、不模拟、也不注册自定义浏览器 MCP 服务。外部 MCP 服务必须由官方 Codex Runtime 配置提供，网页只透传官方 `mcpServerStatus/list`、`mcpServer/resource/read` 和 `mcpServer/tool/call`。未配置浏览器能力时，网页会显示未配置，不伪造工具；桌面 Browser/Computer Use 仍属于宿主提供的能力。

外部 MCP 服务请使用官方 Codex CLI（`codex mcp list` / `codex mcp add`）配置；本项目不会写入 Codex 配置。修改 MCP 配置后请重启官方 App Server。

`CWEB_CODEX_TRANSPORT=websocket` 与 `CWEB_CODEX_SERVER_URL` 控制持久官方传输。WebSocket 端点只接受 loopback `ws(s)` 地址，官方服务单元不接收 Web 会话令牌或其他 `CWEB_*` 配置。当前上游 App Server 文档将 WebSocket 传输标为 experimental，且不建议用于生产；若要遵守这一支持边界，请使用便携 stdio 路径。`npm start` 未安装独立服务时仍默认为 stdio；要获得重启后继续接管的行为，应使用 `scripts/install-linux.sh` 安装的双服务部署。

网关不把聊天历史、模型输出或运行日志复制到项目目录；持久会话数据仍由官方 Codex Runtime 管理。项目维护官方 schema 缓存和明确隔离的 `.cweb-uploads` 附件目录；启动时及每小时会自动清理超过 7 天的网关附件，以及自己生成且已过期的 schema 交换 `.tmp/.bak` 临时物。`scripts/prune-state.mjs` 可手动执行同一清理。它不会自动删除 `~/.codex` 中的官方会话历史，避免误删用户数据。

输入框支持选择浏览器文件和粘贴剪贴板文件，默认每个文件最多 50 MiB。Turn 开始前，网关通过官方 App Server v2 的 `fs/createDirectory` 与 `fs/writeFile` 将附件写入当前工作区的 `.cweb-uploads/<批次>/`，再把绝对路径作为官方文本输入交给 Codex；图片同时保留官方原生 `image` 输入。默认 96 MiB 传输缓冲覆盖 Base64 膨胀，独立的 16 MiB JSON 上限覆盖多张压缩预览图；代理层也应分别放行附件和 JSON 接口，见[上传限制说明](docs/UPLOADS.md)和 [Nginx 示例](deploy/nginx-site.conf.example)。网关创建的附件按单文件修改时间保留 7 天后自动清理，不会选择清理工作区中的其他文件。

## 环境要求

- 官方 Codex CLI 支持的 OS
- Node.js 22.12+
- 已安装可运行的官方 `codex`
- 需要账号能力时，按官方流程登录 Codex

## 本机运行

```bash
export CWEB_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')"
export CWEB_WORKSPACE="$HOME"
npm start
```

打开 `http://127.0.0.1:4173`。

远程访问请放在 Tailscale、SSH tunnel 或可信 HTTPS 反代之后，不要裸露原始未认证 HTTP。

## 产品 Host 配置

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `CWEB_HOST` | `127.0.0.1` | HTTP bind |
| `CWEB_PORT` | `4173` | HTTP 端口 |
| `CWEB_CODEX_BIN` | `codex` | 官方 Codex 可执行文件 |
| `CWEB_CODEX_TRANSPORT` | `stdio` | `stdio` 或 `websocket`；Linux 安装器默认写入 `websocket` |
| `CWEB_CODEX_SERVER_URL` | `ws://127.0.0.1:43999` | 独立官方 App Server 的 loopback WebSocket 地址 |
| `CWEB_WORKSPACE` | 当前目录 | 初始工作区 |
| `CWEB_REQUIRE_AUTH` | `1` | Web 鉴权 |
| `CWEB_TOKEN` | 空 | 开启鉴权时必填 |
| `CWEB_PUBLIC_ORIGIN` | 空 | 可信公网 exact origin |
| `CWEB_ACCESS_PROFILE` | `full` | `read` / `coding` / `admin` / `full` |
| `CWEB_AUTONOMOUS_MODE` | `0` | 网关启动时无人值守开关的默认值；也可在网页“设置”中持久化切换 |
| `CWEB_EXPERIMENTAL` | `1` | 开启官方 experimental API（分页历史依赖此官方握手）；设为 `0` 可强制仅稳定协议回退。即使开启了 experimental，只要运行时拒绝已声明的可选历史接口，也会自动切换本次 Web 进程的稳定 `thread/read`，不会循环重试 |
| `CWEB_MCP_APPS` | `1` | 声明并渲染稳定 MCP Apps 扩展 |
| `CWEB_MCP_APP_PERMISSIONS` | 空 | 可选权限 allow-list；最终仍受浏览器 secure-context / Permissions Policy 约束 |
| `CWEB_DYNAMIC_TOOLS_FILE` | 空 | Dynamic Tool Host v1 JSON；要求 `CWEB_EXPERIMENTAL=1` |
| `CWEB_NOTIFICATION_OPT_OUT` | 空 | 明确要抑制的 App Server notification；默认所有官方通知都进入有界事件观察器，而聚合 Diff 和 moderation bookkeeping 仍不会进入对话时间线 |
| `CWEB_STATE_DIR` | XDG state | 项目 schema/cache 与网页写入控制状态；官方会话仍由 Codex Runtime 管理 |
| `CWEB_SCHEMA_REFRESH` | `1` | 启动时重新生成官方协议 |

MCP Apps 和 Dynamic Tool 的详细契约见 [docs/HOSTS.md](docs/HOSTS.md)。

## Linux user service

通过专用反向 SSH 链路连接开发机时，可选安装[SSH 自愈巡检](docs/REMOTE_COLLECTIONS.md#reverse-ssh-recovery)。
仓库提供通用脚本、systemd 服务与定时器模板、无敏感信息的配置示例和隔离测试。
Codex 与 Claude 共用同一条反向链路时只安装一套，不会重启模型运行时。

```bash
./scripts/install-linux.sh
```

安装器只写项目自己的 XDG config/state 与两个 systemd user service；会复用现有官方 Codex 可执行文件启动独立 App Server，但不会安装、升级、登录或直接修改 Codex。当前终端显式提供的代理值会更新 mode-`600` 服务环境，显式空值会清除旧设置，未提供时保留上次可用值。官方 App Server 环境只从代理白名单重建，绝不会接收 Web token 或其他 `CWEB_*` 配置。

如果机器上同时存在多个官方 Codex 可执行文件，请让两个服务使用包管理器当前的可执行文件路径。这个参数会更新已有 Web 运行时配置，同时保留访问令牌和其他运维设置：

```bash
CWEB_PUBLIC_ORIGIN=https://codex.example.com \
CODEX_BIN_OVERRIDE="$(command -v codex)" \
./scripts/install-linux.sh
```

`CWEB_PUBLIC_ORIGIN` 必须是末尾不带 `/` 的规范公网 Origin；设置后，HTTPS 登录 Cookie 会带 `Secure`，写入校验也会固定到该 Origin，不再依赖转发的 Host。未传运行时 override 时，安装器从 `PATH` 查找 `codex`；它不会安装或升级 Codex。

## 更新 Codex CLI

使用管理当前 CLI 的原安装方式升级。npm 安装示例：

```bash
npm install -g @openai/codex@latest
CWEB_CODEX_BIN="$(command -v codex)" npm run seal:core
```

验证通过后，等待所有正在执行的 Turn 完成，再重启官方 App Server 和 Web 网关，使两者使用更新后的运行时与重新生成的 schema：

```bash
systemctl --user restart codex-official-app-server.service
systemctl --user restart codex-app-server-web.service
```

两个服务必须使用同一份 Codex 安装。如果可执行文件路径变化，请在空闲时带 `CODEX_BIN_OVERRIDE` 重新运行安装器。Web Host 不会自动安装升级，也不会自动重启正在执行模型 Turn 的服务。便携 stdio 部署只需重启网关。保持默认 `CWEB_SCHEMA_REFRESH=1`；若关闭刷新，其他版本的 schema 缓存会被拒绝，必须重新生成。

## 兼容性与部署检查

```bash
npm ci --ignore-scripts
npm run manifest:verify
npm test
npm run check
npm run audit:official
npm run smoke:runtime
npm run smoke:gateway
npm run seal:core
npm run seal
```

CI 包括：完整测试/静态检查、Stable/Experimental 官方接口审计、最新版 CLI 的 Stable/Experimental 阻断检查，以及独立于生产运行时的历史版本回归检查；最新版失败不再仅作提示。

`npm run smoke:runtime` 会启动所选的官方 App Server 二进制，验证账号/模型 RPC 与分页会话生命周期；在部署主机设置 `CWEB_RUNTIME_SMOKE_MODEL_TURN=1` 后，还会执行真实模型 Turn、读取持久化 Turn/items、核对唯一助手标记并删除测试会话。`npm run seal` 检查核心兼容性和已登录账号的账号/模型/会话读取 RPC，输出 `RUNTIME_VALIDATED` 和带版本信息的验证记录；这既不锁定生产版本，也不代表已完成真实模型 Turn。为兼容现有调用，保留 `seal:*` 命令名。测试不会把未执行的真实账号 E2E 冒充成已验证。

`npm run smoke:gateway` 会通过已经部署的 HTTP/SSE 网关重复同一证明。配置 `CWEB_GATEWAY_URL`、`CWEB_GATEWAY_ORIGIN`、`CWEB_GATEWAY_TOKEN` 与 `CWEB_GATEWAY_MODEL_TURN=1` 后，它还会检查登录 Cookie 属性、错误 Origin 拒绝、SSE connected/heartbeat、远程部署时的 Cloudflare、持久化历史、测试会话清理与退出，且不会打印 token 或 session cookie。

## 与 OpenAI 的关系

这是基于 OpenAI 官方 Codex 接口的独立客户端，不代表 OpenAI 官方背书；项目刻意不调用 ChatGPT 私有 backend。

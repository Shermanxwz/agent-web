# agent-web

[English](README.md) · [快速启动](#快速启动) · [三伴侣插件](#三伴侣插件) · [生态接入](#生态接入) · [本地验证](#本地验证)

**在自己的服务器上运行一个多引擎 AI 工作区。** 在电脑上打开项目，让编程代理处理文件，离开桌面后用手机查看进度、审核工具请求或接手浏览器。会话、附件、定时任务和回执都能在同一处找到。

工作区支持 **OpenAI Codex 官方 App Server**、**Google Antigravity 的 ACP 会话**、**DeepSeek Harness**、兼容 OpenAI 或 Anthropic 的自定义服务，以及按需运行的 Colab GPU。还可以单独启用 **Meta Muse、OpenAI Dots、Google Gemini Web**。三个伴侣共享工作区，各自维护话题和消息进度。

## 快速启动

准备 Node.js 24 和 npm。如果要使用 Codex，请以运行 Web 服务的账号安装并登录官方 CLI。以下命令把工作目录和登录令牌放在仓库之外。

```sh
git clone https://github.com/Shermanxwz/agent-web.git
cd agent-web
npm ci --ignore-scripts
umask 077
export CWEB_WORKSPACE="$HOME/projects"
export CWEB_STATE_DIR="$HOME/.local/state/agent-web"
export CWEB_TOKEN_FILE="$CWEB_STATE_DIR/web-token"
mkdir -p "$CWEB_WORKSPACE" "$CWEB_STATE_DIR"
if [ ! -s "$CWEB_TOKEN_FILE" ]; then
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' > "$CWEB_TOKEN_FILE"
fi
npm start
```

打开 [本机工作区](http://127.0.0.1:4173)，在登录页使用上面文件里的令牌。只使用其他引擎时，可在启动前设置 `CWEB_DISABLE_CODEX=1`。测试环境可设置 `CWEB_PORT=0`，实际分配的端口会显示在启动日志里。

默认只监听本机。需要从手机或其他电脑访问时，使用受信任的 HTTPS 入口，将 `CWEB_PUBLIC_ORIGIN` 设为准确的访问源，并允许代理传递流式响应。登录令牌、CLI 会话、浏览器控制端口和服务凭据留在服务端。参见[部署示例](deploy/)和[安全说明](SECURITY.md)。

## 三伴侣插件

**三伴侣可分别启用。** 什么都没配置时，侧边栏不显示三个伴侣按钮。配置其中一个，只出现对应入口。伴侣可主动发出提醒，也能从统一 MCP 中心领取问题、汇报进度、请你确认工具调用并交回结果。每条回执都对应具体的伴侣、话题和回合。

| 伴侣 | 消息如何送达 | 适合的工作方式 |
| --- | --- | --- |
| **Meta Muse** | [门铃脚本](scripts/muse-hook/)等待序号变化，收到唤醒信号后由客户端通过 MCP 读取待办。 | 在独立话题中跟踪长任务，查看进度、流式草稿、附件和终稿。 |
| **OpenAI Dots** | 客户端完成 Webhook 验证并订阅 MCP Events，接收新消息和交互结果。 | 在工作区检查绑定、投递和回复状态。断开绑定后仍能查看历史。 |
| **Google Gemini Web** | 邮件门铃唤醒网页端的定时规则。网页会话通过 MCP 拉取任务，独立规则可以分别绑定通道。 | 给不同主题分配命名会话，在对应标签页内审核请求，定时回执落回原话题。 |

### 开启入口

在运行 `npm start` 的环境中设置需要的目录。下例同时开启三个入口，沿用快速启动中的 `CWEB_STATE_DIR`。目录用于本地状态，首次连接仍需完成对应平台的登录和授权。

```sh
umask 077
export CWEB_MUSE_STATE_DIR="$CWEB_STATE_DIR/muse"
export CWEB_DOTS_STATE_DIR="$CWEB_STATE_DIR/dots"
export CWEB_GEMINI_STATE_DIR="$CWEB_STATE_DIR/gemini"
mkdir -p "$CWEB_MUSE_STATE_DIR" "$CWEB_DOTS_STATE_DIR" "$CWEB_GEMINI_STATE_DIR"
```

1. 打开工作台设置中的伴侣通道，查看需要接入的平台。Dots 已配置但尚未订阅时，可以从入口直接查看绑定引导。
2. 为远程 MCP 设置 `CWEB_COMPANIONS_PUBLIC_MCP_URL`，取值为 HTTPS 访问源加 `/companions/mcp`。同时发布 `/.well-known/oauth-protected-resource/companions/mcp`。用 `CWEB_COMPANIONS_OAUTH_CONFIG` 指向仓库外的私密 JSON 文件。
3. 按通道内显示的说明连接客户端。发一条测试消息，在同一话题检查接单、进度和终稿。服务端协议见 [MCP 中心](src/companions/hub.mjs)与[工具定义](src/companions/mcp.mjs)。
4. 在定时任务中选择一次性执行或 cron，绑定已有会话或伴侣话题。例如让 Muse 汇总晨报、Dots 提醒评审、Gemini 在独立话题中跟进调研。每个任务保留自己的执行记录和回执。

**OAuth 配置。** JSON 文件需填写 `public_url`、`metadata_url`、`issuer`、`introspection_endpoint`、`introspection_client_id`、`introspection_client_secret`、`allowed_subjects` 和 `required_scope`。明确列出允许的账号主体，权限范围使用 `companions`。[验证器](src/companions/oauth.mjs)核验令牌的发行方、有效状态、期限、主体、权限和目标资源。未配置验证器时，外部 MCP 请求会被拒绝。已有兼容 Keycloak 环境可参考[配置脚本](scripts/provision-companions-oauth.py)，先核对 realm 和容器布局。

| 通道 | 连接配置 |
| --- | --- |
| Muse | `CWEB_MUSE_DOORBELL_ID` 使用 16–128 位 URL 安全随机字符串。脚本端的 `CWEB_DOORBELL_URL` 指向 HTTPS 下的 `/companions/doorbell/<id>`。请保密完整地址。 |
| Dots | 用经授权的 MCP 客户端订阅 `message.created` 与 `interaction.responded`，提供可达的 HTTPS 回调地址。派发任务前先检查绑定状态。 |
| Gemini | `CWEB_GEMINI_DOORBELL_TO` 指定收件地址。`CWEB_GEMINI_SMTP_CONFIG_FILE` 指向含 `host`、`port`、`user`、`pass`、`from` 的受限 JSON 文件以使用 STARTTLS。使用 Resend 时配置 `CWEB_GEMINI_RESEND_KEY_FILE` 和 `CWEB_GEMINI_DOORBELL_FROM`。从话题管理界面复制对应规则。 |

### 在对话里审核，在原网页接管

展开工具请求可以查看参数并选择原页面提供的操作。**自动允许默认关闭**，可在通道设置内单独开启。接入[云端浏览器](https://github.com/Shermanxwz/cloud-browser-mcp)后，打开已绑定的原标签页即可查看现场。遇到登录、验证或需本人判断的操作时，接管该页，处理完再返回会话。详见[消息回执、停止与重连](docs/companion-turn-lifecycle.md)。

## 选择引擎

| 引擎 | 接入方式 | 运行特点 |
| --- | --- | --- |
| OpenAI Codex | `CWEB_CODEX_BIN` 指定 CLI，默认用 stdio。也可配置 `CWEB_CODEX_TRANSPORT=websocket` 和 `CWEB_CODEX_SERVER_URL`。 | 读取已安装 CLI 的稳定版和实验版协议定义，按 Schema 校验方法。官方运行时保留原生线程。 |
| Google Antigravity | 用 `agy` 登录。非默认安装路径可设 `CWEB_AGY_BIN`，并用 `CWEB_AGY_ACP=1` 选择 ACP。 | 支持恢复和分叉会话，展示中间步骤、后台任务、工具结果与用量。 |
| DeepSeek Harness | 安装 `dsh` 或配置 `CWEB_DSH_BIN`，在模型设置中添加服务。 | 使用原生运行器处理 DeepSeek 和自定义服务路由。 |
| 自定义服务与 Colab | 选择兼容 OpenAI 或 Anthropic 的接口，或连接托管推理桥。 | 每个账号使用稳定 ID。GPU 请求发送前核对已加载模型和实际上下文窗口，尚未就绪时保留草稿。 |

配置详见 [Harness 直连](docs/HARNESS_DIRECT.md)和 [Colab 就绪检查](docs/COLAB_READINESS.md)。`CWEB_CUSTOM_PROVIDERS_FILE` 可指定状态目录之外的服务配置文件，凭据文件不应提交到 Git。

## 生态接入

```mermaid
flowchart LR
  UI["桌面与手机"] --> Web["agent-web"]
  Web --> Engines["Codex · Antigravity · Harness"]
  Web <--> Hub["三伴侣 MCP 中心"]
  Hub <--> Topics["Muse · Dots · Gemini Web"]
  Web --> Memory["MemoryBridge"]
  Memory --> GUI["Device-Bridge 图形控制"]
  Web --> Gateway["mcp-gateway"]
  Web --> Browser["cloud-browser-mcp"]
  Web --> Flow["google-flow-mcp"]
  Flow --> Browser
  Web --> Ultra["google-ultra-mcp"]
  Cleaner["Auto-Cleaner"] -. 清理临时文件 .-> Browser
```

各组件可独立安装。未配置的云浏览器、Flow、记忆路由和可选计费卡片默认隐藏。

| 项目 | 用途与配置 |
| --- | --- |
| [MemoryBridge](https://github.com/Shermanxwz/MemoryBridge) | 接入长期记忆与 Device-Bridge。选中已登记设备，读取窗口和无障碍树，查看截图，执行 GUI 操作后再核对画面。`MEMORYBRIDGE_SPOOL_DIR` 指向本地交接队列。`CWEB_MEMORYBRIDGE_SUMMARY_ENV_FILE` 指向实际存在的配置文件时显示路由面板。 |
| [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp) | `CWEB_CLOUD_BROWSER_URL` 指向查看器。需要唤醒和页面审核时，另配本机控制器的 `CWEB_CLOUD_BROWSER_ADMIN_URL`、`CWEB_CLOUD_BROWSER_ADMIN_TOKEN` 与 `CWEB_CLOUD_BROWSER_CDP_URL`。 |
| [mcp-gateway](https://github.com/Shermanxwz/mcp-gateway) | 以 stdio 或 Streamable HTTP 注册网关，在统一目录检索工具并路由到各自的上游。 |
| [google-flow-mcp](https://github.com/Shermanxwz/google-flow-mcp) | `CWEB_FLOW_MCP_URL` 指向服务根地址，例如 `http://127.0.0.1:18940`。`FLOW_OUTPUTS_DIR` 指向 Flow 工作目录的 `outputs` 子目录，供点数、项目操作和内联媒体预览使用。 |
| [google-ultra-mcp](https://github.com/Shermanxwz/google-ultra-mcp) | 连接 Colab 推理、GPU 状态和 Google Cloud 账单。`CWEB_COLAB_INFER_CHANNEL_SECRET_FILE` 与推理桥共用权限为 `0600` 的通道文件。本机接口为 `http://127.0.0.1:18771/v1`。 |
| [Auto-Cleaner](https://github.com/Shermanxwz/Auto-Cleaner) | 按需管理宿主机临时文件、日志与浏览器缓存的保留周期。启用清理前先核对预演结果。 |

**实时用量。** Google 监控使用回环地址 `CWEB_GOOGLE_MONITOR_BASE_URL`，并以相同前缀配置 `TOKEN_URL`、`CLIENT_ID`、`CLIENT_SECRET_FILE`、`RESOURCE` 和 `SCOPE`。只读监控使用 `google_ultra_monitor_read`，需要 GPU 开关机时再加入 `google_ultra_monitor_power`。DeepSeek 和 Vercel AI Gateway 由已配置的服务账号提供余额。界面会标明读数是否来自过期缓存。

**可选邮件应用。** 从自己的应用列表取得连接器 ID，按需在服务端环境设置 `CWEB_GMAIL_CONNECTOR_ID`、`CWEB_OUTLOOK_EMAIL_CONNECTOR_ID` 或 `CWEB_ICLOUD_MAIL_CONNECTOR_ID`。未使用的项留空。Gmail 也保留按应用名称识别的方式。ID 只用于匹配已安装的应用，仍须完成账户授权，并遵守工具可见范围和操作审批设置。

## 日常工作

- **项目集合**按根目录整理项目，普通会话可使用独立工作目录。桌面与手机都能查看文件、图片、代码和工具执行记录。
- **定时任务**支持 cron 和单次调度、绑定已有线程或伴侣、查看执行历史与送达状态。
- **MCP Apps** 按 `2026-01-26` 宿主协议运行，使用双层 iframe 沙箱。启用实验能力后，**Dynamic Tool Host** 通过 `CWEB_DYNAMIC_TOOLS_FILE` 加载经过审核的 JSON 配置。接口见[宿主契约](docs/HOSTS.md)。
- **Web 推送**按需订阅。点击通知可回到对应的会话或待审核请求，前台回执用于减少重复投递。

## 本地验证

```sh
npm run manifest:verify
npm run check
npm test
npm run test:sync
python3 -B -m unittest discover -s test/deploy
npx playwright-core install chromium
npm run test:e2e
```

已有 Chromium 可用 `CWEB_CHROMIUM_PATH` 指定可执行文件。[插件启动测试](test/e2e/plugins.test.mjs)会在随机端口验证空配置和启用配置两种界面。安装官方 CLI 后可运行 `npm run seal:protocol` 与 `npm run audit:official` 校验协议。主动改动源码后，用 `npm run manifest` 更新受版本控制的清单。

## 项目时间线

[第一条提交](https://github.com/Shermanxwz/agent-web/commit/d0d4e0544f0785badae07faae0a77f9d97f9c63e)记录于 **2026-08-24 21:23:14（UTC+8）**。早期 98 条提交持续到 2026-10-25。以维护者记录的 DSH-GO 起步日 2026-10-25 为参照，OWeb 提前 62 个日历日起步。独立版本直接接续这段历史。

本项目独立开发，采用 [MIT 许可证](LICENSE)。

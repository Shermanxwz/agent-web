# agent-web

[English](README.md) · [界面预览](#界面预览) · [三伴侣中枢](#三伴侣中枢) · [官方接口合规与安全边界](#官方接口合规与安全边界) · [快速启动](#快速启动) · [多引擎支持](#多引擎支持) · [生态接入](#生态接入)

**自托管多引擎 AI 工作区——开源圈罕见的、基于纯官方协议的「三伴侣（Meta Muse · OpenAI Dots · Google Gemini Web）」统一中枢。**

在电脑上打开项目，把任务交给本地编程引擎（**OpenAI Codex 官方 App Server**、**Google Antigravity ACP**、**DeepSeek Harness** 或自定义/Colab GPU 服务），离开桌面后用手机无缝查看进度；更重要的是，把原本割裂在各自官方网页/应用里的 **Meta Muse、OpenAI Dots、Google Gemini Web** 统一接入同一个侧边栏——**零逆向私有 API**、**0 Token 热待命秒级唤醒**、**多频道并行独立话题**、**会话内统一审批工具调用**，配合云端浏览器支持**可选无人值守全自动放行官方工具审批卡**以及**一键跳转官方原网页人工接管**。

![agent-web 三伴侣统一中枢架构与官方协议合规边界](docs/assets/three-companions-architecture.png)

---

## 界面预览

### 统一多引擎编程工作区 & 三伴侣侧边栏

左侧同时呈现 **Meta Muse / OpenAI Dots / Google Gemini Web** 三伴侣实时状态与额度监控，顶部一键联动 **云端浏览器（Cloud Browser）**，主区无缝切换 **Codex / Antigravity / DeepSeek**：

![agent-web 统一多引擎工作区与三伴侣侧边栏](docs/assets/workspace-overview.png)

### Meta Muse — 0 Token 热待命（`< 1s` 唤醒）与会话内人工审批

![Meta Muse 0-Token 热待命与会话内审批卡片](docs/assets/three-companions-muse.png)

### OpenAI Dots — 官方 MCP Events 订阅与主动镜像推送

![OpenAI Dots 官方 MCP Events 与送达回执](docs/assets/three-companions-dots.png)

### Google Gemini Web — 多独立并行通道与审核原页绑定

![Google Gemini Web 多独立并行通道管理](docs/assets/gemini-parallel-channels.png)

---

## 三伴侣中枢

主动式 AI 伴侣通常各自锁在独立的官方网页和 App 里：上下文分散、定时任务各自为政、每遇到一次工具授权都要在不同标签页之间来回切换。

`agent-web` 用**一个自托管、受 OAuth 保护的统一 MCP 中心**将 **Meta Muse、OpenAI Dots、Google Gemini Web** 编排到同一套时间线里——**全程仅使用三大平台的官方公开扩展机制**（官方 Hook、远程 MCP、MCP Events Webhook 与用户自建规则）。

```mermaid
flowchart LR
  User["桌面 / 手机端 UI"] <--> Web["agent-web 服务端"]
  Web <--> Hub["三伴侣统一 MCP 中心\n(OAuth 2.0 + RFC 9728)"]

  Hub -- "盲门铃唤醒\n(0 Token 热待命 <1s)" --> MuseHook["Meta Muse\n官方 Hook + MCP"]
  MuseHook -- "领单 · 流式草稿 · 终稿" --> Hub

  Hub -- "签名 MCP Events\n(message.created / interaction)" --> Dots["OpenAI Dots\n官方 MCP 客户端"]
  Dots -- "回执 · 进度 · 终稿" --> Hub

  Hub -- "独立通道邮件门铃" --> Gemini["Google Gemini Web\n用户自建规则 + MCP"]
  Gemini -- "多话题并行 · 回执" --> Hub

  Web -. "可选：原页现场审核\n与人工接管" .-> Browser["cloud-browser-mcp\n(官方原标签页)"]
```

### 三伴侣的核心独创设计

| 伴侣平台 | 官方通信与唤醒机制 | 在 `agent-web` 中获得的独有体验 |
| --- | --- | --- |
| **Meta Muse** | **零 Token 热待命（Warm-Wait）盲门铃**（[`scripts/muse-hook/`](scripts/muse-hook/)）。外层官方 Hook 仅长轮询不含任何密钥与隐私的盲门铃地址；回复完成后，热态工作进程通过 `codex-web-warm-wait.sh` 保持挂起等待，**等待期间 0 次 LLM 调用、0 Token 消耗**，追问 **< 1 秒热唤醒并复用上下文**，彻底免去反复冷启动。 | 多话题长任务追踪、阶段进度条、流式草稿、附件回传、45 秒冷启动防重去重与热态进程崩溃自动自愈。 |
| **OpenAI Dots** | **官方签名 MCP Events Webhook**。已鉴权的官方 MCP 客户端订阅 `message.created` 与 `interaction.responded` 事件，由服务端通过受验 HTTPS 回调实时投递——不轮询、不抓包、不碰非官方接口。 | 绑定前的清晰引导入口、绑定后的送达/进度/终稿回执、交互确认卡片，以及断开绑定后完整保留的历史记录。 |
| **Google Gemini Web** | **多独立频道 + 邮件门铃触发**。支持创建多个命名独立会话，每个会话绑定独立的 `channel_id` 与用户在官方网页手动设置的邮件触发规则，同时兼容共享定时通道。 | 真正的多话题并行 Gemini Web 会话、跨主题定时任务精准回落原话题、绑定原标签页查看现场与会话内授权卡片。 |

### 统一回合归属、会话内审批与原网页接管

- **确定性回合归属**：由统一中心维护队列，每次接单、进度上报、草稿流（`final: false`）、审批卡片和终稿（`final: true`）均严格绑定 `(companion, thread_id, turn_id)`，前序回合的迟到消息绝不会误终结下一轮提问。
- **60 秒一次性票据的会话内审批**：直接在聊天流内展开工具调用参数，点选原平台提供的原生按钮。每次提交均在内存中绑定 `(登录会话, 伴侣, 线程, 回合, 原标签页, 按钮实体, 请求内容摘要)` 的 **60 秒一次性票据**，实际点击前重新核验原页面状态，跨设备仅消费一次。
- **配合云端浏览器可选「无人值守全自动审批（`unattended_review`）」+ 一键人工接管**：工具审批默认由本人手动确认；接入 [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp) 后，可在 **工作台设置 → 伴侣通道** 中按需开启**「无人值守自动允许（`unattended_review`）」**——三伴侣跑后台或过夜长任务时，系统会自动核验并放行官方平台的工具调用审批卡（优先选择永久/会话级允许），彻底不卡授权弹窗；同时遇到登录、2FA、Passkey、CAPTCHA / Turnstile 人机验证、支付确认或平台安全拦截时一律自动暂停，等你一键点进官方原标签页人工接管。
- **跨平台定时任务调度**：可把一次性或 Cron 定时任务绑定到任意编程会话或伴侣话题（例如 Muse 定时晨报、Dots 评审提醒、Gemini 独立话题跟进调研），各自独立保存执行记录与投递回执。

> 深入阅读：**英文完整架构、协议与合规指南 [`docs/THREE_COMPANIONS.md`](docs/THREE_COMPANIONS.md)** · **中文回合生命周期、审批与容错详述 [`docs/companion-turn-lifecycle.md`](docs/companion-turn-lifecycle.md)**。

---

## 官方接口合规与安全边界

把官方 AI 伴侣平台整合进自托管工作区，最核心的前提是边界清晰、技术合规。`agent-web` 在代码与协议层明确落实以下 5 条约束：

1. **零逆向私有 API、零窃取或导出凭据**  
   不逆向任何平台的私有 HTTP/WebSocket 协议，不抓取隐藏接口，不注入、不窃取、不导出任何平台的 Cookie 或 Session Token。全部采用 **BYOA（自带本人官方账号）** 模式，仓库内不含任何凭据。
2. **100% 走各平台官方公开扩展能力**  
   - **Meta Muse**：仅使用官方 Hook 脚本 + 标准远程 MCP；  
   - **OpenAI Dots**：仅使用官方 MCP Events Webhook 订阅；  
   - **Google Gemini Web**：仅使用用户本人在官方网页手动创建的规则 + 标准远程 MCP。
3. **严格 OAuth 2.0 + RFC 9728 鉴权隔离**  
   Web 登录态与远程 MCP Bearer 鉴权彻底分离。[OAuth 验证器](src/companions/oauth.mjs) 强制校验发行方、活跃状态、过期时间、显式白名单 `allowed_subjects`、`companions` 作用域及精确资源地址（`/.well-known/oauth-protected-resource/companions/mcp`）。未配置验证器时，所有外部 MCP 调用默认拒绝（fail-closed）。
4. **默认人工逐项审批——绝不绕过登录与风控机制**  
   工具授权默认由本人手动确认。即使在设置中主动开启针对官方工具卡的自动允许，`agent-web` 也**绝不绕过**账号登录、2FA、通行密钥（Passkey）、CAPTCHA / Turnstile 人机验证、支付确认或平台安全拦截——遇到这些场景一律提示并交由本人在官方原网页手动完成。
5. **默认全隐藏（Opt-In）且零隐蔽账号自动化**  
   未配置伴侣状态目录时，侧边栏不展示任何三伴侣入口。`agent-web` 不扫描用户的 Google 任务列表，不替用户自动创建平台规则，不读取无关标签页或第三方站点内容，也不会为了被动巡检主动唤醒休眠中的云端浏览器。

---

## 按需启用三伴侣通道

在启动 `npm start` 前，只需为你想启用的伴侣设置状态目录；三个都不设时，界面保持纯粹的编程工作区。创建目录仅用于开启本地状态与入口，不会替你登录任何外部账号。

```sh
umask 077
export CWEB_MUSE_STATE_DIR="$CWEB_STATE_DIR/muse"
export CWEB_DOTS_STATE_DIR="$CWEB_STATE_DIR/dots"
export CWEB_GEMINI_STATE_DIR="$CWEB_STATE_DIR/gemini"
mkdir -p "$CWEB_MUSE_STATE_DIR" "$CWEB_DOTS_STATE_DIR" "$CWEB_GEMINI_STATE_DIR"
```

1. 打开 **工作台设置 → 伴侣通道** 查看对应平台的接入指引。Dots 配置好状态目录但在客户端订阅前，入口会直接呈现绑定引导。
2. 为远程 MCP 暴露 HTTPS 入口：设置 `CWEB_COMPANIONS_PUBLIC_MCP_URL` 为 `<你的 HTTPS 源>/companions/mcp`，发布 `/.well-known/oauth-protected-resource/companions/mcp`，并将 `CWEB_COMPANIONS_OAUTH_CONFIG` 指向仓库外权限为 `0600` 的 JSON 文件。
3. 按界面指引连接官方客户端，发送一条测试消息，在同一话题确认领单、进度与终稿回传。完整协议见 [`src/companions/hub.mjs`](src/companions/hub.mjs) 与 [`src/companions/mcp.mjs`](src/companions/mcp.mjs)。
4. 在定时任务中可按需给任意伴侣话题绑定一次性或 Cron 调度。

**OAuth 配置契约。** 外部 JSON 需提供 `public_url`、`metadata_url`、`issuer`、`introspection_endpoint`、`introspection_client_id`、`introspection_client_secret`、`allowed_subjects` 与 `required_scope`（`companions`）。兼容 Keycloak 的参考初始化脚本见 [`scripts/provision-companions-oauth.py`](scripts/provision-companions-oauth.py)。

| 通道 | 附加投递配置 |
| --- | --- |
| **Meta Muse** | 设置 `CWEB_MUSE_DOORBELL_ID`（16–128 位 URL 安全随机串）；Hook 侧将 `CWEB_DOORBELL_URL` 指向 `https://<origin>/companions/doorbell/<id>` 并部署 [`scripts/muse-hook/`](scripts/muse-hook/)，完整地址按密钥保管。 |
| **OpenAI Dots** | 通过已鉴权的 MCP 客户端订阅 `message.created` 与 `interaction.responded` 并提供可达的 HTTPS 回调地址，派发前在侧栏确认绑定状态。 |
| **Google Gemini Web** | 设置 `CWEB_GEMINI_DOORBELL_TO`。使用 STARTTLS 时将 `CWEB_GEMINI_SMTP_CONFIG_FILE` 指向权限 `0600` 的 JSON 文件（`host`、`port`、`user`、`pass`、`from`）；使用 Resend 时配置 `CWEB_GEMINI_RESEND_KEY_FILE` 与 `CWEB_GEMINI_DOORBELL_FROM`。在话题管理界面一键复制各独立话题的规则模板。 |

---

## 快速启动

准备 Node.js 24 和 npm。如需使用 Codex，请以运行服务端的系统账号安装并登录官方 Codex CLI。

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

打开 [http://127.0.0.1:4173](http://127.0.0.1:4173)，输入 `$CWEB_TOKEN_FILE` 里的令牌登录。不使用 Codex 时可在启动前设置 `CWEB_DISABLE_CODEX=1`；测试可设 `CWEB_PORT=0` 自动分配端口。

默认仅监听回环地址。需要手机或远程访问时，在受信任的 HTTPS 反向代理后暴露，将 `CWEB_PUBLIC_ORIGIN` 设为准确源并放行流式响应。登录令牌、CLI 会话、浏览器控制端与服务凭据均留在服务端。参见[部署示例](deploy/)和[安全说明](SECURITY.md)。

---

## 多引擎支持

| 引擎 | 接入方式 | 运行特点 |
| --- | --- | --- |
| **OpenAI Codex** | 默认通过 `CWEB_CODEX_BIN` + `stdio`，也支持 `CWEB_CODEX_TRANSPORT=websocket` 与 `CWEB_CODEX_SERVER_URL` | 从已安装 CLI 生成稳定版与实验版 Schema 注册表并校验方法，原生线程留在官方运行时。 |
| **Google Antigravity** | 使用 `agy` 登录；非默认路径设 `CWEB_AGY_BIN`，`CWEB_AGY_ACP=1` 启用 ACP | 复用热态会话，实时展示思考步骤、后台任务、工具结果与额度。 |
| **DeepSeek Harness** | 安装 `dsh` 或配置 `CWEB_DSH_BIN`，在模型设置中添加服务 | 使用原生运行器处理 DeepSeek 与自定义服务路由。 |
| **自定义服务与 Colab GPU** | 兼容 OpenAI / Anthropic 的接口，或接入托管 Colab 推理桥 | 每个账号拥有稳定 ID；托管 GPU 发请求前先核对已加载模型与实际上下文窗口，冷态时保留草稿不丢。 |

详见 [Harness 直连](docs/HARNESS_DIRECT.md) 与 [Colab 就绪检查](docs/COLAB_READINESS.md)。服务配置文件留在 Git 之外（`CWEB_CUSTOM_PROVIDERS_FILE` 可覆写默认路径）。

---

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

所有外部组件均为独立可选插件；未配置时相关按钮、云端浏览器、Flow、记忆路由和计费卡片全部保持隐藏。

| 项目 | 用途与接入方式 |
| --- | --- |
| [MemoryBridge](https://github.com/Shermanxwz/MemoryBridge) | 基于 Qdrant 的长期记忆与 **Device-Bridge** 跨设备（Windows / Linux）多模态桌面看屏与操控。`MEMORYBRIDGE_SPOOL_DIR` 指向本地交接队列；`CWEB_MEMORYBRIDGE_SUMMARY_ENV_FILE` 存在时显示路由面板。 |
| [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp) | **空闲 0 MB 休眠**、按需唤醒、支持人工接管的持久化 Chrome。`CWEB_CLOUD_BROWSER_URL` 指向查看器，本机控制器另配 `CWEB_CLOUD_BROWSER_ADMIN_URL`、`CWEB_CLOUD_BROWSER_ADMIN_TOKEN` 与 `CWEB_CLOUD_BROWSER_CDP_URL`。 |
| [mcp-gateway](https://github.com/Shermanxwz/mcp-gateway) | 零 npm 依赖的通用多上游 MCP 网关，聚合远端 MCP、本地工具与 REST API，支持渐进式工具检索省上下文。 |
| [google-flow-mcp](https://github.com/Shermanxwz/google-flow-mcp) | 配置 `CWEB_FLOW_MCP_URL`（如 `http://127.0.0.1:18940`）与 `FLOW_OUTPUTS_DIR`，支持文生图/视频、蒙版局部编辑、点数与内联预览。 |
| [google-ultra-mcp](https://github.com/Shermanxwz/google-ultra-mcp) | 统一管理 Google Cloud、Colab 按需 GPU 推理与 NotebookLM。`CWEB_COLAB_INFER_CHANNEL_SECRET_FILE` 指向共享的 `0600` 通道密钥文件（`http://127.0.0.1:18771/v1`）。 |
| [Auto-Cleaner](https://github.com/Shermanxwz/Auto-Cleaner) | Linux / Windows 规则化清理宿主机日志、临时文件与浏览器缓存，支持先预览与审计追踪。 |

**实时用量监控。** Google 监控使用回环 `CWEB_GOOGLE_MONITOR_BASE_URL` 及同前缀的 `TOKEN_URL`、`CLIENT_ID`、`CLIENT_SECRET_FILE`、`RESOURCE`、`SCOPE`（只读用 `google_ultra_monitor_read`，需要开关 GPU 时再加 `google_ultra_monitor_power`）。DeepSeek 与 Vercel AI Gateway 卡片由已配置账号提供余额，并区分过期缓存与实时读数。

**可选邮件应用。** 按需在服务端环境设置 `CWEB_GMAIL_CONNECTOR_ID`、`CWEB_OUTLOOK_EMAIL_CONNECTOR_ID` 或 `CWEB_ICLOUD_MAIL_CONNECTOR_ID`（取自本人账号的应用目录）。ID 仅用于匹配已安装应用，账户授权、工具可见范围与审批规则照常生效。

---

## 日常工作

- **项目集合**：按根目录整理项目，普通会话保留独立工作目录；桌面与手机端均可顺畅查看文件、图片、代码与工具输出。
- **定时任务**：支持 Cron 与单次调度，可绑定任意编程线程或三伴侣话题，保留完整执行记录与送达回执。
- **MCP Apps 与动态工具宿主**：按 `2026-01-26` 宿主契约在双层 iframe 沙箱中运行 MCP Apps；启用实验支持后可通过 `CWEB_DYNAMIC_TOOLS_FILE` 加载经审核的 JSON 工具定义。详见[宿主契约](docs/HOSTS.md)。
- **Web 推送**：按需订阅，点击通知直达对应会话或待审批请求，带前台回执去重。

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

已有 Chromium 可通过 `CWEB_CHROMIUM_PATH` 指定路径。[插件启动测试](test/e2e/plugins.test.mjs)会同时覆盖空配置与三伴侣启用状态。三伴侣专项单测与 E2E 复核命令见 [`docs/THREE_COMPANIONS.md`](docs/THREE_COMPANIONS.md)。安装官方 Codex CLI 后可执行 `npm run seal:protocol` 与 `npm run audit:official`。主动修改源码后运行 `npm run manifest` 更新清单。

## 项目时间线

[第一条提交](https://github.com/Shermanxwz/agent-web/commit/d0d4e0544f0785badae07faae0a77f9d97f9c63e)记录于 **2026-08-24 21:23:14（UTC+8）**，前 98 条提交延续至 2026-10-25（早于维护者记录的 DSH-GO 起步日整整 62 天），现行独立版本直接接续这段历史。独立项目，采用 [MIT 许可证](LICENSE)。

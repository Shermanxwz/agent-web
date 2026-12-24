# Native everyday workflows / 官方日常操作

The header's conversation-action button offers **Fork conversation** and **Code review**. Each completed turn has an action button for a fork through that turn, or a revert before it. Unsupported actions are hidden according to the installed CLI's schema, not a hard-coded CLI version.

顶栏的会话操作按钮提供「创建分支」和「代码审查」。每个已完成轮次旁的按钮提供「分支到此轮」或「回退到此轮之前」。是否显示取决于当前 CLI 实际导出的接口，不固定到某个版本。

- Fork: official `thread/fork`, optionally `lastTurnId`; original history stays unchanged.
- Revert: official `thread/revert(beforeTurnId)` after confirmation. **Conversation history only: files on disk are NOT reverted.**
- Review: official `review/start`, inline delivery. Choose uncommitted changes, a base branch, a commit SHA, or custom instructions. Stop and live activity use the existing native turn lifecycle.

分支不修改原会话。回退只删选定轮次及后续会话历史，**不会回滚磁盘文件**，界面在执行前提醒。审查可选未提交修改、基础分支、提交 SHA 或自定义要求，使用官方审查接口，不伪造用户消息。

Actions require an idle conversation and Web write access. Switching conversations during a dialog/request cannot redirect the newer selection. Gateway idempotency IDs prevent retry duplication. Uncertain outcomes are retained across page refresh, not automatically resubmitted. The original request can be checked within the same gateway boot and nine-minute safe retry window. After a gateway restart or expiry, inspect official history before starting another operation.

操作要求会话空闲且网页可写。切会话后，旧弹窗不能写入旧会话，旧请求不能把页面拉回去。结果不明时保留原请求 ID，不自动重复执行；同次网关启动、九分钟内可核对原请求。网关重启或超时后应先检查官方记录。

## Model-free account renewal / 无模型续期

Owner renewal starts a short-lived official stdio App Server with the owner's `CODEX_HOME` and calls `account/read({ refreshToken: true })`. It never calls `turn/start` or `codex exec`, creates no conversation and consumes no model generation. The official runtime owns token rotation. Collection copies keep their refresh token empty and are synchronized atomically. External-token logins remain the external host's responsibility.

续期使用宿主官方 App Server 的 `account/read`，不再调用小模型，不创建会话。刷新由官方运行时负责；集合副本不含宿主 refresh token。外部托管 token 的续期仍由其宿主负责。

## Frontend boundaries and browser regression / 模块边界与浏览器回归

`public/thread-actions.js` owns action validation, confirmation, native requests and navigation guards. Existing composer, uploads and dialogs stay separate. This is incremental separation, not a frontend framework rewrite.

`npm run test:e2e` runs the real frontend in Chromium against an isolated deterministic gateway fixture. It covers repeated Enter/click, upload retry/cancel, drafts, steering receipts, navigation races, collections recovery, mobile sizing, fork/revert/review and dialogs. No production account, token, conversation or model call is used. Run these checks directly on development hosts; GitHub Actions remains disabled. “Permanent” means the test stays in the repository and runs automatically, not a browser daemon on the production machine.

前端按职责逐步拆分，本次会话操作放到独立模块，不整站重写。浏览器回归随仓库提交，在本机或开发机直接运行（GitHub Actions 保持关闭），覆盖真实页面交互，但不向生产会话发送测试消息。「常驻」指测试长期保留并自动运行，不是生产机常开浏览器。

Install dev dependencies with `npm ci --ignore-scripts`, then `npx playwright-core install chromium` and `npm run test:e2e`. `CWEB_CHROMIUM_PATH` selects an existing Chromium executable. Playwright is development-only. The only runtime dependency is pinned `web-push@4.0.0`, for standard Web Push encryption and VAPID signing.


## Task notifications / 任务通知

Settings → Task notifications enables or disables the current browser/device and offers a test notification. Permission is requested only from the enable button. Each phone and computer opts in separately. HTTPS and browser Web Push support are required; iPhone/iPad users must install the site on the Home Screen. Actual delivery remains subject to browser/OS/network controls. Headless regression does not certify physical-device delivery.

User-visible alerts use standard high Web Push urgency, which permits prompt delivery to sleeping devices. HTTP acceptance by FCM/APNs is not a receipt from the phone. The notification worker reports reception and the result of `showNotification` using a delivery/device-scoped MAC inside the encrypted payload; this write-only endpoint works after the login cookie expires and cannot read data or change subscriptions. Receipts expire with their delivery records. A successful display request does not prove the OS showed a banner or sound. Test status distinguishes service acceptance, device receipt, and display failure. The expandable troubleshooting control can request a local system notification without using the push network; it does not require disabling or re-enabling the subscription. Android additionally needs a working Google push connection and OS permission for Chrome/the installed web app.

The gateway observes native `turn/started` / `turn/completed` events (including the adapters for AGY and Harness). Only completed or finally failed root turns notify. Compaction, auth turns, tool/child completion and manual stop do not. A notification names the conversation and turn outcome; it does not include conversation text or claim the entire project was verified. Standard Web Push is a browser capability, not a provider inference API, and uses no extra model call.

A private `task-notifications.sqlite` in the host state directory keeps subscriptions, VAPID identity, tracked runs, terminal events and delivery state. Remote collection gateways keep their own terminal event stream; the primary host polls its durable cursor even with all pages closed and owns subscriptions/delivery. Native recovery uses official read/resume and bounded turn metadata only. It never resends prompts. External recovery reads the adapter's own terminal ledger only after a run is no longer active.

After recording a terminal event, the server gives open pages two seconds to acknowledge that this device is focused, visible and viewing that exact conversation/scope. Only that device is suppressed. Missing/late acknowledgments favor delivery. The notification-only Service Worker always displays a received push; it never caches chat/history and never suppresses pushes silently. Clicking opens the correct conversation and collection through the usual login gate.

Delivery retries are bounded (six attempts, at most 24 hours). Retries reuse notification tags; a provider accepting a request just before a connection loss may still cause replacement delivery. Invalid 404/410 subscriptions are removed. Event/delivery records and inactive run references expire after seven days; valid subscriptions remain until disabled or invalid. These are gateway-owned maintenance rules, independent of Auto-Cleaner. Push failures are logged by bounded error codes and cannot fail a model request. Subscription endpoints/keys and VAPID private keys must not be logged or committed.

The sender accepts only browser push-service HTTPS endpoints (Google, Mozilla, Apple and Windows), validates encryption keys and the DNS answers actually used for TLS, rejects private addresses and never follows redirects. `/api/push/*` is authenticated, mutations require same-origin validation, and device controls always belong to the primary host even when a collection is selected.

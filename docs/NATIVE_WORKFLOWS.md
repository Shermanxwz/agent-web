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

`npm run test:e2e` runs the real frontend in Chromium against an isolated deterministic gateway fixture. It covers repeated Enter/click, upload retry/cancel, drafts, steering receipts, navigation races, collections recovery, mobile sizing, fork/revert/review and dialogs. No production account, token, conversation or model call is used. CI runs it on pushes, pull requests and the scheduled compatibility checks. “Permanent” means the test stays in the repository and runs automatically, not a browser daemon on the production machine.

前端按职责逐步拆分，本次会话操作放到独立模块，不整站重写。浏览器回归随仓库提交，推送、PR 和定时 CI 自动执行，覆盖真实页面交互，但不向生产会话发送测试消息。「常驻」指测试长期保留并自动运行，不是生产机常开浏览器。

Install dev dependencies with `npm ci --ignore-scripts`, then `npx playwright-core install chromium` and `npm run test:e2e`. `CWEB_CHROMIUM_PATH` selects an existing Chromium executable. Playwright is development-only; runtime dependencies remain empty.

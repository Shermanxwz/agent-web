# Native Web synchronization / 原生 Web 自动同步

## 中文

这是可选的 Linux 管理员部署工具，不是 Web 网关的一部分。两套仓库的
`deploy/native-web-sync/` 保持相同内容；一台来源主机只安装一份发送端，
即可同时管理 Codex Web 与 Claude Web。它单向同步来源主机到开发机，
不自动提交 Git、不从 GitHub拉取、不升级官方 CLI/SDK。

### 同步边界

- 代码只来自已通过 `SOURCE_MANIFEST.sha256` 校验、静态检查及单元/集成测试
  的不可变快照。来源变动需稳定两分钟；检查不通过不部署。
- MCP 只同步来源账户的全局服务器定义。Claude 账户连接器、插件内 MCP、
  项目内 MCP 和 OAuth 登录不是此工具复制的对象。来源已删除的托管名称会从
  开发机移除，开发机独有名称保留；集合自己的 MCP 勾选不改动。
- Codex 仅合并原生配置中的 MCP 表；其余模型、审批、项目和主机设置需经 TOML
  解析证明不变。Claude 仅原子更新账户配置的 `mcpServers` 字段，保留其他字段。
  并发修改会重试或中止，不强行覆盖。
- HTTP MCP 的 bearer/env/header-helper 凭据会解析并通过 SSH 加密输入传递，
  写入开发机私有配置（0600），不进入 Git、命令行参数或常规日志。Claude 的
  header helper 是管理员已经信任的本机 shell 命令；此能力不开放给 Web 用户。
  Codex 未适配的 header helper 会报错，不静默丢弃凭据。
- 不复制官方登录文件、会话历史、集合目录、上传附件或设备环境文件；不停止
  来源主机的官方运行时。stdio MCP 的程序、依赖、工作目录及所需环境必须预先在
  开发机准备好；不复制 npm 包、插件、技能或任意主机文件。

### 安全更新

发送端先检查活动任务与后台命令；未知状态也视为忙。确认为空闲后，只暂时停止
此应用的 HTTP 转发服务，不停止共享 SSH/存储连接。接收端再次检查两次任务状态、
等待旧 HTTP 连接排空，才更新空闲后端。忙时保持待更新，不打断任务。

Claude 的前台状态为空闲不等于没有原生工作：后台/前台工具、排队输入、审批、
终端占用及压缩均会阻止重载。接收端要求明确的 `live.busy: false`；旧网关未提供
该字段时，须等已有查询自然关闭再首次升级，不强制结束。服务启动时间使用 UTC
微秒精度，与文件纳秒时间比较，避免同一秒内复制文件后误判为需要再次重启。

依赖仅在暂存区安装；代码、已退役文件和旧依赖保留备份。新后端启动/鉴权检查
失败会恢复旧代码和依赖。开发机文件偏离自身清单时拒绝覆盖。备份/快照可能含
敏感数据，不自动删除；管理员须限制权限并自行管理磁盘保留策略。

### 部署

要求：两端 Linux + systemd 系统级开发机后端、cgroup v2、Node.js >=22.12、
SSH、tar、iproute2、flock；来源主机还需 Python >=3.11（tomllib）、npm、
两套项目的测试依赖。以专用受信任管理员身份运行；脚本能修改配置和重启明确
允许的服务，不应提供为公开 HTTP 接口。

1. 在来源主机，从任一仓库安装一份工具（仅执行一次）：

   ```sh
   install -d -m 700 /opt/native-web-sync /etc/native-web-sync /var/lib/native-web-sync
   install -m 600 deploy/native-web-sync/*.mjs /opt/native-web-sync/
   install -m 600 deploy/native-web-sync/*.example.json /opt/native-web-sync/
   install -m 600 deploy/native-web-sync/sender.example.json /etc/native-web-sync/sender.json
   ```

2. 在开发机上，从仓库安装接收端：

   ```sh
   install -d -m 700 /usr/local/libexec/native-web-sync /etc/native-web-sync /var/lib/native-web-sync
   install -m 600 deploy/native-web-sync/lib.mjs deploy/native-web-sync/config.mjs deploy/native-web-sync/receiver.mjs /usr/local/libexec/native-web-sync/
   install -m 600 deploy/native-web-sync/receiver.example.json /etc/native-web-sync/receiver.json
   ```

3. 手工调整两份私有 JSON：真实源/目标路径、Codex home、systemd 单元及 SSH
   别名。接收端目标白名单仅由开发机本地配置决定，不能由请求任意选择。
   `remoteState` 必须与接收端 `state` 一致；发送端 `target` 必须与接收端
   `root` 一致。所有目标必须是独立应用目录，不能是根目录、用户家目录或父级
   共享目录。不同目标不能重叠。开发机后端、依赖、鉴权和源清单须已安装；
   此工具不是初次部署器。
4. SSH 使用专用密钥和已核验的主机指纹，禁止关闭主机验证。需要允许接收端、
   暂存上传和依赖安装；这是管理员权限通道。来源 `sourceUnit` 必须在运行，
   从其环境解析 Claude 的 HOME、MCP helper 和远程 Web token 文件。Codex
   的 `sourceCodexHome` 与 `sourceNativeUnit` 必须指向实际账户/官方服务。
   来源用户级服务需在同步服务的私有 systemd drop-in 设置正确的
   `XDG_RUNTIME_DIR` 与 `DBUS_SESSION_BUS_ADDRESS`。
5. 来源网关需配置已有的 `CWEB_COLLECTION_REMOTE_TOKEN_FILE` /
   `CAW_COLLECTION_REMOTE_TOKEN_FILE`。令牌通过私有 SSH 输入传递，仅用于
   开发机只读活动/就绪探测；它必须能登录对应开发机 Web 后端。
6. 先检查，确认后启用计时器：

   ```sh
   node --test /opt/native-web-sync/*.test.mjs
   node /opt/native-web-sync/sync.mjs --dry-run
   node /opt/native-web-sync/sync.mjs --stage-only
   install -m 644 deploy/native-web-sync/native-web-sync.service deploy/native-web-sync/native-web-sync.timer /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now native-web-sync.timer
   ```

计时器两分钟检查一次。活动/未知任务会推迟部署；手动调用也应用相同锁：
`flock -n /run/native-web-sync.lock node /opt/native-web-sync/sync.mjs`。
不要并发运行未加锁的发送端，也不要同时手动改动开发机部署文件。

常用参数：`--app=codex` / `--app=claude`、`--mcp-only`（不激活运行时，
Codex 新配置可能尚待空闲重载）、`--dry-run`（只读探测，不写同步状态）、
`--stage-only`（同步 MCP 并验证/上传代码，不激活）、
`--now`（仅跳过稳定等待，仍需空闲检查）、
`--retry-failed`（管理员处理失败后重新验证/部署）。

状态在私有 `state/status.json`，验证详情在 `state/*-validation.log`，
备份在 `state/backups/`。暂停未来轮询用
`systemctl stop native-web-sync.timer`；若 oneshot 已在执行，先检查状态并等它
完成，不在文件替换过程中强杀。每次安装工具更新都要手工复制新版本并重跑
测试；计时器同步 Web 项目，不自行替换自身安装。

### 本机 MCP 的私有转发

来源的 localhost 在开发机不是同一台机器。所有回环地址必须显式设置
`endpointOverrides`；示例只演示 MemoryBridge，需按实际配置修改或删除。
`native-web-mcp-tunnel.service` 是独立可选模板，使用专用 `dev-mcp-tunnel`
SSH 别名与密钥，将来源 8765 反向转发到开发机 **127.0.0.1:8765**。

开发机 sshd 应仅允许该回环监听地址/端口。密钥可使用
`restrict,port-forwarding,permitlisten="127.0.0.1:8765",permitopen="127.0.0.1:1",command="/usr/bin/false"`
并结合专用监听器的转发限制，禁止 shell、PTY、agent 和其他端口。
先验证 sshd 配置，再 reload，不重启共享 SSH 会话；此包不会自动重写 sshd
配置或发布任何密钥。确认无端口冲突；MCP 服务若校验 Host，保持同端口或正确
配置服务允许的 Host，不能假设 Node fetch 的自定义 Host 会生效。

## English

This is an optional, privileged Linux deployment tool, not gateway runtime code.
Both repositories ship the same package. Install one sender per source host to
manage both applications. It synchronizes **one way**, not via Git; it never
upgrades the official CLI/SDK or copies logins, transcripts, collections, uploads,
or host environment files.

Only source-account global MCP definitions are managed. Development-only entries
survive; names previously managed and removed at source are removed at destination.
Account/plugin/project MCP inventories and OAuth sign-ins are not mirrored.
Collection MCP selections remain independent. HTTP credentials are resolved from
trusted native settings/helpers and sent on encrypted SSH stdin into private
configuration files, never Git or ordinary logs. stdio executables, dependencies,
paths and environment must already work on the development host. Codex non-MCP
settings are parser-checked for preservation; Claude updates only its MCP field.

A sealed immutable source snapshot must pass manifest verification, static checks
and unit/integration tests. Source changes debounce for two minutes. Code is staged
before activation, dependencies installed only in staging, and unknown activity
defers deployment. The sender quiesces only the application's HTTP tunnel, then
the receiver rechecks native activity and old connections before restarting an
idle backend. Failures restore old managed code/dependencies; remote source drift
fails closed. Private backups are retained without automatic pruning.

Claude foreground idle is not native idle: tools, background tasks, queued input,
approvals, terminal ownership and compaction defer activation. Explicit
`live.busy: false` is required; legacy live queries must close naturally before
their first upgrade. UTC microsecond service startup is compared with file
nanoseconds to prevent a second restart from same-second timestamp rounding.

Install using the numbered commands above. Requirements are Node >=22.12, Linux
systemd/cgroup v2, SSH, tar, iproute2/flock and, on the sender, Python >=3.11,
npm and the projects' test dependencies. Edit the two example JSON files **outside
Git** under `/etc/native-web-sync/` (0600). Source/target paths, service units,
Codex home and pinned SSH aliases must match the existing deployment.
`remoteState` must equal receiver `state`; sender `target` must equal receiver
`root`. The receiver's local allowlist controls targets. Bootstrap the actual
backends and matching Web tokens first. Configure the sender's systemd environment
when reading user-level source services. This SSH channel is administrator access,
not a Web-user API.

Run the tests, then `--dry-run` and `--stage-only` before enabling the supplied
two-minute timer. Use the same `flock` lock for manual invocations. `--mcp-only`
does not activate Codex runtime changes; `--now` bypasses debounce, never busy
checks; `--retry-failed` retries a held failed release after investigation.
Status, validation logs, snapshots and backups are under the private state directory.
Stop the timer to pause future runs; let an in-flight deployment finish.
Tool installation updates are manual: the timer deploys Web sources, not itself.

Loopback MCP URLs require an explicit `endpointOverrides` mapping. The optional
reverse-tunnel unit uses a separate constrained key and pinned SSH alias; expose
only the exact development-host loopback listener, never a public MCP port.
Provision/reload sshd deliberately after validation; no host-specific SSH rewrites
or keys are shipped. The template preserves port 8765 at both ends for services
that validate Host. Keep the tunnel alive independently of the HTTP ingress units.

Run `npm run test:sync` from either repository for the offline fixture suite.
It covers merges, concurrent edits, configuration/path guards, syntax, busy
deferral, and code/dependency rollback without contacting production services.

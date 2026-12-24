# Native remote project collections / 原生远端项目集合

> Historical reference only. The remote collection backend has been retired. Use [local project collections](PROJECT_COLLECTIONS.md) for the active architecture.

Optional administrator automation: [code and managed MCP synchronization / 代码与托管 MCP 自动同步](NATIVE_WEB_SYNC.md).

Project collections can run on a separate Linux development host. Deploy the
same Web gateway there, with its collection root on a native local filesystem.
The public Web gateway offers **Local Web server** and **Remote development
host** as collection locations. It relays only remote collections through a
private SSH tunnel. Ordinary conversations remain on their existing host.
The remote gateway uses its installed Codex CLI and its own official generated
schema; no CLI version or model catalog is embedded in the relay.

项目集合可以直接运行在另一台 Linux 开发机上。开发机部署同一套 Web 后端，
集合根目录使用开发机的原生本地文件系统。公开 Web 网关可以同时管理“本机服务器”
和“远程开发机”上的集合，仅通过私有 SSH 隧道转发远程集合请求；普通会话仍留在原来的设备上。
远端后端读取开发机当前安装的 Codex CLI 和官方导出的协议，不固定 CLI 版本或模型列表。

## Storage and lifecycle / 存储与生命周期

Projects, the collection home, SQLite, sessions, caches, memory and attachments
stay together on the development host. Existing `CollectionHost` and
`CollectionStore` implement the same isolation, request leases, guarded
archive/restore and deletion there. This avoids database and directory scans
through SSHFS. The mount may remain available for ordinary file access; it is
not the execution filesystem.

项目、集合 home、数据库、会话、缓存、记忆和附件统一保存在开发机。
隔离、请求租约、目录身份保护、归档恢复及删除复用原有集合实现，直接操作原生文件系统。
SSHFS 挂载可以继续用于查看文件，但不再承担集合运行数据库与删除遍历。

Switching the configured backend does not migrate existing collections. The
local registry and remote registry are separate; deploy and verify an empty
remote backend before switching, and explicitly export/migrate existing data
if necessary. Local data is never automatically deleted or copied.

The root dialog first selects a host, then browses that host's real directories,
supports parent navigation, direct absolute paths and creating a new folder.
Saving changes the default for **new** collections only. Existing IDs retain
their registry ownership and paths; both inventories remain visible. Local
means the Web server, not the browser's phone or computer. When remote mode is
configured, local collection metadata defaults to `STATE_DIR/local-collections`
to avoid reopening an older mount-backed registry. Set
`CWEB_COLLECTION_LOCAL_STATE_DIR` explicitly to reuse a verified native local
registry. No legacy registry is rewritten or silently migrated.

根目录弹窗先选机器，再浏览对应机器的真实目录，支持上一级、手填绝对路径和新建文件夹。
保存仅修改**新建集合**的默认位置；已有集合始终按原注册表归属路由，两边列表同时可见。
“本机”指 Web 服务器，不是手机或浏览器所在电脑。远端离线时本机集合仍可使用；
不会自动把远端请求转到本机执行。启用远端模式时，本机集合元数据默认位于
`STATE_DIR/local-collections`，避免重新加载旧的挂载式注册表；如需复用已经验证的
原生本机注册表，可明确设置 `CWEB_COLLECTION_LOCAL_STATE_DIR`。不会改写或暗中迁移旧注册表。

Directory APIs require Web authentication; folder creation also requires the
same-origin and Web-write gates. Browsing lists directories, not file contents;
symlink paths and virtual system trees are rejected, and mkdir never overwrites
an existing entry. Managed collection directories remain protected. Folders
explicitly created in the picker are user-owned and are not deleted on cancel.

目录接口需要 Web 登录，新建文件夹还需同源与 Web 写入授权。浏览只列目录，不读取文件内容；
禁止符号链接和虚拟系统目录，新建不覆盖同名项目，并保护已有集合目录。
选择器中明确新建的文件夹属于用户，取消弹窗不会删除它。

切换后端不等于迁移已有集合。两端注册表独立，切换前应先验证远端后端；
已有数据需另行明确导出或迁移，不会自动复制或删除。

## Setup / 配置

1. On the development host, install Node >=22.12 and bubblewrap supporting
   `--disable-userns` (the backend probes the actual required namespace flags), install and
   authenticate the official Codex CLI, then deploy this repository. CLI
   installation and updates are operator actions, not product behavior.
2. Run `deploy/codex-collection-web.service` after replacing its placeholders.
   Bind HTTP to loopback, choose an unused port, and set `CWEB_REQUIRE_AUTH=1`,
   a private `CWEB_TOKEN_FILE`, a native `CWEB_COLLECTION_ROOT`, and a private
   native `CWEB_STATE_DIR`. Do **not** set `CWEB_COLLECTION_REMOTE_URL` on that
   backend. Set the same `CWEB_PUBLIC_ORIGIN` and access/experimental policy as
   the public gateway. Configure development-host proxies/MCP/tools as needed;
   host-specific command paths are not automatically made portable.
3. Use `deploy/codex-collection-tunnel.service` with a verified SSH host key and
   loopback-only forwarding. A dedicated key can be restricted to the backend
   port and prohibited from running commands. Never expose the raw backend
   or official App Server publicly.
4. Set these variables on the public gateway and restart only its Web service:

   ```dotenv
   CWEB_COLLECTION_REMOTE_URL=http://127.0.0.1:4184
   CWEB_COLLECTION_REMOTE_TOKEN_FILE=/private/path/collection-remote.token
   CWEB_COLLECTION_REMOTE_MOUNT=/mnt/development
   CWEB_COLLECTION_REMOTE_ROOT=/srv/development
   ```

   The token file must be a regular private file (0600). It contains the remote
   backend's Web token, **not** the public browser token or an OpenAI key.
   Mount/root aliases are optional but must be configured together; they keep
   ordinary conversation roots from overlapping remote collection directories.

开发机先安装并登录官方 CLI，部署本仓库，将集合及状态目录放在原生磁盘上。
后端和 SSH 转发都仅监听本地地址，使用独立私有 Web token。公开网关配置上面的
远端地址、token 文件与可选的挂载路径映射，然后仅重启 Web 网关。
需要升级 CLI 时由管理员正常更新，重启对应后端以重新导出实际协议。

## Failures and guarantees / 故障边界

The relay replaces browser credentials with its private backend session,
preserves SSE/upload backpressure, mirrors Web write/autonomy controls and
does not replay uncertain mutations. Backend cookies never reach the browser.
Local ordinary startup and conversations remain available while the remote
host is offline. Restarting the public gateway or tunnel does not stop an
already accepted remote turn; clients reconnect and read authoritative state.
Restarting the remote backend itself retains files/history but may interrupt
an in-flight turn, just as in the existing locally managed collection mode.

转发保留事件流和附件背压，隔离两端凭据，同步 Web 写入及自主执行控制。
网络断开后不会盲目重发结果不确定的写操作。公开网关或隧道重启不会终止远端已经
接收的任务；页面重连后读取真实状态。开发机离线时普通会话不受影响。
开发机后端本身重启会保留文件与历史，但可能中断正在执行的回合。
这不是对永不断网、无限版本兼容或外部 MCP 副作用的承诺。

Inventory/auth/control reads use a separate fresh-socket pool, so streaming
history, uploads and SSE cannot exhaust their HTTP connection pool. A reset
permits one read-only retry within the original deadline; writes are never
replayed. Quick history requests official `summary` turns (conversation text),
with at most one recent item page for active work. Complete work records remain
available on demand rather than being downloaded whenever a conversation opens.
Running durations are calibrated to the execution host and advance with a
monotonic browser clock, independently of the device's date/time setting.

列表、认证和控制请求使用独立的不复用连接池，不与历史、上传和 SSE 争抢 HTTP 连接。
连接重置时，仅只读请求可在原超时预算内重试一次，不重发写操作。快速历史使用官方
`summary` 返回对话正文，活动任务最多补读一页最近工作记录；完整工作详情仍可按需加载，
不会每次进入会话就自动下载全部记录。运行时长按执行主机时间校准，再用浏览器单调时钟
持续计时，不依赖设备的日期和时间设置。

Explicit work-detail loading starts with eight items per page in collection scopes.
Transient page-read failures retry the **same official cursor**, using smaller pages
and bounded 12/20/30-second attempts. Successful pages stay in a bounded in-memory
checkpoint while the conversation remains open; “Retry and continue” resumes the
failed page rather than downloading everything again. Navigation/refresh clears
these temporary checkpoints. Interrupted or malformed response bodies are errors,
never successful empty history. These retries apply only to item-history reads,
not message submission or other mutations.

集合里的完整工作详情从每页 8 项开始读取。瞬时故障只重试同一个官方游标，并缩小
分页，每次尝试分别限定 12/20/30 秒；当前会话内暂存已读进度，失败后可点“重试并继续”，
不必从头下载。进度仅保存在有界内存中，离开会话或刷新后清除。正文中断、JSON 不完整
不会被当作空历史成功返回。这些重试仅用于读取工作记录，不会重发消息或其他写操作。

### Reverse SSH recovery

This optional Linux component checks the real SSH banner and loopback collection health endpoints,
not just whether an SSH process exists. Install it on the host receiving the development machine's
**dedicated reverse SSH listener**, not inside a collection or model runtime. Direct-SSH deployments
without a reverse listener do not need it.

可选的 Linux 巡检会检查真实 SSH 握手响应与集合健康接口，而不是只看进程是否存在。
它安装在接收开发机**专用反向 SSH 入口**的服务器上，不安装到集合或模型运行环境内。
没有使用反向 SSH 的直接连接部署不需要安装。

Requirements / 要求：

- Linux with procfs/pidfd support, Python 3 with `os.pidfd_open` and `signal.pidfd_send_signal`,
  systemd, and iproute2's `ss`. These are optional deployment requirements, not gateway dependencies.
- An existing dedicated relay sshd **system** service and a dedicated non-root tunnel account.
  Never configure the ordinary `ssh.service` or `sshd.service`, or root, as the recovery target.
- The existing reverse SSH client must reconnect on failure, for example with `Restart=always`
  and `ExitOnForwardFailure=yes`. The watcher does not create a VPN, proxy, tunnel or credentials.

依赖 Linux procfs/pidfd、支持上述接口的 Python 3、systemd 和 iproute2 的 `ss`；
这些仅用于可选巡检，不改变网关依赖。必须已有专用反向 SSH 系统服务和非 root 隧道账号，
不能把系统普通 SSH 服务或 root 配置成清理目标。开发机端原有反向连接必须能自行重连；
巡检不会创建 VPN、代理、隧道或密钥。

#### Install and verify / 安装与验收

From the repository root, as an administrator. The example contains only non-secret ports,
service and account names. Edit it for your topology; the commands preserve any existing config.

在仓库根目录执行。示例仅含非敏感的端口、服务和账号名，首次安装后必须按实际环境编辑；
下面的命令不会覆盖已有配置。

```bash
sudo install -d -m 0755 /usr/local/libexec
sudo install -m 0755 deploy/development-tunnel-watchdog.py /usr/local/libexec/development-tunnel-watchdog.py
sudo install -m 0644 deploy/development-tunnel-watchdog.service /etc/systemd/system/development-tunnel-watchdog.service
sudo install -m 0644 deploy/development-tunnel-watchdog.timer /etc/systemd/system/development-tunnel-watchdog.timer
if ! sudo test -e /etc/development-tunnel-watchdog.json; then
  sudo install -m 0600 deploy/development-tunnel-watchdog.json.example /etc/development-tunnel-watchdog.json
fi
sudoedit /etc/development-tunnel-watchdog.json
sudo python3 -B /usr/local/libexec/development-tunnel-watchdog.py --config /etc/development-tunnel-watchdog.json --check
```

Set all four fields: `ssh_port` is the loopback reverse-SSH port; `relay_unit` is its dedicated
sshd system service; `relay_user` is its dedicated tunnel account; `backend_ports` lists only
the loopback HTTP forwards carried by that **same** reverse link. Keep only deployed services;
list both for a shared Codex/Claude link. The config must be a root-owned regular file,
not a symlink or writable by group/others.

四项配置分别为本机反向 SSH 入口端口、专用 sshd 系统服务、专用隧道账号，以及通过
**同一条反向链路**转发的本机 HTTP 端口。只保留实际部署的后端；Codex 与 Claude
共用链路时列入两者，不要混入其他独立链路。配置必须是 root 所有的普通文件，
不能是符号链接，也不能让组或其他用户写入。

`--check` observes only: it never writes recovery state or sends signals. Verify `ssh` and the
intended backends are true and `listener` identifies the expected dedicated session before enabling
recovery. A null/untrusted listener is a configuration/topology mismatch; do not bypass protection.

只读检查不写恢复状态或发送信号。确认 SSH、实际后端可用，且 `listener` 能识别预期
专用会话后再启用。无法识别会话时应修正配置或拓扑，不能跳过身份保护。

```bash
sudo systemd-analyze verify deploy/development-tunnel-watchdog.service deploy/development-tunnel-watchdog.timer
sudo systemctl daemon-reload
sudo systemctl enable --now development-tunnel-watchdog.timer
sudo systemctl start development-tunnel-watchdog.service
systemctl is-active development-tunnel-watchdog.timer
sudo journalctl -u development-tunnel-watchdog.service -n 20 --no-pager
```

The service is oneshot: inactive between checks is normal; the **timer** must remain active.
It checks every 20 seconds and starts after boot. Installation does not restart Web, model,
collection-backend or shared-filesystem services. Nothing is installed automatically by npm.

服务每次执行完即退出，两次检查之间 inactive 属于正常情况，**timer** 应保持 active。
巡检每 20 秒执行并开机自动启动；安装不会重启 Web、模型、集合后端或共享挂载。
npm 安装、启动网关时也不会自动安装这套系统服务。

#### Safety and shared installations / 安全边界与共用安装

Recovery requires at least three consecutive failures spanning 60 seconds, failed SSH and
**all configured backend health endpoints**, the same verified listener at least 90 seconds old,
and a 120-second repair cooldown. Any healthy backend vetoes a reset. Parent/master ancestry is
checked against the dedicated sshd service, identity is checked again immediately before acting,
and a pidfd sends only SIGTERM to that stale session. The sshd master, model processes, collection
backends and mount service are never signalled.

仅在连续至少三次失败、故障满 60 秒、SSH 与全部配置后端均不可用、同一已验证会话存活
至少 90 秒、且距上次修复至少 120 秒时尝试清理。任一后端健康接口正常就不会重置。
清理前再次核对监听端口、启动标识及专用 sshd 父进程链，使用 pidfd 避免误操作复用 PID；
只对确认失效的会话发送 SIGTERM，不操作 sshd 主进程、模型、集合后端或挂载服务。

Codex Web and Claude Web ship identical scripts, config schema, unit names and state path.
For a shared link, **install one watcher from either repository**, not a second copy for the other
app. If an older device-specific watcher already exists under another name, preserve its config
for rollback and disable its timer before enabling this template. The single-run lock and state
live under root-private `/var/lib/development-tunnel-watchdog`.

两个仓库收录相同脚本、配置格式、服务名及状态路径。共用链路时从任一仓库**只安装一套**，
不要为另一套 Web 再启动一份。已有其他名称的旧巡检时，保留旧配置便于回滚，
先停旧 timer 再启用通用模板。状态与单实例锁位于 root 私有的
`/var/lib/development-tunnel-watchdog`。

This releases a stale port so the existing client can reconnect. It cannot make an offline machine
or failed carrier route available, or recreate a killed model turn. Connections may reconnect
during recovery; no model/backend restart is used.

自愈解决旧入口卡死、阻塞新连接的问题，不保证网络永不中断，也不能复活已被操作系统
终止的模型回合。恢复时网络连接可能重连，但不借机重启模型或后端。

#### Tests and rollback / 测试与回滚

```bash
python3 -B test/deploy/test_development_tunnel_watchdog.py
sudo systemctl disable --now development-tunnel-watchdog.timer
sudo systemctl stop development-tunnel-watchdog.service
```

The first command tests temporary local sockets and a disposable test process, never production
listeners or model turns. `npm test` also runs this suite when Linux/Python pidfd support is
available, otherwise it explicitly skips this optional deployment suite. Run it before installing.
The last two commands stop recovery only, retaining SSH, model services, files and saved state.
No private keys, login tokens, real host addresses or device-specific config are shipped.

第一条命令仅测试临时本机套接字和专门创建的测试进程，不操作生产隧道或触发模型请求。
Linux/Python 支持 pidfd 时 `npm test` 也会执行，否则明确跳过这个可选部署测试；安装前
请手动运行。后两条命令只停自愈，保留 SSH、模型服务、文件及状态，便于回滚。
模板不包含私钥、登录 token、真实主机地址或设备专用配置。

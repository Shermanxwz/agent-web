# Native remote project collections / 原生远端项目集合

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

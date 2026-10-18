# Official Codex App Server Web

[Background request audit and account-connector migration](docs/BACKGROUND_REQUESTS.md).

[Reasoning visibility and optional token-threshold early compaction](docs/CONTEXT_PREFERENCES.md).

[Optional development-host code and managed MCP synchronization](docs/NATIVE_WEB_SYNC.md) (deployment tool, with idle checks and rollback).

Project collections provide a cleanup-scoped development workspace with configurable storage roots, shared base tools, scoped official state, usage, archive/restore and confirmed deletion. Creating a collection atomically creates its ordinary default working directory and opens the two-level collection → conversations surface; backend project records remain implementation details for working-directory and official-project mapping. Ordinary new conversations can use a separate configurable root (default `~/CodexConversations`) and receive a generated folder through one official `thread/start`; deleting an ordinary conversation leaves that folder in place. Collection settings provide one manually maintained memory shared by the collection's conversations. Linux `bubblewrap` is required for the managed runtime; no VM or runtime npm dependency is added. See [Project collections](docs/PROJECT_COLLECTIONS.md) for lifecycle boundaries and real-runtime acceptance checks. An optional [native remote backend](docs/REMOTE_COLLECTIONS.md) runs complete collections on a development host through private SSH forwarding, keeping SQLite off network mounts and ordinary conversations on their existing host.

[简体中文](README.zh-CN.md)

A self-hosted Web host for the **official OpenAI Codex App Server protocol**. The browser never replaces the Codex runtime: the gateway launches the official `codex app-server`, derives the wire contract from that binary, and presents native Thread/Turn/Item UX plus a schema-driven surface for the remaining official methods.

[Native fork, conversation revert, code review, model-free renewal and permanent browser regressions](docs/NATIVE_WORKFLOWS.md).

## v0.4.0 compatibility contract

- **Official App Server only:** the Linux installer runs the official `codex app-server --listen ws://127.0.0.1:43999` under a separate user service and connects the Web gateway through the official WebSocket transport; portable manual startup keeps stdio compatibility.
- **No hand-written ClientRequest allow-list:** the installed Codex exports JSON Schema and TypeScript; every JSON wire method must be present in the TypeScript export or startup fails closed.
- **Stable client method coverage:** `initialize`/`initialized` are gateway-managed; every other exported ClientRequest/ClientNotification is schema-gated and invocable from the Tools & extensions → Developer console surface.
- **Native server-request handling:** approvals, user input, MCP elicitation, permissions, Dynamic Tools and the experimental external clock request have explicit host dispositions. Platform-only auth-token refresh and attestation remain outside the browser trust boundary.
- **MCP Apps Host:** advertises `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app` and implements the stable `2026-01-26` host protocol using the mandatory double-iframe Web sandbox pattern.
- **Dynamic Tool Host:** optional configured local process handlers are injected through official experimental `thread/start.dynamicTools` and are executed without a shell, with strict environment, time, request and output bounds. Unconfigured or unmatched dynamic calls receive the official `-32601` response and never become fake approval UI.
- **Stable + experimental compatibility checks:** CI regenerates both protocol modes for the latest official CLI and a historical regression version. Both checks must pass; a ThreadItem or ServerRequest without a declared disposition fails validation. Every schema-admitted ServerNotification is retained first in a bounded Official Events log, including notifications that do not belong in the conversation timeline.
- **Zero runtime npm dependencies.** Node.js 22.12+ is required.
- **No private ChatGPT backend, no Codex credential scraping, no direct `auth.json`/`config.toml` mutation, no Codex installer/upgrader, no process-wide kill.**

Production follows the currently installed official Codex CLI. The gateway generates its protocol from that executable and enables features according to the exported capabilities; it has no fixed-version allow-list. CI tests `@openai/codex@latest` on pushes, pull requests, and daily schedules, with failures treated as compatibility failures. `0.150.1` remains a historical regression test and authenticated validation record, not a production version requirement. Optional history methods have a stable-read fallback; incompatible upstream changes still require adaptation and a passing check rather than a promise that every future version will work unchanged.

See [Compatibility Contract](docs/ARCHIVE_CONTRACT.md), [Protocol Parity](docs/PROTOCOL_PARITY.md), and [Product Hosts](docs/HOSTS.md).

## Feature map

| Area | Implemented behavior |
| --- | --- |
| Official protocol | Runtime-generated JSON Schema + TypeScript contract, Stable/Experimental negotiation, fail-closed method gate, all current official ThreadItem renderers, a bounded observer for every official ServerNotification, and a Tools & extensions → Developer console drawer for less-common exported methods. |
| Conversation UX | Thread list, new/read/list/resume flows, official rename/archive/unarchive/delete actions, model and reasoning controls, official image input, workspace file attachments, interrupt, live steer, context compaction, and official turn duration. |
| Everyday interaction | Browser-local drafts scoped to host/collection/thread, per-file upload progress/cancel/retry, saved uploaded-file references, 44px touch targets, live sidebar states, app-native rename/delete dialogs and an archive Undo action. |
| Clipboard | Copy a message's original text/Markdown, one code block, or the currently loaded conversation/turn from Conversation actions. Copying works in read-only/running views, with a legacy clipboard fallback and explicit failure feedback; hidden work and unloaded history are excluded. |
| Reliable submission | One synchronous gate covers keyboard, touch and uploads. Fixed per-message IDs, per-thread recovery, authoritative reconciliation and a bounded ten-minute result cache protect against duplicate sends. Gateway-envelope IDs also support CLIs without the native client ID field; ambiguous upstream failures remain reserved rather than being blindly replayed. |
| Remote recovery | Collection inventories share an in-flight read and recover from expired private authentication automatically. Temporary list failures retry without declaring active conversations offline; the public gateway also reserves remote message IDs without requiring an isolated backend restart. SSE and file transfers remain streamed. |
| Unattended execution | An explicit switch in Settings wires the official `approvalPolicy:'never'` and `danger-full-access` combination into new, resumed, configured, Turn, and command-execution paths; turning it off restores the official default approval behavior. |
| Fast history | Quick view shows the 10 newest Turns. It reads official `itemsView: summary` when available, so conversation messages arrive without downloading all work records. Missing content is filled through bounded official `thread/items/list` reads; full work details remain on demand. If an advertised optional history method is rejected at runtime, the client trips a one-way compatibility fallback to stable `thread/read` and hides the unavailable paging controls. |
| Complete history | Full-history mode follows official cursors page by page. Older Turns and their work process are hydrated per Turn only when visible or explicitly requested; the quick view never exposes an older-page control. |
| Search | Full-history keyword search uses official `thread/searchOccurrences` pages and official snippets, then supplements results with already-rendered work-process text. |
| Live runtime | Per-client SSE queues, data heartbeats, reconnect/resync, official active-state tracking, real-time item/delta updates, live duration, persistent official plan card, terminal reconciliation, and retention of live work process when a Turn becomes final. |
| Reliable delivery | Official `clientUserMessageId`, optimistic rendering, immediate composer clearing, persisted “confirming” state, bounded reconciliation, and a ten-minute deduplication result cache prevent lost-response retries from creating duplicate Turns. |
| Shared history | One persisted **Web writes** switch. Other official clients remain readable; only the official App Server decides whether a concurrent write is accepted. There is no extra desktop-ownership guard. |
| MCP Apps | Stable MCP Apps `2026-01-26` host, official resource/tool proxying, visibility checks, opaque-origin double-iframe sandbox, CSP/permission enforcement, and bounded JSON-RPC bridge. |
| Dynamic Tools | Optional experimental, operator-configured process handlers using official `thread/start.dynamicTools`, `shell:false`, stdin JSON, strict bounds, and official `-32601` for unmatched tools. |
| Project collections | Atomic collection + default-working-directory creation, strict collection → conversations entry, shared collection memory, legacy-memory visibility, shared base tools, archive/restore, usage and confirmed cleanup. |
| Ordinary conversation workspaces | Configurable ordinary-conversation root, generated folder for new conversations, one gateway `POST /api/conversations` wrapper around official `thread/start`, preserved existing `cwd`, and conversation deletion that leaves ordinary files in place. |
| Security and operations | Authentication by default, exact-origin protection for writes, access profiles, bounded resource queues, secret/environment isolation, separate supervised official App Server on Linux, and portable stdio startup. |
| Browser login | Seven days after login or the latest valid visit. Visible pages renew on return/focus and every 15 minutes; hidden tabs do not send renewal heartbeats. Private session digests preserve leases and logout across gateway restarts without storing bearer cookies. |

The product deliberately does not emulate private ChatGPT endpoints, copy conversation history files, install/upgrade Codex, or kill unrelated Codex processes. Managed collections receive private login copies with the owner's refresh token removed; only the owner-side official App Server refreshes that login. The official App Server remains the authority for protocol behavior, account state, conversation persistence, concurrent writers, and upstream limits.

## Architecture

```text
Browser
  | same-origin HTTP + SSE
  | MCP App Host bridge
  v
Official Codex App Server Web
  | official JSON/TS schema + access-profile gate
  | bounded Dynamic Tool process host
  | official WebSocket (Linux service) / stdio JSONL (portable)
  v
codex app-server
  | Thread / Turn / Item / MCP / approvals / models / account
  v
Official Codex runtime

MCP App rendering:
Host page
  -> outer Sandbox Proxy (opaque data: origin; allow-scripts + allow-same-origin)
     -> inner untrusted App iframe (allow-scripts + allow-same-origin + allow-forms; still isolated from Host by the outer cross-origin proxy)
```

## Normal Web UX

Inside a collection, the collection entry owns the conversation section and **New conversation** opens directly in a generated collection workspace. The backend may retain ordinary project records for working-directory and official mapping purposes, but the product surface remains collection → conversations. Existing multi-workspace records can retain their advanced compatibility selector; this does not create another user-facing memory scope.

In the regular workspace, **New conversation** allocates a generated folder below the ordinary-conversation root and calls the gateway's conversation wrapper once; the wrapper performs the official `thread/start`. Settings and the conversation-list shortcut edit that root. The default root is `~/CodexConversations`, and the root setting applies only to conversations created afterward. Existing conversation paths are preserved, and deleting an ordinary conversation does not remove its files. The folders organize ordinary work and give each new conversation a stable `cwd`; they are not collection-level isolation.

Conversation messages stay on the primary timeline; every other turn-scoped protocol event is placed in the default-collapsed work process, with high-frequency events coalesced and raw parameters available on demand. New event names fall through to the generic work-item renderer, while official plans retain their structured plan card. The composer supports `/` for official capabilities and thread actions, and `@` for official fuzzy file search plus discovered capability, plugin, and App mentions.

New Web-created threads request the official `historyMode:'paginated'` contract whenever the installed runtime advertises the paging methods. Existing `legacy` threads remain official threads and are read through stable `thread/read(includeTurns:true)`; experimental paging controls are hidden for them.

Explicit quick-view thread selection bypasses stale browser cache and rereads the official recent ten-turn summary page, with a visible quick-view boundary. A fresh SSE connection receives the gateway's bounded active official-plan snapshot; terminal or empty-plan signals clear it.

The first-class UI includes thread history/read/resume, official paginated history (`thread/turns/list`) with a bounded recent page, per-Turn item hydration through `thread/items/list`, an explicit full-history mode in the conversation header, full-history keyword filtering over the official occurrence index (with official snippets), live turns and items, streaming deltas, model/reasoning controls, official image attachments (`turn/start` `image` inputs), interrupt, live direction changes through official `turn/steer`, command/file/permission approvals, user-input and MCP elicitation forms, reconnect/resync, context-compaction animation, official turn duration, and MCP App rendering. Execution items are grouped into a compact, collapsed work-process track so the assistant answer stays primary. An official non-empty plan is pinned above the composer as a compact progress card: desktop hover/focus previews steps and touch devices open it by tap. The running header and work indicator follow official Turn/thread activity events, including the official thread-level active status (which has no `turnId`); stop, steer, context usage, and Web write ownership remain limited to the Web tab that owns the local turn marker. A bounded official read-only reconciliation clears a local Web turn if its terminal notification was missed, and idle pages do not fabricate a running state. The **Capabilities** summary reads official MCP, Skills, and installed App inventories; the under-development official Plugin inventory and lifecycle methods (`plugin/list`, `plugin/read`, `plugin/install`, and `plugin/uninstall`) are queried only when experimental mode is enabled. Less common official methods remain callable through the generated **Tools & extensions → Developer console** drawer with human labels and collapsed technical payloads. Message submission carries an official `clientUserMessageId`; if the response is lost after acceptance, the composer clears immediately, enters a persisted “confirming” state, and reconciles against the official paged turn list instead of allowing an accidental duplicate. The gateway also keeps a bounded ten-minute result cache for repeated `turn/start`/`turn/steer` requests with the same thread and official client message id, so a deliberate retry can safely recover a lost response without sending a second upstream request. Browser RPCs have a bounded timeout; disconnected history/config reads release their gateway-side pending slot, while uncertain Turn writes remain deduplicated and reconcilable. History uses official `itemsView: summary` when supported, keeping conversation messages without pulling the entire execution trace. Missing conversation content and one recent work page are hydrated with bounded concurrency; full work records remain on demand. Item reads retry transient failures at the same official cursor with smaller pages and retain bounded in-memory progress for an explicit retry. Search results keep lightweight official excerpts. Repeated sidebar/config reads are coalesced before they reach the official transport. Active duration ticks from the official start timestamp with host/browser clock-skew correction, and live work-process items are retained when a terminal Turn replaces its summary representation.

The composer also accepts browser files and clipboard file items, up to 50 MiB per file by default. Before a Turn starts, the gateway writes each attachment through the official App Server v2 `fs/createDirectory` and `fs/writeFile` methods into the current workspace under `.cweb-uploads/<batch>/`, then gives Codex the absolute path in the official text input. Images keep their native `image` input as well. The default 96 MiB transport budget covers base64 expansion, and the separate 16 MiB JSON limit covers multiple compressed previews. Configure both upload and JSON endpoints in the reverse proxy; see [upload budgets](docs/UPLOADS.md) and [the Nginx example](deploy/nginx-site.conf.example). Gateway-owned attachment files are cleaned individually after seven days, and unrelated workspace files are never selected by the cleanup.

The sidebar **Write controls** panel contains independent **Web writes** and **Unattended** switches. Unattended mode is effective only when Web writes are enabled and the current official schema exposes the required fields; the gateway does not modify `auth.json` or `config.toml`, but adds the official execution policy at the App Server boundary. User-input forms, MCP elicitation, and side-effecting third-party tool confirmations are not ordinary command approvals, so they remain interactive according to the official protocol. Clicking the Codex mark in the upper-left or the home icon in the top-right returns to the home view without deleting official threads.

Shared history follows a single-writer boundary: selecting a thread and reconnect recovery use only official `thread/read` and paginated reads, never an implicit `thread/resume`; an explicit Web write is the only path that attempts to resume ownership. The Web UI does not add a second desktop-ownership guard: official activity is displayed as running, and only an actual active-writer response makes a thread temporarily read-only. The sidebar provides one persisted **Web writes** switch, while the official App Server remains the authority for concurrent writes. Thread actions use official `thread/name/set`, `thread/archive`, `thread/unarchive`, and `thread/delete`; the gateway never edits history files directly.

When the installed Codex runtime exposes official pagination, `thread/items/list`, and `thread/searchOccurrences`, the Web enables those features. Quick view is capped at the 10 most recent turns and requests official `itemsView: summary` when supported. Conversation text appears immediately; missing content is hydrated newest first with a concurrency cap of two and at most one recent work page per Turn. Complete work details are an explicit, usable action even while the Turn is running. Full-history mode alone exposes older-page controls; older content loads when visible or requested. Live SSE items and optimistic messages are reconciled in place, preserving message order and avoiding duplicate attachment bubbles. Search uses the official occurrence index and excerpts plus already-rendered work text. Each item page has bounded timeout/retries, smaller-page fallback and in-memory cursor checkpoints; a failed detail read is not reported as a message-send failure. Pagination bounds aggregate-session reads; a single unusually large official item can still exceed the upstream transport guard.

Each gateway boot has a runtime generation identity exposed by `/api/meta` and the SSE `connected` frame. After an SSE reconnect, window focus, or detected generation change, the browser reloads authoritative official history without attempting to resume ownership; `thread/resume` is called only by an explicit Web write. An active-writer response becomes an explicit read-only state rather than a misleading 502. The Linux installer puts the official App Server in a separate `codex-official-app-server.service`, so restarting the Web gateway does not terminate the official Turn; reconnect recovery never invents replay for deltas missed while disconnected. If the official App Server itself is stopped, crashes, or the machine shuts down, the operating system terminates any Turn being generated; the official protocol cannot resurrect a model generation that has been killed.

The standalone App Server does not automatically inherit the desktop Codex browser session. This project does not bundle, emulate, or register a browser MCP server. External MCP servers must come from the official Codex Runtime configuration; the Web host only forwards the official `mcpServerStatus/list`, `mcpServer/resource/read`, and `mcpServer/tool/call` methods. If no browser-capable server is configured, the capability is absent rather than simulated. Desktop Browser/Computer Use remains a host-provided capability.

Configure an external MCP server with the official Codex CLI (`codex mcp list` / `codex mcp add`); this project never writes the Codex configuration. Restart the official App Server after changing its MCP configuration.

`CWEB_CODEX_TRANSPORT=websocket` and `CWEB_CODEX_SERVER_URL` select the persistent official transport. The endpoint is restricted to loopback `ws(s)` URLs, and the official service receives neither the Web session token nor other `CWEB_*` settings. The current upstream App Server documentation labels WebSocket transport experimental and unsupported for production; use the portable stdio path where that support boundary matters. `npm start` defaults to stdio when no separate service is installed; use `scripts/install-linux.sh` for the restart-safe two-service deployment.

The gateway does not copy conversation history, model output, or runtime logs into the project directory. Official Codex Runtime owns persistent conversation data. The gateway owns its official schema cache and the explicit `.cweb-uploads` attachment area; startup and an hourly maintenance pass remove only gateway-created attachment files older than seven days plus stale `.tmp`/`.bak` schema-swap artifacts. `scripts/prune-state.mjs` runs the same cleanup manually. It never deletes the official `~/.codex` conversation history automatically.

## Requirements

- OS supported by the official Codex CLI
- Node.js 22.12+
- official `codex` installed and usable
- normal official Codex sign-in for account-backed use

## Run

```bash
export CWEB_TOKEN="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')"
export CWEB_WORKSPACE="$HOME"
npm start
```

Open `http://127.0.0.1:4173`.

For remote use, keep the service behind Tailscale, SSH tunneling, or an authenticated HTTPS reverse proxy. Do not expose the raw unauthenticated HTTP port.

## Product-host configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CWEB_HOST` | `127.0.0.1` | HTTP bind host |
| `CWEB_PORT` | `4173` | HTTP port |
| `CWEB_CODEX_BIN` | `codex` | official Codex executable |
| `CWEB_CODEX_TRANSPORT` | `stdio` | `stdio` or `websocket`; the Linux installer writes `websocket` |
| `CWEB_CODEX_SERVER_URL` | `ws://127.0.0.1:43999` | loopback WebSocket endpoint of the separate official App Server |
| `CWEB_WORKSPACE` | process cwd | initial workspace |
| `CWEB_REQUIRE_AUTH` | `1` | Web authentication |
| `CWEB_TOKEN` | empty | required when auth is enabled |
| `CWEB_PUBLIC_ORIGIN` | empty | exact trusted public origin |
| `CWEB_ACCESS_PROFILE` | `full` | `read`, `coding`, `admin`, or `full` |
| `CWEB_AUTONOMOUS_MODE` | `0` | default for the gateway's unattended switch at startup; it can also be persisted from the Web sidebar |
| `CWEB_EXPERIMENTAL` | `1` | enable the official experimental surface used for paginated history; set `0` to force stable-only fallback. Even when enabled, a runtime rejection of an advertised optional history method automatically switches the current Web process to stable `thread/read` without a retry loop |
| `CWEB_MCP_APPS` | `1` | advertise/render the stable MCP Apps extension |
| `CWEB_MCP_APP_PERMISSIONS` | empty | optional requested-permission allow-list; browser secure-context/Permissions Policy rules still apply |
| `CWEB_DYNAMIC_TOOLS_FILE` | empty | v1 Dynamic Tool Host JSON configuration; requires `CWEB_EXPERIMENTAL=1` |
| `CWEB_NOTIFICATION_OPT_OUT` | empty | explicit App Server notification methods to suppress; by default all official notifications enter the bounded event observer, while transport diffs and moderation bookkeeping stay out of the conversation timeline |
| `CWEB_STATE_DIR` | XDG state path | project schema/cache and Web write-control state; official threads remain owned by Codex Runtime |
| `CWEB_SCHEMA_REFRESH` | `1` | regenerate official protocol exports at startup |

Detailed MCP App and Dynamic Tool contracts are in [docs/HOSTS.md](docs/HOSTS.md).

## Linux user service

Remote collections using a dedicated reverse SSH link can optionally install the shared
[SSH recovery watchdog](docs/REMOTE_COLLECTIONS.md#reverse-ssh-recovery). Portable scripts,
systemd templates, a non-secret configuration example and isolated tests are included.
Codex and Claude sharing one reverse link install only one watcher; no model runtime is restarted.

```bash
./scripts/install-linux.sh
```

The installer writes only project-owned XDG config/state plus two systemd user services. It reuses the existing official Codex executable for the separate App Server but does not install, upgrade, authenticate, or mutate Codex itself. Explicit proxy values update the mode-`600` service environments, explicitly empty values clear stale settings, and omitted values preserve the last working proxy configuration. The official App Server environment is rebuilt from a proxy-only allow-list and never receives the Web token or another `CWEB_*` setting.

When more than one official Codex executable is installed, use the package manager's current executable path for both services. This updates the existing Web runtime setting while preserving the access token and other operator settings:

```bash
CWEB_PUBLIC_ORIGIN=https://codex.example.com \
CODEX_BIN_OVERRIDE="$(command -v codex)" \
./scripts/install-linux.sh
```

`CWEB_PUBLIC_ORIGIN` is the canonical public origin with no trailing slash; providing it makes login cookies `Secure` on HTTPS and pins write-origin checks instead of relying on a forwarded Host header. Without the runtime override, the installer discovers `codex` on `PATH`; it never installs or upgrades Codex.

## Updating Codex CLI

Upgrade Codex using the same installation method that manages your CLI. For an npm-managed installation:

```bash
npm install -g @openai/codex@latest
CWEB_CODEX_BIN="$(command -v codex)" npm run seal:core
```

After validation, wait until all active Turns have finished, then restart the official App Server and Web gateway so both use the updated runtime and regenerated schemas:

```bash
systemctl --user restart codex-official-app-server.service
systemctl --user restart codex-app-server-web.service
```

Both services must use the same Codex installation. If its executable path changes, rerun the installer with `CODEX_BIN_OVERRIDE` once idle. The Web host does not install updates or restart an active model Turn automatically. Portable stdio deployments only need the gateway restarted. Keep `CWEB_SCHEMA_REFRESH=1` (the default); with refresh disabled, a schema cache from another version is rejected and must be regenerated.

## Compatibility and deployment checks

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

CI includes:

- unit/integration/static checks;
- stable/experimental official interface audit of every browser call site, timeline notification and host disposition;
- blocking Stable and Experimental checks against the latest official CLI;
- the same checks against the historical regression version, independently of the production runtime.

`npm run smoke:runtime` launches the selected official App Server binary and verifies account/model RPCs plus the paginated-thread lifecycle. Set `CWEB_RUNTIME_SMOKE_MODEL_TURN=1` for the deployment-host proof that also runs a real model Turn, reads its persisted Turn/items, verifies a unique assistant sentinel, and deletes the test thread. `npm run seal` checks core compatibility and authenticated account/model/thread read RPCs, then emits `RUNTIME_VALIDATED` and a version-stamped receipt; this does not pin production or prove a model Turn. The `seal:*` names are retained for command compatibility. Tests never fake an authenticated model-Turn claim.

`npm run smoke:gateway` repeats that proof through the deployed HTTP/SSE gateway. With `CWEB_GATEWAY_URL`, `CWEB_GATEWAY_ORIGIN`, `CWEB_GATEWAY_TOKEN`, and `CWEB_GATEWAY_MODEL_TURN=1`, it additionally validates login-cookie attributes, wrong-origin rejection, SSE connected/heartbeat delivery, Cloudflare presence when remote, persisted history, test-thread cleanup, and logout without printing the token or session cookie.

## Relationship to OpenAI

This is an independent client for an official OpenAI Codex interface; it is not affiliated with or endorsed by OpenAI. It intentionally does not call private ChatGPT backend endpoints.

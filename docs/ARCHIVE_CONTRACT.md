# Compatibility Contract — v0.4.0

This document defines the rolling Codex compatibility policy. Its historical filename is retained so existing links keep working.

## Runtime contract

- application version: `0.4.0`
- Node.js: `>=22.12.0`
- official Codex: the currently installed CLI; `@latest` is a required CI target
- product transport: official `codex app-server --listen ws://127.0.0.1:43999` under the Linux installer’s separate systemd user service; portable stdio remains supported for manual startup
- runtime npm dependencies: zero
- MCP Apps protocol: stable `2026-01-26`

Production is not locked to a particular Codex release. The gateway generates the protocol from the installed executable and checks capabilities. CI retains `0.150.1` only as a historical regression target alongside `@latest`; neither the installer nor the gateway enforces that version. Schema counts are reported as evidence, not compared with a frozen release's counts. Breaking upstream changes require adaptation and a passing compatibility check.

The browser history path treats schema advertisement as necessary but not sufficient evidence: if the runtime rejects an optional paginated-history method, the Web client disables that experimental path for the process, performs one stable `thread/read` reload, and does not enter a retry loop.

## Required validation evidence

A release source tree must pass:

1. `npm ci --ignore-scripts`
2. `npm run manifest:verify`
3. `npm test`
4. `npm run check`
5. `npm run audit:official`
6. Stable and Experimental protocol checks against the latest official CLI
7. the same checks against the historical regression version

The deployment host must additionally pass `CWEB_RUNTIME_SMOKE_MODEL_TURN=1 npm run smoke:runtime` against the selected installed binary and `CWEB_GATEWAY_MODEL_TURN=1 npm run smoke:gateway` against the published origin before claiming real model-Turn validation. The first proves the runtime directly. The second repeats the authenticated model Turn through HTTP auth, origin enforcement, SSE/heartbeat and any reverse tunnel; both validate the persisted Turn/items including a unique assistant sentinel and delete the test thread in `finally` cleanup. Results belong to the tested version; historical evidence does not prove a new runtime's model-Turn behavior.

The existing `seal:*` command names denote validation, not a production version lock. `npm run seal` emits `RUNTIME_VALIDATED` after core checks and authenticated read RPCs, and records `runtimeValidated: true`, the actual CLI version and schema digest in `.state/production-seal.json`. It does not by itself run a model Turn.

The CI-tested pull-request head tree and the squash-merged `main` tree must be byte-identical even though their commit SHAs differ.

## Official-interface rule

The gateway may invoke only methods present in the installed official App Server schema. It does not maintain a handwritten ClientRequest allow-list. Browser-originated requests pass schema, access-profile and origin/auth gates.

The human-facing Web surface includes official image input, workspace file attachments, an inventory summary for MCP servers/Skills/installed Apps, and an experimental-only view of the under-development official Plugin inventory. It also provides a collapsed technical view for method identifiers, schemas, parameters, and results. Images retain the official `UserInput` `image` variant; arbitrary files use the official App Server v2 `fs/createDirectory` and `fs/writeFile` methods, then enter the Turn as absolute workspace paths. Gateway-created attachment files are retained for seven days and cleaned only inside `.cweb-uploads`.

Server-initiated requests require an explicit disposition. Unknown official evolution is fail-closed. Platform-only token refresh and attestation are rejected instead of emulated.

Every schema-admitted server notification is observable through the bounded Official Events log before first-class timeline/state handling. This universal fallback is an observability disposition, not a claim that every transport/process event belongs in the conversation timeline.

## Host rule

MCP Apps and Dynamic Tools are client-host responsibilities delegated by official protocols, not private backend replacements. MCP Apps are stable and capability-negotiated. Dynamic Tool injection and `currentTime/read` are experimental and require experimental mode.

## Non-interference rule

The ordinary workspace does not directly own Codex credentials/config/session files. Managed project collections explicitly own their separate official state directory and remove it only after stopping the collection runtime. Shared official credentials/configuration are mounted read-only, never parsed or copied by the gateway. Neither mode installs or upgrades Codex, calls private ChatGPT backend endpoints, or kills unrelated Codex processes. See [Project collections](PROJECT_COLLECTIONS.md) for the opt-in storage and process lifecycle.

## Verification limitation

Repository CI can verify official schema generation, process protocol, sandbox/host logic and fake-App-Server end-to-end behavior without user secrets. A real authenticated model turn necessarily depends on credentials on the deployment machine and is not claimed unless actually executed there.

## Runtime recovery and single-writer boundary

New threads explicitly request the official paginated history contract when it is advertised. A thread whose official `historyMode` is `legacy` is never sent to `thread/turns/list` or `thread/items/list`; it is loaded with stable `thread/read(includeTurns:true)`, and the paging/search controls remain unavailable for that thread.

The Web gateway exposes a per-boot runtime identity in `/api/meta` and the SSE `connected` event. Selection and recovery use official `thread/read` plus official paged history; they do not implicitly call `thread/resume`. An explicit Web write may resume the selected thread, while an actual active-writer response is surfaced as a read-only state. Official runtime activity and local Web ownership are separate UI facts: all selected Web views may display the official Turn as running, but only the Web tab with the matching local turn marker may steer, stop, compact, or show local live context usage. The sidebar’s single Web-write switch is enforced again at the gateway for every non-read RPC, notification, and browser response; there is no additional desktop-ownership switch, and the official protocol remains the authority for concurrent writes.

The SSE stream includes a gateway heartbeat data frame in addition to the proxy keep-alive comment. It is consumed only by the connection watchdog, never rendered as a protocol or conversation item. A healthy stream with no conversation activity therefore remains observable, while a half-open mobile/desktop socket is replaced and followed by authoritative state reconciliation.

The Linux deployment keeps the official App Server in a separate `codex-official-app-server.service`, so stopping/restarting only the Web gateway leaves an in-flight official Turn owned by the official service. Notifications missed during a disconnected Web gateway are not invented or replayed; authoritative official thread state is re-read. Stopping the official App Server itself, or losing the machine, terminates the Turn, and no official method resurrects that dead generation. After a CLI update, wait for active Turns to finish before restarting both services against the same executable; a fixed delay alone does not establish that the runtime is idle.

History is sealed as two explicit read paths: quick view requests one official `thread/turns/list` `itemsView: notLoaded` page containing the 10 newest Turns and never renders an older-page control, then automatically hydrates all ten recent Turns through official `thread/items/list` calls with bounded concurrency; full-history view walks official cursors one page at a time using the same lightweight structure. Only older full-history Turn items are fetched lazily as a Turn approaches the viewport or the user explicitly requests them. The active quick-view Turn is included in the hydration path, while live SSE items and an optimistic user message remain visible during reconciliation. If an advertised optional history method is rejected, the client clears only its bounded history UI state, hides experimental paging/search controls, and reloads the selected thread through stable `thread/read` exactly once. Full-history search uses official `thread/searchOccurrences` pages and displays official snippets before item hydration. The official plan card is a persistent bottom affordance; live plan updates preserve a mobile user’s explicit expanded state. The Web performs bounded read-only reconciliation for both locally owned and externally active Turns, and performs two delayed authoritative reads after a terminal event, so loss of only `turn/completed` cannot leave the local running indicator or final assistant answer permanently stale.

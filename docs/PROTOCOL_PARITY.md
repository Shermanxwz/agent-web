# Protocol Parity Seal — v0.4.0

## Authority

The installed official `codex` binary is the protocol authority. The gateway generates both JSON Schema and TypeScript with `codex app-server generate-json-schema` and `generate-ts`; JSON wire methods not covered by the TypeScript export fail closed.

Production follows the installed official CLI. `0.150.1` is retained only as historical regression evidence; latest-release validation has equal blocking status in CI. Method counts and version strings describe the tested binary and do not restrict which releases production may run.

## Stable surface

All exported stable ClientRequest/ClientNotification methods are schema-gated. `initialize`/`initialized` are gateway-managed; remaining allowed methods are invocable through native UX or the Official APIs drawer.

Every exported ServerNotification has a universal `official-event-log` disposition before any specialized handler runs. The observer retains at most 200 complete entries and 1 MiB, replaces an individual payload above 128 KiB with method/size metadata, and is cleared explicitly by the operator or on page reload. Conversation rendering remains intentionally narrower so process, realtime and MCP event-stream notifications are observable without being misrepresented as chat messages.

The first-class timeline has an explicit disposition for every sealed official ThreadItem variant: `userMessage`, `hookPrompt`, `agentMessage`, `plan`, `reasoning`, `commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `collabAgentToolCall`, `subAgentActivity`, `webSearch`, `imageView`, `sleep`, `imageGeneration`, `enteredReviewMode`, `exitedReviewMode`, `contextCompaction`, `functionCallOutput`. The forward-compatible `functionCallOutput` variant uses the bounded generic work-process renderer so its official payload remains observable without assuming a version-specific shape.

## ServerRequest dispositions

| Method | Disposition |
| --- | --- |
| `item/commandExecution/requestApproval` | native Web approval |
| `item/fileChange/requestApproval` | native Web approval |
| `item/tool/requestUserInput` | native user-input UI |
| `mcpServer/elicitation/request` | native MCP elicitation UI |
| `item/permissions/requestApproval` | native permission UI |
| `item/tool/call` | configured native Dynamic Tool Host; official `-32601` error if unmatched |
| `account/chatgptAuthTokens/refresh` | platform-only; rejected |
| `attestation/generate` | platform-only; rejected and not advertised |
| `currentTime/read` | optional experimental native clock host (when exported by CLI) |
| `applyPatchApproval` | native legacy approval |
| `execCommandApproval` | native legacy approval |

## MCP Apps

Stable MCP Apps hosting is real, not a capability stub. The client declares `io.modelcontextprotocol/ui` with MIME `text/html;profile=mcp-app`, uses the stable `2026-01-26` double-iframe sandbox architecture, and proxies resource/tool inventory and calls through official App Server MCP methods. Optional MCP Apps capabilities that are not implemented are not advertised.

## Experimental surface

New Web threads select `historyMode:'paginated'` when the experimental history surface is present. If a legacy thread rejects `thread/items/list`, background reads retain the summary. For explicit details, the WebSocket gateway uses a separate connection and an official turn cursor. See [the history compatibility contract](ARCHIVE_CONTRACT.md#runtime-recovery-and-single-writer-boundary).

`CWEB_EXPERIMENTAL=1` asks Codex to export/accept experimental protocol. The experimental check separately regenerates the installed protocol and verifies `thread/start.dynamicTools` and, when exported by the installed runtime, the `currentTime/read` host capability. When the runtime exports the official `thread/turns/list`, `thread/items/list`, and `thread/searchOccurrences` history surfaces, the Web client keeps quick view bounded to the 10 most recent Turn structures with one official `itemsView: notLoaded` page and no older-page control, then automatically hydrates those ten Turns through `thread/items/list` with bounded concurrency. Full-history mode alone walks cursors page-by-page with a sticky page marker/control; only older full-history Turn items are hydrated as the Turn approaches the viewport or on explicit request. Large official pages automatically retry at a smaller page size. If the runtime rejects an advertised optional history method, the browser disables that experimental history path for the process and reloads the selected thread once through stable `thread/read`; the rejected method is never retried in a loop. Full-history keyword search uses the official occurrence index, displays official snippets, loads the pages required to reveal matching Turns, and supplements them with a local pass over already-rendered work-process text. Human-facing running state follows the selected thread's official `turn/started`, `turn/*` terminal, and `thread/status/changed` events; the latter is handled at thread level because the official active-status payload does not carry a `turnId`. Local Web ownership is promoted only after a Web-issued `turn/start` is matched by the official `turn/started` event. Bounded periodic official read-only reconciliation covers both local and foreign active turns, and a terminal event schedules delayed authoritative reads so a missed `turn/completed` cannot leave the final answer or running state stale. External official activity cannot fabricate Web stop/context/plan UI; only the local Web turn marker enables those controls. Dynamic Tool auto-host configuration is refused in stable mode.

Less-common methods such as `thread/timeline/list` and `mcpServer/event/stream/start` / `stop` are callable through the schema-driven Official APIs drawer when the installed runtime exports them. Their availability is not inferred from a fixed Codex version or count. Exported MCP event-stream and realtime notifications enter the universal bounded observer without being misrepresented as ordinary chat content.

## Drift behavior

The CI compatibility matrix runs both protocol modes against the historical regression version and `@latest`. Both targets are blocking on pushes, pull requests and daily schedules. New official ThreadItem or ServerRequest surface without a declared disposition makes the corresponding protocol check fail; all schema-admitted new ServerNotifications remain observable through the bounded universal fallback. Optional history features use schema detection and stable-read fallback. A passing check establishes compatibility with that tested runtime, not every unknown future release.

## Outside the parity boundary

Private ChatGPT backend endpoints, external-host ChatGPT auth-token refresh and attestation are not emulated. The project is parity with the public official Codex App Server contract and its host responsibilities, not a bit-for-bit clone of private ChatGPT product internals.

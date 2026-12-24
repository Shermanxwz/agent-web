# Multi-engine regression audit — 2026-11-11

This report covers the versions and local tests described below.

## Changes and regressions reproduced

- **Stop after re-entry:** native Codex activity used to display while Stop depended on the originating browser's local ownership marker. The explicit stop target now uses the selected writable active turn. It never grants steering ownership, targets a completed turn, or acts during navigation. The server still dispatches Codex to `turn/interrupt` and external engines to their owned process termination path.
- **Navigation race:** a slow A → B → A selection left B's composer-pending marker behind; late selection wrappers also restored the wrong pager/delivery state. Completion checks use both selection serial and thread identity. Background refresh cannot cancel a selection or reopen Home. A cached preview renders immediately, while sending remains gated until the authoritative read completes. Read-only probes preserve loaded turns and discard stale navigation results.
- **Cloud latency in history:** AGY metadata reads waited up to five seconds for model discovery, even when the conversation already carried an official measured window. Discovery now runs in the background; the same model's recorded official capacity is the fallback. Unavailable capacity is not fabricated.
- **Long history:** external page merging previously normalized all work items before slicing one page. Only selected external turns now undergo item normalization. Metadata reads no longer deduplicate every old tool result. Native legacy histories expose a gateway paging capability instead of forcing the browser to download/render all turns.
- **Cache budgets:** external ledger cache retains at most 32 files / 32 MiB of source payload. Browser thread previews retain 2 entries / 8 MiB of estimated serialized payload; item caches retain 20 entries / 8 MiB; pager records retain 64 entries. Oversized records remain on disk and are read on demand. These are payload limits, not strict JavaScript heap limits.
- **Harness compaction:** the gateway no longer resets DSH/custom sessions at a second pre-turn threshold while native `compaction-basic` is active. Manual compaction of an existing DSH session goes through SDK `session/query` with exact `/compact`; it preserves the resumable session and original Web history, does not falsely advance the cross-engine handoff watermark, and does not show duplicate completion cards or success on failure.
- **Failure recovery:** a DSH resume failure no longer silently starts a fresh contextless session. An attempted AGY native compaction failure no longer silently falls back to discarding the native session and making a Web excerpt. Both retain original records and report the failure.
- **Maintenance:** stale schema artifact cleanup skips symlinks rather than following their targets.

## Interface boundaries

| Surface | Implementation / limit |
| --- | --- |
| Codex models, turns, stop, approvals, native paging/search | Installed official App Server; Stable and Experimental schema audits against `codex-cli 0.167.0`. Optional capabilities remain gated. |
| Antigravity execution / native compact | Installed `agy 1.5.5` CLI stream-json and resumable session; model/quota discovery uses its upstream service. UI translation, cross-engine history and shared MCP are Web adapters. |
| DeepSeek / custom providers | Installed Harness `0.2.2-rc.1` SDK JSON-RPC initialize/resume/query/wait/shutdown, native commands and `compaction-basic`; custom provider traffic still uses the configured gateway. |
| Shared MCP | Explicit Web relay to authorized Codex tools/connectors, with collection selection and scope isolation. It is not native cross-vendor account sharing. |
| Mixed histories and search | Web merges official Codex pages with the durable external ledger; legacy native paging falls back to official full reads on the server. Search, full item loading and page cursors remain available. |
| Compaction fallback | Mixed AGY/native histories use the Web handoff summary. They are not represented here as native summarization APIs. AGY and DSH native failures now retain their original session. |

## Long-lived storage

Model context, browser memory and durable history are separate. Native compaction limits model input; it does not delete the user's archived conversation. Existing attachment retention (seven days), transient process-file cleanup and schema-swap cleanup remain in place. Existing compatibility compaction can dehydrate old large tool/image payloads while preserving conversation prose; the new native DSH compact path does not apply that Web dehydration.

Durable external JSON/session logs still grow with retained history. The cache/page changes reduce repeated processing and browser accumulation, but do not promise constant disk usage or constant cold-read time for arbitrarily large JSON files. This audit does not add destructive history expiry, automatic deletion of saved conversations, or rewrite native vendor session files. A lossless segmented archive would be a separate storage-format migration with rollback and search/index verification.

## Verification

- Local validation passed: 566 unit/integration tests, 20 deployment-helper tests, and all 7 browser regression suites. Static checks, source manifest verification and Stable/Experimental official protocol audits also passed.
- New browser regressions exercise native Stop, ownership separation and delayed A → B → A selection on desktop and 390px mobile. Existing scenarios cover sending/steering/uncertain delivery, uploads, queues, completion/reconnect, full history/items/search, plans, MCP selection, quota refresh, archive/fork/revert/review and mobile layout.
- External-engine tests use actual subprocess JSON-RPC/stream-json fixtures, including failures, task cancellation/cleanup, queued messages, shared MCP and collection scopes. Native compaction tests include early command-completion delivery, duplicate summary events and error results.
- Direct official schema/interface checks cover the installed Codex version; real-model paid turns on all four upstream services are not part of this run. Authentication/read-only gateway health checks are separate from fixture coverage. An upstream quota error, tunnel outage or vendor API change can still interrupt work.
- Source snapshots were verified before deployment.

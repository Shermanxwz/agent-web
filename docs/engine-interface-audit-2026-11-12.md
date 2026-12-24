# Engine interface audit: steering and navigation (2026-11-12)

Scope: the installed runtimes, running User conversation, conversation navigation,
message steering, resuming and compaction. This is not a claim that every upstream
feature is implemented, or that every provider exposes the same protocol.

| Operation | Implementation and boundary |
| --- | --- |
| Codex send / steer / stop | Official App Server `turn/start`, `turn/steer`, `turn/interrupt`. Runtime schema audit passed against installed codex-cli 0.167.0. |
| Codex history / search | Official thread read, turns/items pagination and search; Web supplies presentation, cache and legacy compatibility. |
| Harness send / restore / wait | Installed SDK stdio JSON-RPC `initialize`, `session/query`, `session/resume`, `session/wait`, `shutdown`. GPT uses native Responses adapter, selected from provider endpoint metadata. |
| Harness compaction | Native `/compact` through `session/query`, plus native `compaction-basic`; Web maps progress into its timeline. |
| Harness steering | Web process pivot and native session resume. The installed SDK stdio dispatcher does not expose steering or cancellation RPCs: `session/prompt` uses `agent.followup`, and `session/query` accepts only sessionId/contentBlocks. This must not be called a native steering RPC. The deeper Session Controller / Agent API does have steering; adopting that requires a different supported transport or an explicit extension, with queue, tool cancellation and completion semantics tested. |
| Antigravity | Official CLI execution and native session restoration, with Web stream and event adapters. |
| Cross-engine history / paging / search | Web merges native Codex history with the persisted external-turn ledger. This is a Web feature, not a shared vendor history service. |

## Confirmed defects and repair

- User's second Harness steering request remained accepted in the Web turn while
  a stale first-leg termination timer suppressed termination of the next process.
  The steered flag also disabled its stall watchdog. Timers now belong to each
  child lifetime and are cleared after that owned process has been reaped.
- Interrupted tools without a completion event no longer acquire a fabricated
  success status or exit code zero.
- An uncached navigation previously changed only the title/loading surface while
  the old thread remained selected until its replacement history arrived. The
  destination now becomes selected immediately; its composer stays gated while
  loading, and old-thread live events do not reclaim it. Background history
  fallback uses quiet reconciliation, not explicit user navigation.

## Verification

A deterministic Harness process fixture reproduces the second-steer hang on the
old code and passes after the repair, including SIGKILL escalation, one delivery
per instruction, the same restored root session and honest interrupted-tool
status. Desktop/mobile browser checks cover a delayed destination history,
old-thread live events, rapid return navigation, independent drafts and pagers.
The actual User process was recovered without replaying its initial request;
its already-accepted second direction resumed in the same native session.

A future transport migration must preserve the native
session ID, bounded lifecycle deadlines, attachments, approval flow, MCP access,
steering acknowledgement and exactly-once delivery; CLI/SDK subprocess existence
alone is not evidence of a native live-steering interface.

## Local-model response-header timeout

The later User round supplied about 120,649 input tokens to Colab llama.cpp.
The GPU kept prefilling, but Node fetch aborted after 300 seconds, around 56%
of prefill. Harness's native retry reused the KV cache, continued generation,
and completed the round. Its provider SDK already had a 1,800,000 ms timeout;
Node's transport deadline had not followed it.

Local-model turn plugins now compose the installed Harness Undici dispatcher,
overriding header/body deadlines only for the selected provider URL, using its
existing SDK timeout. The existing dispatcher handles connections and proxies;
the native SDK retains abort, idle-stream deadlines and its one-retry budget.
The Web process, unrelated endpoint paths, provider request format, models and
compaction thresholds are unchanged. No installed Harness files are patched.
The transport regression uses the installed SDK and a delayed local HTTP server,
checks dispatch deadlines, explicit cancellation and the SDK's own timeout.

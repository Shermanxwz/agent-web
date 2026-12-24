# History, navigation and request metrics audit — 2026-11-12

This review covers navigation, event delivery, usage and lifecycle changes.

## Confirmed causes

- An earlier update correctly selected the destination before its history returned, but
  exposed an older renderer defect: an early live turn kept its DOM position;
  missing historical turns were appended after it. The loading placeholder and
  `cwebHistoryPending` also survived the preservation merge. A browser fixture
  reproduces `[live, old, middle]` on the previous code and verifies
  `[old, middle, live]` with the loading gate cleared after the repair.
- Startup waited for the entire sidebar and all platform model catalogs before
  requesting the remembered conversation. Warm local sidebar reads took about
  2 seconds. History now starts independently; sending remains gated until model
  configuration is ready.
- Metadata and the first history page were serialized. Native event subscription
  could hold metadata for up to its 10-second resume deadline. Metadata/page reads
  now run concurrently and subscription remains single-flight in the background.
- Explicit selection forced item-cache invalidation, and a two-entry thread cache
  evicted the first conversation when switching among three. Ordinary selection
  now revalidates without discarding hydrated tools, with 8 entries / 16 MiB and
  a 120-second TTL. LRU touch avoids serializing a cached payload again.
- Full-history entry fetched empty turn shells before separate item requests.
  Both first-page modes now use native summaries; detailed work remains lazy.
- Six inline screenshots dominated the real Agent-Web summary page. On the
  sampled native page: 1,082,233 JSON bytes before presentation, 18,989 after;
  presentation conversion took 34 ms. This measures response size and local
  transformation, not a promise of network latency on every device.

## History preservation and boundaries

Native Codex read/turns/items/search APIs remain authoritative. AGY and
Harness continue using the existing native-session adapters and merged external
ledger; no fabricated shared vendor history API was introduced. Display is
chronological while native descending cursors remain untouched. Stale older-page
responses are fenced by selection generation and pager identity. Existing live
nodes, stream buffers, optimistic input, drafts and expanded work are retained.

The browser opts into raster-image presentation using `X-Cweb-History-Assets`.
Native callers without it receive unchanged inline data. The authenticated,
scope-local asset cache uses content hashes, private browser caching, a 128 MiB
budget and seven-day expiry checked on access. It is disposable; cache failures
fall back to inline data. No rollout/ledger history is truncated or deleted.

## Request metrics and UI

Removed the four redundant top controls: refresh, conversation menu, compact and
home. Top-left home, full-history/search, Stop, tools, per-turn actions and native
`/compact` remain. Header counters use the most recently reported model request:

- Cache percentage is reported cached-input tokens / total input tokens.
  Native OpenAI/Gemini inclusive-input and Anthropic/pi-ai uncached-input shapes
  are normalized separately, including nested OpenAI cache/reasoning fields.
  Missing cache data is unknown, not a synthetic 0%.
- External snapshots now preserve cache counters. The native installed Codex
  schema provides token counts but no decoder-throughput field.
- Speed is explicitly approximate: upstream output tokens / gateway-observed
  elapsed time from first output to the usage report. It includes transport and
  waiting, is not GPU decoder speed, excludes preceding prefill/tool time, and
  is withheld for missing counters or output delivered as a single batch.
- Metrics are bounded and isolated by runtime, conversation, turn and model.
  Ledger hydration preserves the measured model separately from a newly selected
  model's context window, so old cache counters cannot be relabeled after a switch.
  Duplicate usage cannot turn tool waiting into a false slow-generation figure.
  Metadata can restore gateway-observed metrics; after a gateway restart, speed
  stays unknown until enough new output is observed.

## Verification

Regression coverage includes early live events, desktop/mobile ordering, delayed
catalog startup, concurrent native reads, three-conversation cache reuse,
full-history/search and work paging, stale navigation, native Stop, drafts,
first send, terminal reply reconciliation, external steering/queue behavior,
model changes, per-engine metrics, 320px layout, authenticated image reads,
lossless native responses, native subscription delay and source/interface checks.

Deployment must respect ongoing external-engine tasks;
file synchronization alone is not proof that the running backend has activated.

# Status and daily sandbox audit — 2026-11-16

Observed production failures: the Web process exhausted its Node heap twice;
large external histories were reparsed concurrently, and completion events could
carry the entire tool transcript. Separately, a history reconciliation could
settle the selected conversation without clearing its sidebar activity.

## Final behavior

- Official native turn metadata settles missing completion notifications for
  selected and background conversations. No prompt replay or forced resume.
- Concurrent ledger readers share one parsed file version; retained documents
  are weak references. Large completion events carry metadata and use existing
  item paging. AGY transcript polling reads appended bytes rather than the whole
  transcript and preserves partial UTF-8 records.
- After 24 hours idle, daily sandbox conversations preserve user/assistant text
  in the Web-owned `sandbox-history.sqlite`. This archive is separate from the
  native engine databases and is never injected as model context. History,
  item paging and search include retained text across cycles.
- The cleanup path makes no model call. Active sandbox conversations
  participate directly in MemoryBridge's daily `03:05` local summary schedule
  under canonical `cweb-sandbox:<threadId>` keys, while `sandbox-history.sqlite`
  provides content-checked archive fallback and overdue retries beyond the
  normal date lookback window once native engine files are purged. Explicit
  memories already stored in MemoryBridge remain intact.
- Native Codex sessions are removed through official `thread/delete`. External
  CLI artifacts are removed only from known owned local locations after checking
  shared references. AGY and DSH layouts are covered. No direct edits to native history SQLite.
- Real project and external workspaces (such as `User` in `/root` or `/opt/...`)
  survive automatic cleanup completely untouched. Gateway-allocated disposable
  `.sandbox/sandbox-*` scratch directories (and temporary files inside them) are
  wiped on 24h cleanup and rotated to a fresh empty `.sandbox/sandbox-*` path,
  alongside owned `.cweb-uploads` attachments, engine session artifacts and
  per-thread caches. Manual deletion additionally removes the retained text
  archive; an enrolled project workspace is never recursively removed.
- Cleanup intent is durable and retries reuse a confirmed replacement. Ambiguous
  replacement submission, unreadable source history, archive conflicts or
  cleanup errors preserve the recovery state rather than reporting success.
- Ordinary authoritative tool history is no longer slimmed by background GC.
  Orphan cleanup requires exact per-session summary evidence. Incomplete or
  oversized reference inventories defer orphan deletion. Filesystem cleanup
  rejects symlinks, nested mounts, remote/bind storage and broad roots.

## Verification and limits

Tests cover dropped terminal SSE on mobile/desktop, metadata-only reconciliation,
concurrent ledger reads, appended UTF-8, failed cleanup and retry, archive reopen
and pagination, zero LLM calls during cleanup, workspace preservation,
and MemoryBridge outage/retry/deduplication.

The archive and daily retention policy are Web features, not claimed as official
provider APIs. Native session control and history reads use official protocol
methods. Background OS processes outside an engine's reported turn lifecycle
are not inferred as a running conversation. Bounded inventory limits can defer
cleanup, with an explicit reason. Browser suspension may delay polling until it
resumes. Passing the tests does not prove every upstream failure impossible.

GitHub Actions remain disabled. Verification runs directly on local/development
hosts; Git history provides code rollback without whole-project backups.

## Follow-up audit — 2026-11-17

- Reproduced a missing-memory case: a daily summary finishes before a late reply
  reaches the immutable text archive. Completion time does not prove text
  coverage. MemoryBridge now stores counts of hashed, redacted message texts;
  it extracts only uncovered text and records coverage after durable spool write.
  An immutable archive digest skips reloading completed archive bodies. Legacy
  time-only receipts are rechecked once; this may create one additional summary
  instead of silently discarding late content. No second cleanup-time LLM pass.
- Manual sandbox deletion removes pending captured dialogue, while queued long-term
  memories survive even before indexing. A regression reproduced the former
  broad session-ID purge deleting a pending memory as well as raw conversation.
- AGY transcript replacement at an unchanged path resets the byte cursor by
  device/inode, including partial UTF-8 state. A larger replacement previously
  skipped the start of the new log. Recovery still uses native engine events.
- Daily scratch replacement persists its allocation ID before filesystem writes.
  A failed registry write creates no scratch directory. Retrying an allocation
  reuses its path; ambiguous native thread creation remains blocked, with the
  original conversation retained. Legacy cleanup intents that reused a workspace
  cannot delete the replacement's current directory.
- The shared SSH watchdog distinguishes a reachable SSH service from unavailable
  HTTP backends; it never declares complete health merely from SSH connectivity.
  Existing working traffic and sync locks still veto tunnel resets.
- Deployment rollback reuses an existing manifest-verified release. It does not
  produce extra whole-project backups. Missing rollback code fails before stopping
  the live service. Configuration sync is atomic and preserves unmanaged fields;
  failed official MCP validation restores the previous value. Dependency moves
  track each step so a failed second rename restores the previous installation.

Release gates are local static/manifest checks, unit/integration tests, deployment
helper tests, browser suites and Stable/Experimental protocol validation. These
cover the specified contracts; they do not claim all upstream providers can never
fail, nor that every provider was exercised with a paid live model request.
Local memory extraction requires a separately configured MemoryBridge service.

Testing exposed two TOML tests failing on Python 3.10 (no
stdlib `tomllib`). Deployment helpers now use the `tomli` backport on Python
3.9/3.10; Ubuntu's `python3-tomli` package supplies that optional deployment
dependency. Python 3.11+ continues using stdlib `tomllib`. The Web runtime still
has no production npm dependencies. Missing TOML support fails explicitly;
configuration parsing is never replaced with regex or an empty-object fallback.

## Cleanup ownership recheck — 2026-11-17

The installed Auto-Cleaner no longer owns Codex Web attachment, engine or Codex
cache retention on either host. Generic system/deployment cleanup remains there.
The Web sweeps daily sandboxes every five minutes, attachments hourly and native
maintenance every six hours, with startup catch-up. Full text archives and real
project outputs are intentional retained assets, not targets for age-based GC.

This recheck reproduced two additional bugs using disposable fixtures: a parent
symlink bypassed attachment path protection, and registering a 257th attachment
workspace silently forgot the oldest one. Cleanup now rejects symlink ancestors,
mount boundaries and unavailable mount topology before reading target contents.
Staging cleanup accepts only regular owned files; empty batches use atomic rmdir
instead of recursive deletion. Registries retain all paths within a four-MiB
metadata budget and sweep at most 256 workspaces per pass with a durable cursor.
Failed batches do not advance that cursor. Corrupt registries are preserved and
reported; they neither silently reset nor prevent the Web server from starting.
SQLite cleanup failures and lifecycle deferrals are visible in service logs.

The former 32 MiB ledger reference limit was removed in the subsequent streamed
reference-scan repair. Full text and project outputs remain intentional retained
assets; no zero-growth or zero-defect guarantee is claimed.

## Large-ledger reference recovery

- Every ledger uses a strict streaming JSON scanner. It validates discarded tool
  data without retaining it, and retains only root and per-turn engine session
  references. UTF-8, escape sequences, malformed/truncated input, and duplicate
  reference fields are checked. Unknown engine labels protect IDs in all engines.
- Each pass reads at most 8 MiB per ledger in 64 KiB buffers, with a 200 ms slice
  budget. A checksummed, fsynced, atomically replaced checkpoint retains grammar
  state and offset. Source device/inode/size/nanosecond mtime/ctime must still match;
  a replacement or modification invalidates previous progress and receipts.
- Partial graphs never permit deletion. The gateway schedules reference-only
  continuation in ten seconds rather than waiting for the six-hour cache sweep.
  Startup resumes saved slices. Completed immutable receipts avoid rereading tool
  history. Receipts for deleted ledgers and abandoned checkpoint temporaries are
  reclaimed within the same explicitly owned cache directory.
- Directory and file versions are rechecked before orphan removal. The shared
  host engine homes depend on all local scopes; exclusive collection homes depend
  on their own gateway scopes. Overlapping/shared homes retain the full-graph
  requirement. A broken independent collection does not stall other private homes.
  Active external engines are protected at deletion time.
- Depth, retained-reference count/bytes and receipt-size budgets still fail closed
  with a visible reason. This is resource protection, not a whole-ledger size cap.
  Native writers outside the Web's ownership are not claimed as transactional
  participants in this application-level maintenance protocol.

Validation includes byte-by-byte parser/checkpoint restarts, escaped UTF-8,
malformed and replaced input, cross-scope mutation, continued background sweeps,
receipt garbage collection, and a 70 MiB ledger under a 48 MiB V8 heap limit.
The actual 166,270,680-byte Agent-Web ledger scanned in twenty bounded slices;
its reference set matched an independent standard JSON parser exactly. The source
version remained unchanged. This read-only verification did not trim its history.

Orphan-summary receipts must also postdate the source's last modification. A
same-session, same-day receipt from before a later reply no longer authorizes
removal; missing or invalid completion timestamps preserve the original.

## Closed-loop orphan cleanup completion — 2026-11-17

- The real `agy acp` handshake smoke test now uses an isolated temporary
  `HOME` and `CWEB_GEMINI_HOME` so running the test suite or deployment checks
  never leaves zero-step session shells inside production `/home/tester/.gemini`.
- MemoryBridge daily summary now records explicit zero-LLM-call
  `trivial_skipped: true` receipts with `source_digest` and `completed_at` for
  short external probe conversations (`< 200` assistant chars); if a session
  later expands past that threshold on the same day, the digest mismatch
  triggers normal summarization.
- Lifecycle orphan GC preserves `.system_generated` parent directory mtimes
  during Phase 1 log truncation, checks multi-day dialogue timestamps against
  all per-day MemoryBridge receipts rather than midnight SQLite close mtimes,
  evaluates paired `brain/<sid>` and `conversations/<sid>.db*` atomically with
  single counting, inspects cleanly closed WAL-mode `.db` files via
  `?immutable=1` URI (after verifying zero non-empty `-wal` bytes) so read-only
  checks never synthesize `.db-wal`/`.db-shm` sidecars or bump `mtime`, reclaims
  strictly verified 0-file 0-step empty AGY shells and standalone orphan
  `.db-wal`/`.db-shm` sidecar shells without weakening non-empty `SummaryGate`
  protection, matches both raw and `session-`-prefixed DSH session IDs, and
  prunes aged empty `.dsh` parent directories independently of
  `SummaryGate`.

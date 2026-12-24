# Runtime versions and early compaction

The authenticated, read-only `GET /api/runtime-details` aggregates installed
CLI versions from `codex --version`, `agy --version` and
`dsh --version`. It is a Web endpoint, not a claimed common provider API.
Executable selection follows the gateway configuration. Collection requests use
the same authenticated scope/proxy routing as other runtime requests.

Queries are lazy on expansion, parallel, shell-free, limited to four seconds
and 16 KiB output per process. Only recognized version strings are returned;
raw error output and credentials are not exposed. Concurrent reads share probes.
Successes expire in sixty seconds, failures in five; changed executable
fingerprints invalidate caches immediately. Installed CLI versions do not claim
that an already running native process was upgraded or that an account is signed in.

The settings panel uses the existing platform assets, supports narrow screens,
both themes and Chinese/English, and ignores replies from closed/changed scopes.
It distinguishes disabled, not detected, failed and timed-out probes.

## Early compaction is platform-specific

| Platform | Web setting application | Native operation |
| --- | --- | --- |
| Codex | Next `thread/start`, `thread/resume` or `thread/fork`; no forced reload | `model_auto_compact_token_limit` and total-context scope in official load config |
| Harness, including custom routes | Next process/profile launch; may compact between steps within a turn | Official `compaction-basic` plugin configuration |
| AGY | Check current AGY usage before the next turn | Native CLI `/compact`; the engine also keeps its own in-turn compactor |

The numeric value sets an earlier ceiling. The engine can still compact sooner
to respect its remaining capacity. Turning off the Web setting leaves native
automatic compaction in place. AGY checks its own usage before a new turn.
Mixed-engine history handoff is a separate Web feature.

Harness now converts explicit ceilings using each routed model's own window,
including the native 1M DeepSeek routes that are absent from custom-provider maps.
Small ceilings keep retained text and summary budgets below the trigger instead
of producing a native configuration error or silently raising the entered value.
Disabling the setting preserves the existing capacity policy.

Verification includes authenticated HTTP reads, actual CLI output, failure and
timeout handling, concurrent cache invalidation, desktop/mobile browser layouts,
scope races, launch-patch capture, and the installed official Harness compactor
with synthetic history and a stub summarizer (no paid model call).

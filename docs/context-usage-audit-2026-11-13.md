# Context usage and native accounting

The context meter represents the **latest upstream request's input**, including
cached input. It is not a live tokenization of unsent edits, newly produced tool
results, or the lifetime cost of a conversation. Output and reasoning counters
remain separate. A cumulative counter cannot substitute for a missing request.

| Engine | Measurement source | Cache convention / limit |
| --- | --- | --- |
| Codex | Native `thread/tokenUsage/updated`, `ThreadTokenUsage.last` | `inputTokens` already includes cache; forward native window |
| Antigravity | Native per-step planner transcript; stream usage when per-step transcript is unavailable | `input_tokens + cache_read_tokens + cache_creation_input_tokens`; model catalog window |
| Harness / custom models | SDK `session.stream` and persisted root `assistant/message.usage` | Native `TokenUsage` explicitly defines disjoint input/cache-read/cache-write; sum all three |

Harness custom-model window limits come from the provider's model catalog /
configuration. Token usage itself does not independently certify that maximum.
The UI labels it as the model window, not an upstream measurement of the limit.
No extra model call, transcript truncation, or compaction-policy change is used
to obtain a percentage. Child-session events do not overwrite root usage.

The reported 160-token sample had 118,144 cached tokens: its request input was
118,304 / 272,000 (43.49%). The prior generic adapter treated Harness's camel-case
input as inclusive, dropping cache from the meter. Old saved snapshots are
corrected on read only when the native full-call total proves the missing term.
Ambiguous data waits for another native sample. Source session files are intact.

The two SDK representations of one model call now share the native step key,
preventing duplicate cumulative accounting. Unverified inherited cumulative
baselines are hidden rather than presented as exact; fresh baselines remain
exact. Runtime reads use the current sample before a turn ends, so refresh does
not roll the display back to the preceding persisted turn.

Switching models does not relabel an old measurement or divide it by the new
model's window. Known mismatches stay hidden until a matching native sample.
Compaction clears the prior measurement until the next request reports usage;
unknown counts remain unknown rather than becoming zero. All counters are
presentation data; native compression still uses its own native token meter.

Verification includes the installed Harness against a local synthetic endpoint
with cached input (three calls, exactly 90 total tokens), live hydration, native
compaction and child-session isolation, legacy conservation checks, and browser
model-switch/refresh behavior. No paid inference or production conversation
replay is necessary for these checks.

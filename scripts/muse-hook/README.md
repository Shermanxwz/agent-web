# Codex Web Muse Hook v2 (`Warm-Wait` + Cooldown Dedup)

Official Meta Muse Blind-Doorbell Hook scripts with **zero-token Warm-Wait** and **cold-wake deduplication**.

## Files

- `codex-web-watch.sh`: Outer Meta Muse Hook script (`poll_interval_secs: 5`, `script_timeout_secs: 90`).
  - Zero secrets, zero PII — only long-polls the opaque blind doorbell URL (`?since=SEQ&wait=50&mode=hook`).
  - Single-instance `flock` prevents overlapping runs.
  - Yields silently whenever a warm worker holds a fresh `warm.json` heartbeat (`< 75s`) without advancing `cursor.seq`, so a crashed warm worker auto-heals once `warm.json` expires.
  - Suppresses duplicate cold wakes during the `45s` cold-start window (`wake-cooldown.json`).
  - Debounces transient poll errors (alerts only after `600s` continuous outage, reports recovery once healthy).
- `codex-web-warm-wait.sh`: Called by the warm Muse worker immediately after `companion_post_reply(final: true)` with the returned `doorbell_seq`.
  - Commits `cursor.seq` monotonically and clears `wake-cooldown.json`.
  - Blocks on `curl` long-poll (`?since=SEQ&wait=50&mode=warm`) for up to `180s` idle (`1800s` session cap) — **0 LLM calls and 0 tokens while waiting**.
  - Wakes in `< 1s` (`NEW_MESSAGES seq=...`) so follow-up messages skip cold-start latency and reuse warm context.
  - Displays `在线 · 热待命` (`Online · Warm`) in the Codex Web Muse status bar while warm-waiting.

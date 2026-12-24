# Archived conversation reported as an uncertain network send

After `thread/archive`, the native session rejected three new submissions. The external engine never started those requests.

Two presentation bugs hid the cause: a native archive rejection became generic HTTP 502 and therefore an uncertain delivery; and current-thread restoration could reinsert an archived conversation into the recent list. Native Thread reads do not currently include an `archived` field, even though their canonical rollout path identifies the archive location.

The gateway now maps the explicit native archive rejection to `THREAD_ARCHIVED` / HTTP 409. Native archive metadata (or the canonical native rollout path when the field is absent) supplies the read state; list-query partitions remain authoritative. The Web client also recognizes the old 502 form during rolling deployment, restores a definitively rejected draft, labels archived headers, and excludes archived selected snapshots from recents. It does not automatically unarchive or replay a prompt. Transport errors remain uncertain, and model safety decisions are unchanged.

Validation: 796 unit tests and the deployment suite pass. Isolated 390px/1440px browser regressions verify both 409 and legacy 502 rejection, draft restoration, no duplicate execution, the archived header/list boundary, and the preceding native-compaction/history-recovery behavior. No GitHub Actions runs were started.

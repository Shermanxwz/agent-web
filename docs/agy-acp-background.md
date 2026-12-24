# AGY ACP background wakeups

## Failure reproduced on 2026-11-15

The Agent-Web conversation remained active after its development-host sync had
already succeeded. AGY received the background completion and planned the next
shell command, but did not execute it. The gateway itself had not restarted;
the planned restart command was the one that stalled.

A separate real-CLI probe reproduced this with only `sleep 3; printf ...` followed
by a second `printf`. While `session/prompt` was active, AGY sent permission RPCs.
During the autonomous continuation after that RPC returned, it waited for shell
permission without sending `session/request_permission` to the ACP client.
Installing a reactive request handler alone therefore did not fix this case.

## Fix and boundaries

- When Web Full access is enabled, pass the official ACP
  `--dangerously-skip-permissions` flag as well as configuring the session mode.
  `accept-edits` alone still requests permission for shell commands.
- Do not pass this flag for manual approval, plan mode or read-only operation.
  Include the permission policy in the worker fingerprint so changing that policy
  replaces the warm process. A permissive worker cannot survive a downgrade.
- Count structured task progress and actual tool-child CPU work for the ACP
  watchdog. Raw stdout, diagnostic stderr, usage notifications and AGY's own CPU
  activity are not evidence that the user's work is advancing.
- A lost worker or stalled continuation must fail visibly. Leaving the wait loop
  is not proof that an unfinished background command succeeded.

Manual-approval mode retains approvals. This change does not manufacture an
approval RPC that the upstream CLI omits; the watchdog is the fallback when an
autonomous continuation makes no progress in that mode. Explicit approvals
already presented to the user remain pending until answered or cancelled.

## Verification

- Regression tests cover Full access, manual, plan and read-only worker
  transitions, telemetry-only stalls, and unexpected reactive worker exit.
- Existing ACP tests cover schedule wakeups, background command results,
  interactive permissions, session reuse and replay deduplication.
- A real AGY test through `ExternalAgentBridge` completed the background command,
  executed the follow-up command with exit code 0, delivered `DONE`, and emitted
  one completed Web turn without a second user message.

These checks cover wakeups in a live persistent ACP worker. They do not claim
that arbitrary native AGY timers survive a forced worker or host restart.

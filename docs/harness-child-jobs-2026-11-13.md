# Harness child-owned jobs

Two different lifecycle boundaries can interrupt delegated work:

- A Web-owned terminal timer after the root's `turn/end` can close Harness
  before children finish. The bridge already joins the native SDK's
  `session/wait` and observes native goal activation and job registries.
- Harness 0.2.2-rc.1 disposes a settled child's owner scope even when that child
  still owns a background job. The jobs service cancels owned jobs on disposal.
  A final assistant message therefore does not prove that its tests finished.

The Web turn plugin now registers the public `agent/turn-stopping` hook. A
subagent with running/stopping jobs waits at that boundary. Native job events,
queued next-step/next-turn input, cancellation, or plugin disposal release the
wait as appropriate. Root turns and children without jobs retain their native
behavior. The guard reads metadata only: `jobs.read` and `jobs.wait` would
consume output cursors used by the model's native completion notification.
Native settlement events also update the Web observer before a short-lived
child is disposed between polling ticks.

An intentionally long-lived child-owned job keeps that child active until it
settles or is stopped. There is no hidden model prompt, automatic goal creation,
job replay, installed-package patch, or claim that a final response completed
the user's broader objective.

The regression launches the installed Harness with an isolated temporary home
and a local synthetic model endpoint. On the preceding source, a child response
causes its unfinished job to be killed. With the guard, the job completes and
its unread output reaches the model through the native notification. A separate
case verifies that explicit Web Stop still cancels the job and closes the turn.
Unit cases cover failure, cancellation, queued steering and listener cleanup.

Backend activation requires a Web service restart and a newly spawned Harness
turn. Static-page refresh alone cannot replace a loaded backend or retrofit
plugins into an already-running Harness process. Preserve healthy active work
when scheduling activation; report pending activation separately from tested
source. Do not infer an exact kill timestamp from reconstructed `interrupted`
closures: native recovery can stamp them with the last persisted event's time.

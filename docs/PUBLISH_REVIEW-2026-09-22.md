# Publication review — 2026-09-22

## Changes

- The selected Main model owns normal conversation in both Worker modes; delegation is optional and scoped.
- `@Delegation Worker MCP` opens configuration only. `@Delegation Worker` activates the saved official or third-party selection. The composer retains the active mode tag; Worker model/effort controls belong in the panel.
- Official selections use the current `model/list`, are re-read per conversation and supplied as explicit native spawn instructions without changing global model defaults. Actual child events remain authoritative; this is not an enforcement hook.
- Compact activity rows open a separate detail pane with live public output, independent scrolling and stable controls. Native and third-party evidence are explicitly distinguished.
- Mobile drawers contain keyboard focus and isolate the background; closing a pane, stopping work and exiting Worker mode have distinct behavior. Navigation races cannot mount a stale panel into another conversation.
- Hosted MCP proxy resources retain double-iframe isolation and strict message validation while avoiding the previous embedded-resource loading failure.

## Validation

The publication review ran all 103 Node tests, source checks and whitespace validation. Regression coverage includes HTTP/authentication boundaries, native child state, Main routing, configuration isolation, active-stop confirmation, recovery, late asynchronous responses and mobile focus/scroll behavior.

Earlier local acceptance exercised selected live native children and third-party execution, desktop/mobile viewport layouts, actual save feedback and runtime-recovery interactions. These are not claims of all physical devices or all upstream models. Publication checks do not count earlier live runs as newly repeated paid tests.

The source manifest is generated and verified from the publication snapshot. Machine-local acceptance reports remain private, outside that snapshot; no conversation identifiers, credentials or runtime data are shipped. This change is not an OpenAI certification or a universal parity/perfection claim.

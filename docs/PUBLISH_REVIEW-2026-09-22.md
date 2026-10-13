# Publication review — 2026-09-22

This is the historical review of the 2026-09-22 publication. Its external delegation controls and configuration-panel fixtures have since been removed. The supported surfaces below remain relevant to the current host.

## Retained behavior

- The selected Main model owns normal conversation. Native child agents are managed by the official runtime and use its native configuration.
- Compact native activity rows open a separate detail pane with public output, independent scrolling and stable controls. Official child events and reads remain authoritative.
- Mobile drawers contain keyboard focus and isolate the background. Closing a pane and interrupting a child turn have distinct behavior. Navigation races cannot update another conversation's details.
- Hosted MCP proxy resources retain double-iframe isolation and strict message validation while avoiding the previous embedded-resource loading failure.

## Validation

The publication review ran all 103 Node tests, source checks and whitespace validation at that time. Retained regression coverage includes HTTP/authentication boundaries, native child state, Main routing, late asynchronous responses and mobile focus/scroll behavior. The current test suite and release checks are the authority for later revisions.

Earlier local acceptance exercised selected live native children, desktop/mobile viewport layouts and runtime-recovery interactions. These are historical observations, not claims about every device or upstream model. Publication checks do not count earlier live runs as newly repeated paid tests.

The source manifest is generated and verified from the publication snapshot. Machine-local acceptance reports remain private, outside that snapshot; no conversation identifiers, credentials or runtime data are shipped. This change is not an OpenAI certification or a universal parity/perfection claim.

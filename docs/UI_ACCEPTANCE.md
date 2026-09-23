# Product UI acceptance — 2026-09-23

The presentation refresh keeps the existing official App Server handlers and adds no runtime dependencies. Shared styles load in a deterministic order: base, collections, native capabilities, product presentation.

## Navigation

- Project collections and recent conversations share one sidebar scroll area. Collection actions are in the adjacent disclosure; clicking the collection name expands its projects.
- Settings contains the existing Web write and unattended controls, language, sign-out, and runtime details. Moving these controls does not change their saved values or execution policies.
- Tools & extensions opens the official capability inventory. Developer console retains generated methods, schemas, results, and the event log.
- Full-history mode lives in the conversation header. The homepage offers collection creation and a new conversation.

## Browser acceptance

Checked the running local gateway with Codex CLI 0.156.1 and the opt-in, loopback-only fixture (`CWEB_UI_FIXTURE=1 node scripts/ui-fixture.mjs`; `?view=product` for sample collections and chat). Fixture requests cannot reach a provider or production API.

| Check | Result |
| --- | --- |
| 390 × 844 phone, 768 × 1024 tablet, 1280 × 720 and 1440 × 900 desktop | Reviewed conversation, navigation and composer; no page horizontal overflow. |
| Light and dark themes | Reviewed the live conversation, contrast and control visibility. |
| Collection creation and custom instructions/memory | Real creation dialog opens from homepage; sample memory editor fits on phone; Escape restores a visible trigger. |
| Settings | Keyboard focus remains in the modal; Escape restores Settings; existing permissions remain unchanged. |
| Language and sync failures | Switching language immediately updates the collection tree; the `?view=product&sync=error` fixture keeps configuration failures visible on phone. |
| Tools drawer | Tabs support arrows/Home/End; narrow drawers stack method list and details; mobile background is inert and focus returns to the visible opener. |
| Collapsed capability content | Shift+Tab skips controls inside closed disclosures and cycles through visible controls. |
| Worker regression fixture | At 390 × 844 and 1440 × 900, input controls remain within the viewport; desktop Worker details do not cover the composer. |

Browser verification used existing live data for rendering and disposable in-memory fixtures for memory editing. It did not submit a paid model turn or change real credentials. One existing third-party Worker MCP startup warning was observed on a historical Worker conversation; this UI change does not repair that external MCP installation.

The repository tests, static check, source manifest and official protocol/runtime seals remain the release gates. This record describes observed coverage, not a guarantee for every device, external integration or future upstream version.

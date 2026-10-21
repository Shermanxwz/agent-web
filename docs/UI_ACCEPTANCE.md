# Product UI acceptance — 2026-09-23

## Truthful turn outcomes — 2026-10-19

Turn headers distinguish native success, failure, interruption, cancellation and unknown status. Only explicit
success is called “Task complete”; missing status is unconfirmed. Live activity also repairs a stale terminal
header, even when the browser missed `turn/started` or timing is not available yet. This is presentation only:
it does not acquire steering/stop ownership, resend prompts, change model settings or restart the engine.
Unit and browser regressions cover terminal labels, live status recovery and delayed older completion events.

The presentation refresh keeps the existing official App Server handlers and adds no runtime dependencies. Shared styles load in a deterministic order: base, collections, native capabilities, product presentation.

## Navigation

- Project collections and recent conversations share one sidebar scroll area. A collection opens its conversations directly, including conversations retained from older multi-workspace collections. Collection actions remain in the adjacent disclosure.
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
| Agent activity regression fixture | At 390 × 844 and 1440 × 900, input controls remain within the viewport; desktop agent details do not cover the composer. |

Browser verification used existing live data for rendering and disposable in-memory fixtures for memory editing. It did not submit a paid model turn or change real credentials.

## Appearance and embedded MCP Apps

Installed app launch metadata now declares a fixed dark background (`#191b18`). The existing 256px PNG remains unchanged;
`CWEB_CHROMIUM_PATH=… node scripts/pwa-icons.mjs` resizes it into 192px and 512px installation icons without redrawing it.
This is the browser-generated launch screen, not a replacement for Settings → Appearance: System, Light and Dark still
apply to the page before its styles paint. The start URL and scope remain `/`. The manifest is public before sign-in
and served as `application/json` at `/manifest.json`, using the gateway's existing JSON support without a backend change,
adding a service worker or caching any conversations offline.
Chromium regression tests verify its parsed colors in both OS schemes with an opposite saved page preference.
Physical Android/Edge launch behavior is not exercised by the desktop browser fixture. Existing installed shortcuts may
retain their old launch metadata: revisit the site in the installing browser, fully close and reopen the app; if needed,
remove only the home-screen app/shortcut and add it again. Clearing site data is not required.

Settings offers System, Light and Dark. The choice is remembered in this browser and applied before the main styles paint. Open MCP Apps receive the effective theme through the standard `ui/initialize` host context and `ui/notifications/host-context-changed` notification. Each embedded app owns its response to that context. This adds no runtime dependencies or new provider API.

The loopback fixture is self-contained and renders official native agent activity without an adjacent application checkout. Generic MCP Apps host, proxy isolation and message handling remain covered by their bridge tests. The previous external configuration-panel fixture has been retired.

| Check | Result |
| --- | --- |
| Manual appearance versus system | Explicit light overrides an emulated dark system; reload preserves the choice. System follows subsequent changes. |
| Keyboard | Settings modal retains its focus handling. |

Theme regression tests additionally cover cross-tab resets, unavailable storage, initialization races, duplicate notifications, forged sources and removal of closed/stale sessions.

The repository tests, static check, source manifest and official protocol/runtime seals remain the release gates. This record describes observed coverage, not a guarantee for every device, external integration or future upstream version.


## Collection-to-conversation workflow

The sidebar hierarchy is collection → conversations. Creating a collection atomically creates its internal default workspace and opens it. Working-directory branches and separate workspace-memory editors are absent from the product. Existing directory identities remain in the backend for old conversations.

This revision was checked through the running local gateway: create a disposable collection, enter its automatically selected workspace, create an official conversation without a directory dialog, and click the selected collection while keeping an unsent draft. The full conversation section, including archive and refresh controls, stays under its collection. A real module-loading race found during browser acceptance was fixed by resolving the app bridge when it becomes available.

The in-memory fixture additionally covers single- and multi-workspace navigation, light/dark appearance and a 390 × 844 viewport without horizontal page overflow. The last conversation's action menu can extend beyond its collection card; narrow-screen menu bounds were checked. No paid model turn was submitted for this UI acceptance.

Regression tests cover repeated creation clicks, first-prompt intent, creation failures, late official responses, sending while creation is pending, and navigation away before completion. The actual collection smoke passed using the newly created default workspace, including official runtime/thread routing, independent memories, archive/restore, gateway restart, deletion blocked by an external open file, successful retry, process exit and measured disk-space recovery.

## Ordinary conversation roots and simpler collection actions

Ordinary **New conversation** now creates a separate generated directory under the saved conversation root, without showing the path dialog. Settings and the gear beside recent conversations share one server-persisted root preference. Existing-directory creation remains an explicit Settings action. Existing conversations keep their working directories, and ordinary conversation deletion still retains files.

The product fixture was checked for root save feedback, reopening the editor with its saved value, the explicit existing-directory action, light/dark presentation and a 390 × 844 layout without horizontal overflow. A single-workspace collection opens its conversations directly; its action menu retains usage, instructions/memory, archive, rename and delete. The final interface removes workspace-specific controls and the workspace selector entirely. Only collection-wide instructions are applied through the collection-only route; older saved instructions can be reviewed as unapplied historical material in the same editor.

Regression coverage includes automatic creation, the first prompt, navigation during creation, the existing-directory route, settings-save failure with draft retention, and stale settings responses. Directory lifecycle and official-runtime acceptance are checked separately from the in-memory UI fixture.

The final running gateway was also checked through the browser: two ordinary new-conversation clicks returned different real directories without a path dialog; a disposable collection opened at a collection-only URL, created an official conversation directly, and saved/reloaded collection instructions. Its UI had no workspace branch or workspace-memory editor. Test conversations were unloaded and their empty test directories removed; the disposable collection was deleted and its on-disk path verified absent.

`smoke:conversations` passed eight real-runtime checks using an empty temporary `CODEX_HOME`, including distinct private directories, settings persistence across a gateway restart, preservation of old paths, explicit-directory compatibility and cleanup after an official rejection. The expanded collection smoke also passed collection-wide reads/events across old workspaces, scope isolation, archive/restore and actual file/process/space reclamation. No model turn was submitted in this revision's acceptance.

## Selected collection visual regression — 2026-09-23

A user screenshot exposed a gap in the earlier visual acceptance: the selected collection name still inherited an outlined, negatively offset button style, while the product sidebar applied a second layout over it. The empty collection also retained the generic homepage and displayed the internal project directory identifier in the toolbar. Functional tests had not detected these presentation problems.

Collection navigation now has one stylesheet owner, a full-row selection state, one level of conversation indentation, and an in-flow vertical action menu. Normal active collections omit the redundant status label; archived/error states remain visible. The return link is labelled **Regular conversations**, outside the collection list. Collapsing a collection also hides its nested new-conversation action.

Rechecked the running local application's existing empty collection without changing its files or submitting a model turn. Also checked the populated, in-memory product fixture in light/dark appearance and at 390 × 844: selected collection and conversation states, menu bounds, scrolling, and the memory dialog. The phone page had no horizontal overflow; the collection action menu remained inside the sidebar.

The final live collection landing was also checked in Chinese/light and English/dark: its title uses the collection name, the toolbar no longer exposes the internal project path, and its sole main action starts a conversation in that collection. Language changes preserve the collection-specific content. Browser appearance and language were restored after acceptance; no console errors were observed. Regression tests cover the toolbar across collection/ordinary navigation and the collection landing action/translation.

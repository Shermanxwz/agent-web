# Mobile layout and platform identity audit — 2026-11-13

## Changes

- Header actions now reserve their full touch target. The tools button uses an SVG ellipsis instead of three font glyphs, and is no longer hidden below 380px. History and Stop remain accessible while long titles shrink.
- The composer uses a three-column mobile grid. The effort selector keeps its intrinsic label width, including its native arrow. Plan mode occupies its own row and status/actions can wrap.
- A small visual viewport (including Android keyboards that do not resize the layout viewport) reduces input height and spacing while preserving 44px primary controls. Long drafts scroll inside the input instead of pushing Send below the screen.
- Model names wrap in the chooser. The chooser, context details and Colab details share bounded placement against the visual viewport and its offset. Mobile dialogs and tools drawers follow the same viewport. The mobile composer no longer creates a containing block that traps fixed-position popovers.
- The quick-history hint stays in document flow on mobile, avoiding an overlay over message text.
- The selected model, platform tabs and group headings display local Codex, Antigravity and DeepSeek artwork. Harness and DSH use DeepSeek regardless of which provider supplies the selected model. See [asset sources](platform-icons.md).
- Removed header cache-hit and tokens/second display and its dedicated server/client observer state. Cache counters were not consistently available across engines; the streaming-time speed estimate was not native inference throughput. Normal token usage, context occupancy, account quotas, model/effort settings and protocol routing remain.

## Verification

The browser matrix covers 320×568, 360×800, 390×844, 430×932, 760×1024 and 844×390, using Chromium touch/mobile emulation at 2× device scale. Checks include Chinese/English labels, light/dark themes, larger control text, long model/thread names, all effort labels, loaded platform artwork, tools/settings dialogs, context/Colab details, and long drafts with plan mode plus all optional status controls.

Keyboard tests cover a 320px viewport and a synthetic visual-only 320px viewport with an 80px offset. They verify both element bounds and horizontal clipping ancestors, not only document overflow. Popup geometry also has deterministic tests for off-screen anchors and zoom offsets. The complete existing browser suite covers real-time final-answer recovery, history paging/order, fast selection, sending, steering, uploads, lifecycle state, context settings and mobile focus containment.

The quota browser fixture now serves the new popup module and serializes its snapshot replacement with outstanding refreshes. It no longer waits for a duplicate request that the production client deliberately coalesces. The behavior assertions remain intact.

Run locally or directly on a development machine:

```sh
npm test
npm run test:sync
CWEB_CHROMIUM_PATH=/path/to/chromium npm run test:e2e
npm run check
npm run manifest:verify
```

GitHub Actions remains disabled. These browser results are emulation and automated regression evidence, not a claim that every physical phone or Edge/WebView version was exercised. Existing conversations and rollout files are not rewritten by this change.

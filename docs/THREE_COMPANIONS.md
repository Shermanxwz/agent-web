# Three Companions Hub — Architecture, Lifecycle & Compliance Guide

> Chinese detailed reference: [`docs/companion-turn-lifecycle.md`](companion-turn-lifecycle.md) · Muse Hook scripts: [`scripts/muse-hook/README.md`](../scripts/muse-hook/README.md)

`agent-web` includes an optional **Three Companions Hub** that brings **Meta Muse**, **OpenAI Dots**, and **Google Gemini Web** into one self-hosted desktop/mobile workspace — without reverse-engineering private APIs, extracting cookies, or bypassing platform authentication.

![agent-web Three Companions Hub Architecture & Compliance](assets/three-companions-architecture.png)

---

## 1. Compliance & Official-Interface Design Principles

Every companion integration in `agent-web` is engineered around five non-negotiable rules:

1. **Official Extension Surfaces Only**:
   - **Meta Muse** connects through official Hook scripts ([`scripts/muse-hook/`](../scripts/muse-hook/)) + standard remote MCP (`companion_*` tools).
   - **OpenAI Dots** connects through official authenticated **MCP Events** webhook subscriptions (`message.created` and `interaction.responded`).
   - **Google Gemini Web** connects through rules configured explicitly by the user inside their own Gemini Web session + standard remote MCP.
2. **Zero Reverse Engineering & Zero Credential Theft**:
   - No private platform HTTP/WebSocket APIs are reversed or emulated.
   - No cookies, local storage tokens, or session credentials are extracted, copied, or embedded in the repository.
   - Every user operates strictly **BYOA (Bring Your Own Official Account)**.
3. **Separated OAuth 2.0 + RFC 9728 Protected Resource Auth**:
   - Workspace browser auth (`CWEB_TOKEN_FILE`) and external companion MCP auth (`CWEB_COMPANIONS_OAUTH_CONFIG`) are strictly separate.
   - [`src/companions/oauth.mjs`](../src/companions/oauth.mjs) verifies token `issuer`, `active` status, expiry, explicit `allowed_subjects`, `companions` scope, and exact protected resource URL (`/.well-known/oauth-protected-resource/companions/mcp`). If unconfigured, external MCP endpoints fail closed.
4. **Human-in-the-Loop by Default — Zero Auth or Anti-Bot Bypass**:
   - In-thread tool approvals require manual owner confirmation by default (`unattended_review` is disabled unless explicitly enabled by the host owner).
   - Even with `unattended_review` enabled for official platform tool cards, `agent-web` **never bypasses** account sign-in, 2FA, passkeys, CAPTCHA / Turnstile challenges, free-text forms, payment prompts, browser native alerts, or platform safety refusals. Those always require the human owner in the official page.
5. **Opt-In Visibility & Zero Hidden Account Scanning**:
   - Unconfigured companions stay hidden in the sidebar.
   - `agent-web` never scans Google task lists, never auto-creates platform rules, never reads unrelated tabs or third-party websites, and never wakes a sleeping cloud browser for passive observation.

---

## 2. Unified Queue, Turn Ownership & Receipts

All three companions share one hub ([`src/companions/hub.mjs`](../src/companions/hub.mjs)) and MCP tool schema ([`src/companions/mcp.mjs`](../src/companions/mcp.mjs)):

- **Strict Turn Binding**: Every message is assigned a unique `(companion, thread_id, turn_id)` tuple. Claiming a batch records pickup only; each turn independently tracks progress (`companion_update_status`), streamed drafts (`companion_post_reply` with `final: false`), interactive prompts, and its exact final reply (`final: true`).
- **Late-Update Protection**: A delayed update from an older turn can never accidentally complete or overwrite a newer turn. When a single reply genuinely covers multiple queued questions in the same thread, the client may explicitly declare `covered_turn_ids` (up to 12, disallowed for scheduled tasks or turns with pending approvals).
- **Honest Progress & Silence Tracking**: `progress` records claim time, first meaningful update, first draft text, last state change, longest observed silence, and completion. Repeated identical status heartbeats do not mask silence, and the UI never fabricates synthetic progress text.
- **No Blind Auto-Resend**: Expired or unconfirmed turns are never automatically re-dispatched (preventing unintended side effects). Stopping a turn blocks subsequent hub callbacks while clearly indicating that already-started upstream actions should be checked on the official page.

---

## 3. Per-Companion Architecture

### 3.1 Meta Muse — Zero-Token Warm-Wait Blind Doorbell

[`scripts/muse-hook/`](../scripts/muse-hook/) implements a two-layer wakeup protocol designed for low latency and zero idle token burn:

1. **Outer Blind Doorbell Hook (`codex-web-watch.sh`)**:
   - Runs under single-instance `flock` and long-polls `/companions/doorbell/<id>?since=SEQ&wait=50&mode=hook`.
   - Carries **zero secrets and zero PII** — only monotonically increasing sequence numbers.
   - Suppresses duplicate cold wakes during a 45-second cooldown window (`wake-cooldown.json`) and yields silently whenever a warm worker holds a fresh heartbeat (`warm.json < 75s`).
2. **Zero-Token Warm-Wait (`codex-web-warm-wait.sh`)**:
   - Immediately after posting a final reply (`companion_post_reply(final: true)`), the active Muse session invokes `codex-web-warm-wait.sh` with the returned `doorbell_seq`.
   - The script commits `cursor.seq` monotonically and blocks on a lightweight HTTP long-poll (`?since=SEQ&wait=50&mode=warm`) for up to 180s idle (1800s session cap) — **0 LLM calls and 0 tokens consumed while waiting**.
   - Follow-up messages wake the warm worker in **< 1 second** (`NEW_MESSAGES seq=...`), skipping cold-start latency while keeping conversation context warm and showing `Online · Warm` in the status bar.

![Meta Muse Warm-Wait and In-Thread Human Approval](assets/three-companions-muse.png)

### 3.2 OpenAI Dots — Official MCP Events Webhooks

- Your authenticated MCP client connects to `/companions/mcp` and subscribes to `message.created` and `interaction.responded` with a verified HTTPS callback URL ([`src/companions/webhook.mjs`](../src/companions/webhook.mjs)).
- Before binding, the sidebar presents a dedicated setup entry; once subscribed, `agent-web` verifies delivery receipts and tracks pickup, progress, approvals, and final replies.
- Disconnecting resets binding cleanly while retaining full local conversation history in `agent-web`.

![OpenAI Dots Official MCP Events & Proactive Mirroring](assets/three-companions-dots.png)

### 3.3 Google Gemini Web — Parallel Independent Channels

A single sidebar entry manages both **Parallel Independent Conversations** and an optional **Shared Schedule Channel**:

- **Start from `agent-web`**: Create a named independent topic, copy its unique rule template, and paste it into a fresh Gemini Web conversation. Each independent conversation maps to its own `channel_id` and user-configured mail trigger rule (STARTTLS SMTP or Resend).
- **Start from Gemini Web**: Copy the self-registration rule template from the binding panel; on first `companion_check_pending(companion="gemini", channel_id=..., channel_name=...)`, the hub registers the channel and updates both the topic picker and scheduler targets automatically.
- **Per-Channel Isolation**: Each channel tracks its own cooldown, warm-wait state, delivery receipts, and optional bound browser tab. Two independent conversations can never bind to the same live browser tab.

![Google Gemini Web Parallel Independent Channels Manager](assets/gemini-parallel-channels.png)

---

## 4. In-Thread Tool Approvals & Live Official-Tab Review

When an authenticated loopback cloud browser ([`cloud-browser-mcp`](https://github.com/Shermanxwz/cloud-browser-mcp)) is configured, `agent-web` can surface pending official tool-approval cards inline inside the conversation:

- **Exact Native Actions Only**: Approval cards mirror the exact visible actions offered by the official page (decline, allow once, session allow, always allow). Expanding details or "more allow options" menus never triggers approval.
- **60-Second Single-Use Memory Tickets**: Every approval action is bound in memory to `(web session, companion, thread, turn, browser tab, button entity, content digest)` with a **60-second TTL**. Before clicking, the server re-verifies the live card and button; if the request, parameters, scope, or tab changed, the old ticket is invalidated and never retried blindly.
- **Sensitive Data Masking**: Recognizable credentials and signed URL query parameters are masked in the UI while preserving an exact content digest for change detection.
- **Opt-In Unattended Auto-Allow (`unattended_review`) for Hands-Free Runs**: Disabled by default. When paired with [`cloud-browser-mcp`](https://github.com/Shermanxwz/cloud-browser-mcp) and explicitly enabled by the owner in **Settings → Companions**, verified official platform tool-approval cards are handled automatically in the background (preferring persistent/session allow when available) so long-running or overnight companion workflows never stall on routine tool prompts. Sign-in, 2FA, passkeys, CAPTCHA / Turnstile, input forms, payment prompts, native browser dialogs, and platform safety intercepts always pause and require the human owner (`needs_owner: true`).
- **Audit Trail Without Content Leaks**: Recent review metadata is recorded in `companion-review-history.json` (max 1,024 entries, 24-hour TTL) without storing page HTML, URLs, or reusable approval tickets.

---

## 5. Companion Verification Suite

Run the dedicated companion unit and E2E test suites locally (all use isolated temporary storage and mock upstreams — zero external account traffic):

```sh
node --test test/companion*.test.mjs test/gemini-approval.test.mjs test/schedule-dots.test.mjs
node --test --test-concurrency=1 \
  test/e2e/companion-review*.test.mjs \
  test/e2e/companion-stop.test.mjs \
  test/e2e/jarvis-ui.test.mjs \
  test/e2e/gemini-timeline.test.mjs \
  test/e2e/plugins.test.mjs
```

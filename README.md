# agent-web

[简体中文](README.zh-CN.md) · [Screenshots](#visual-tour) · [Three Companions Hub](#three-companions-hub) · [Compliance & Boundaries](#official-interface-compliance--security-boundaries) · [Quick Start](#quick-start) · [Engines](#engines-and-runtime) · [Ecosystem](#ecosystem)

**A self-hosted AI coding workspace — featuring a unified, official-protocol Three Companions Hub for Meta Muse, OpenAI Dots, and Google Gemini Web.**

Open a project on your laptop, dispatch tasks to local coding engines (**OpenAI Codex App Server**, **Google Antigravity over ACP**, **DeepSeek Harness**, or custom/Colab providers), and bring **Meta Muse**, **OpenAI Dots**, and **Google Gemini Web** into the same mobile-ready sidebar — with **zero reverse-engineered APIs**, **0-token warm-wait wakeups**, **parallel independent topics**, **unified in-thread tool approvals**, **opt-in unattended auto-allow for verified tool cards via Cloud Browser**, and **1-click live official-page takeover**.

![agent-web Three Companions Hub — Official-Protocol Architecture & Security Boundaries](docs/assets/three-companions-architecture.png)

---

## Visual Tour

### Unified Multi-Engine Workspace & Three Companions Sidebar

Local coding engines (**Codex · Antigravity · DeepSeek**), real-time quota meters, **Cloud Browser** live takeover, and **Meta Muse / OpenAI Dots / Google Gemini Web** unified side-by-side:

![agent-web Unified Coding Workspace & Three Companions Sidebar](docs/assets/workspace-overview.png)

### Meta Muse — 0-Token Warm-Wait (`< 1s`) & In-Thread Human-in-the-Loop Approval

![Meta Muse 0-Token Warm-Wait and In-Thread Approval Card](docs/assets/three-companions-muse.png)

### OpenAI Dots — Official MCP Events & Proactive Mirroring

![OpenAI Dots Official MCP Events and Verified Delivery Receipts](docs/assets/three-companions-dots.png)

### Google Gemini Web — Parallel Independent Channels & Linked Review Tabs

![Google Gemini Web Parallel Independent Channels Manager](docs/assets/gemini-parallel-channels.png)

---

## Three Companions Hub

Proactive AI companions normally live in separate walled tabs and apps, with isolated histories, no shared schedule, and constant tab-switching to approve tool calls.

`agent-web` is an open-source workspace that unifies **Meta Muse**, **OpenAI Dots**, and **Google Gemini Web** behind **one self-hosted, OAuth-protected MCP Hub** — using **only each platform's official extension surface** (Hooks, MCP, MCP Events webhooks, and user-created rules).

```mermaid
flowchart LR
  User["Desktop / Mobile UI"] <--> Web["agent-web Server"]
  Web <--> Hub["Unified Companions MCP Hub\n(OAuth 2.0 + RFC 9728)"]

  Hub -- "Blind Doorbell\n(0-token Warm-Wait <1s)" --> MuseHook["Meta Muse\nOfficial Hook + MCP"]
  MuseHook -- "Claim · Stream · Final" --> Hub

  Hub -- "Signed MCP Events\n(message.created / interaction)" --> Dots["OpenAI Dots\nOfficial MCP Client"]
  Dots -- "Receipts · Progress · Final" --> Hub

  Hub -- "Per-Channel Mail Trigger" --> Gemini["Google Gemini Web\nUser Rules + MCP"]
  Gemini -- "Parallel Topics · Receipts" --> Hub

  Web -. "Optional Live Review\n& Human Takeover" .-> Browser["cloud-browser-mcp\n(Official Tab)"]
```

### What makes the Three Companions Hub unique

| Companion | Official Transport & Wakeup Mechanism | Core Capabilities in `agent-web` |
| --- | --- | --- |
| **Meta Muse** | **Zero-Token Warm-Wait Blind Doorbell** ([`scripts/muse-hook/`](scripts/muse-hook/)). An outer official Hook long-polls an opaque doorbell URL (zero secrets, zero PII). After finishing a reply, the warm worker holds a long-poll (`codex-web-warm-wait.sh`) using **0 LLM calls and 0 tokens while waiting**, waking follow-up messages in **< 1 second** while reusing warm context. | Multi-topic long tasks, live step progress, streamed drafts, attachments, cold-wake cooldown dedup, and automatic fallback if a warm worker exits. |
| **OpenAI Dots** | **Official Signed MCP Events Webhooks**. Your authenticated MCP client subscribes to `message.created` and `interaction.responded` over verified HTTPS callbacks — no polling hacks or unofficial APIs. | Guided setup entry before binding, verified delivery receipts after binding, interactive decision cards, and full retained history even after disconnect. |
| **Google Gemini Web** | **Parallel Independent Channels + Mail Doorbell**. Bind multiple named, independent Gemini Web conversations — each with its own `channel_id` and user-created trigger rule — alongside an optional shared channel. | True parallel Gemini Web topics, per-channel cron/one-shot schedules routed strictly back to the originating topic, linked browser tabs, and approval cards. |

### Unified Turn Ownership, In-Thread Approvals & Live Takeover

- **Deterministic Turn Ownership**: One hub owns the queue and tags every claim, progress update, draft (`final: false`), approval card, and final reply (`final: true`) with `(companion, thread_id, turn_id)`. A late update from an earlier turn can never accidentally complete the next question.
- **In-Thread Tool Approval with 60-Second Single-Use Tickets**: Expand a pending tool request directly inside your conversation to inspect arguments and click one of the platform's exact native options. Every approval binds to `(session, companion, thread, turn, browser tab, button entity, content digest)` via an in-memory **60-second single-use ticket** re-verified before submission.
- **Opt-In Unattended Auto-Allow (`unattended_review`) + 1-Click Live Takeover**: Manual confirmation is the default, and when paired with [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp) you can explicitly enable **Unattended Auto-Allow (`unattended_review`)** per gateway in **Settings → Companions** so background/overnight companion runs automatically approve verified official platform tool-approval cards (preferring persistent/session allow when available) without stalling on popups. Account sign-in, 2FA, passkeys, CAPTCHA / Turnstile, payment prompts, and platform safety blocks always pause cleanly for 1-click live human takeover in the bound official tab.
- **Cross-Platform Cron & One-Shot Schedules**: Attach scheduled jobs to any coding thread or companion topic — e.g., a morning brief on Muse, a review reminder on Dots, and parallel research follow-ups on dedicated Gemini Web topics — each keeping independent delivery receipts.

> Deep dive: read the full English architecture, protocol, and compliance specification in **[`docs/THREE_COMPANIONS.md`](docs/THREE_COMPANIONS.md)** (and the Chinese lifecycle specification in [`docs/companion-turn-lifecycle.md`](docs/companion-turn-lifecycle.md)).

---

## Official-Interface Compliance & Security Boundaries

Integrating first-party AI companion platforms into a self-hosted workspace requires clear, verifiable technical boundaries. `agent-web` enforces the following rules in code:

1. **Zero Reverse-Engineered APIs & Zero Credential Extraction**  
   `agent-web` does not reverse-engineer private HTTP/WebSocket APIs, does not scrape hidden endpoints, and does not steal, inject, or export platform cookies or session tokens. Every companion operates strictly **BYOA (Bring Your Own Official Account)**.
2. **100% Official Platform Extension Surfaces**  
   - **Meta Muse** integrates via official Hook scripts + standard remote MCP.  
   - **OpenAI Dots** integrates via official MCP Events webhook subscriptions.  
   - **Google Gemini Web** integrates via trigger rules created explicitly by the user inside their own Gemini Web session + standard remote MCP.
3. **Strict OAuth 2.0 & RFC 9728 Isolation**  
   Web workspace login and remote MCP Bearer authentication are strictly separate. The [OAuth verifier](src/companions/oauth.mjs) validates issuer, active token status, expiry, explicit `allowed_subjects`, required `companions` scope, and exact resource audience (`/.well-known/oauth-protected-resource/companions/mcp`). Without a configured verifier, external MCP calls fail closed.
4. **Human-in-the-Loop by Default — Zero Auth or Anti-Bot Bypass**  
   Tool approvals default to manual confirmation. Even when a user explicitly opts into `unattended_review` for official platform tool cards, `agent-web` **never bypasses** account login, 2FA, passkeys, CAPTCHA / Turnstile challenges, payment confirmations, or platform safety blocks — those always remain manual on the official page.
5. **Opt-In Visibility & Zero Hidden Account Automation**  
   Leave companion state directories unset and all Three Companions UI stays completely hidden. `agent-web` never scans a user's Google task lists, never creates platform rules on the user's behalf, never reads unrelated browser tabs or third-party websites, and never wakes a sleeping browser for passive checks.

---

## Enable One or More Companions

Set only the state directories you want before starting the server. Leave all three unset for a clean coding-only sidebar. Creating these directories enables the UI entries only — it never signs into any external account.

```sh
umask 077
export CWEB_MUSE_STATE_DIR="$CWEB_STATE_DIR/muse"
export CWEB_DOTS_STATE_DIR="$CWEB_STATE_DIR/dots"
export CWEB_GEMINI_STATE_DIR="$CWEB_STATE_DIR/gemini"
mkdir -p "$CWEB_MUSE_STATE_DIR" "$CWEB_DOTS_STATE_DIR" "$CWEB_GEMINI_STATE_DIR"
```

1. Open **Settings → Companions** to view setup instructions for the enabled channels. A configured Dots entry remains available for guided binding until your MCP client subscribes.
2. Expose the remote MCP endpoint over HTTPS: set `CWEB_COMPANIONS_PUBLIC_MCP_URL` to `<your-https-origin>/companions/mcp`, publish `/.well-known/oauth-protected-resource/companions/mcp`, and point `CWEB_COMPANIONS_OAUTH_CONFIG` to an owner-readable (`0600`) JSON file outside the repository.
3. Connect your official client following the in-app guide, send a small test message, and verify pickup, progress, and final reply in the same topic. Protocol details live in [`src/companions/hub.mjs`](src/companions/hub.mjs) and [`src/companions/mcp.mjs`](src/companions/mcp.mjs).
4. Optionally bind one-shot or cron schedules to any companion topic.

**OAuth contract.** Set `public_url`, `metadata_url`, `issuer`, `introspection_endpoint`, `introspection_client_id`, `introspection_client_secret`, `allowed_subjects`, and `required_scope` (`companions`) in the external JSON file. The [Keycloak helper](scripts/provision-companions-oauth.py) provides a reference setup for compatible Keycloak realms.

| Channel | Additional Delivery Configuration |
| --- | --- |
| **Meta Muse** | Set `CWEB_MUSE_DOORBELL_ID` to a random URL-safe secret (16–128 chars). On the hook host, set `CWEB_DOORBELL_URL` to `https://<origin>/companions/doorbell/<id>` and deploy [`scripts/muse-hook/`](scripts/muse-hook/). Treat the full URL as a secret. |
| **OpenAI Dots** | Connect your authenticated MCP client and subscribe to `message.created` and `interaction.responded` with a reachable HTTPS callback. Verify binding status in the sidebar before dispatch. |
| **Google Gemini Web** | Set `CWEB_GEMINI_DOORBELL_TO`. Point `CWEB_GEMINI_SMTP_CONFIG_FILE` to a mode-`0600` JSON file (`host`, `port`, `user`, `pass`, `from`) for STARTTLS, or configure Resend via `CWEB_GEMINI_RESEND_KEY_FILE` and `CWEB_GEMINI_DOORBELL_FROM`. Copy per-topic rule templates directly from the Gemini topic manager. |

---

## Quick Start

Requires Node.js 24 and npm. For a Codex-backed workspace, install and sign in to the official Codex CLI as the OS account running the server.

```sh
git clone https://github.com/Shermanxwz/agent-web.git
cd agent-web
npm ci --ignore-scripts
umask 077
export CWEB_WORKSPACE="$HOME/projects"
export CWEB_STATE_DIR="$HOME/.local/state/agent-web"
export CWEB_TOKEN_FILE="$CWEB_STATE_DIR/web-token"
mkdir -p "$CWEB_WORKSPACE" "$CWEB_STATE_DIR"
if [ ! -s "$CWEB_TOKEN_FILE" ]; then
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' > "$CWEB_TOKEN_FILE"
fi
npm start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173) and sign in with the token from `$CWEB_TOKEN_FILE`. Set `CWEB_DISABLE_CODEX=1` to run without Codex CLI, or `CWEB_PORT=0` to bind an ephemeral port.

The server listens on loopback by default. For mobile or remote access, terminate TLS behind a trusted HTTPS reverse proxy, set `CWEB_PUBLIC_ORIGIN` to the exact origin, and pass through streaming responses. Keep tokens, CLI sessions, browser control endpoints, and provider credentials on the host. See [deployment examples](deploy/) and [`SECURITY.md`](SECURITY.md).

---

## Engines and Runtime

| Engine | Connection | Behavior |
| --- | --- | --- |
| **OpenAI Codex** | `CWEB_CODEX_BIN` over `stdio` by default, or `CWEB_CODEX_TRANSPORT=websocket` + `CWEB_CODEX_SERVER_URL` | Generates stable and experimental schema registries from the installed CLI and checks supported methods. Native threads remain in the official runtime. |
| **Google Antigravity** | Sign in with `agy`. Set `CWEB_AGY_BIN` for a custom path and `CWEB_AGY_ACP=1` for ACP. | Reuses warm sessions and streams thoughts, background tasks, tool results, and quota. |
| **DeepSeek Harness** | Install `dsh` or set `CWEB_DSH_BIN`. Add a provider under Models. | Uses the native runner for DeepSeek and configured provider routes. |
| **Custom & Colab GPU** | Any OpenAI- or Anthropic-compatible endpoint, or a managed Colab inference bridge. | Each account has a stable ID. Managed GPU routes verify the loaded model and actual context window before sending; a cold GPU preserves your draft intact. |

See [provider configuration](docs/HARNESS_DIRECT.md) and [GPU readiness](docs/COLAB_READINESS.md). Provider files stay outside Git (`CWEB_CUSTOM_PROVIDERS_FILE` overrides the default path).

---

## Ecosystem

```mermaid
flowchart LR
  UI["Desktop and mobile"] --> Web["agent-web"]
  Web --> Engines["Codex · Antigravity · Harness"]
  Web <--> Hub["Companions MCP hub"]
  Hub <--> Topics["Muse · Dots · Gemini Web"]
  Web --> Memory["MemoryBridge"]
  Memory --> GUI["Device-Bridge GUI"]
  Web --> Gateway["mcp-gateway"]
  Web --> Browser["cloud-browser-mcp"]
  Web --> Flow["google-flow-mcp"]
  Flow --> Browser
  Web --> Ultra["google-ultra-mcp"]
  Cleaner["Auto-Cleaner"] -. retention .-> Browser
```

Every integration is modular and opt-in. Unconfigured companion buttons, browser/Flow controls, memory routing, and optional billing cards remain hidden.

| Project | How it fits |
| --- | --- |
| [MemoryBridge](https://github.com/Shermanxwz/MemoryBridge) | Connect the MCP server for Qdrant-backed long-term memory and **Device-Bridge** multimodal desktop control (Windows & Linux screen inspection and GUI actions). Set `MEMORYBRIDGE_SPOOL_DIR` for local handoff; `CWEB_MEMORYBRIDGE_SUMMARY_ENV_FILE` enables the routing panel when present. |
| [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp) | Persistent Chrome with **0 MB idle sleep**, auto-wake, and live human takeover. Set `CWEB_CLOUD_BROWSER_URL` to the viewer; configure the local controller separately with `CWEB_CLOUD_BROWSER_ADMIN_URL`, `CWEB_CLOUD_BROWSER_ADMIN_TOKEN`, and `CWEB_CLOUD_BROWSER_CDP_URL`. |
| [mcp-gateway](https://github.com/Shermanxwz/mcp-gateway) | Zero-dependency universal multi-upstream MCP gateway bridging remote MCP servers, local tools, and REST APIs behind progressive tool search. |
| [google-flow-mcp](https://github.com/Shermanxwz/google-flow-mcp) | Set `CWEB_FLOW_MCP_URL` (e.g. `http://127.0.0.1:18940`) and `FLOW_OUTPUTS_DIR` for image/video generation, mask inpainting, credits, and inline previews. |
| [google-ultra-mcp](https://github.com/Shermanxwz/google-ultra-mcp) | Connect Google Cloud, Colab on-demand GPU inference, and NotebookLM. Set `CWEB_COLAB_INFER_CHANNEL_SECRET_FILE` to the shared mode-`0600` secret file (`http://127.0.0.1:18771/v1`). |
| [Auto-Cleaner](https://github.com/Shermanxwz/Auto-Cleaner) | Preview and schedule rule-based cleanup of host logs, temporary files, and browser caches with audit trails. |

**Usage and billing.** For Google monitoring, configure loopback `CWEB_GOOGLE_MONITOR_BASE_URL` along with `TOKEN_URL`, `CLIENT_ID`, `CLIENT_SECRET_FILE`, `RESOURCE`, and `SCOPE` (`google_ultra_monitor_read`, plus `google_ultra_monitor_power` only if GPU power controls are desired). DeepSeek and Vercel AI Gateway balance cards use eligible configured provider accounts and distinguish stale cache readings from fresh balances.

**Optional mail apps.** To match installed apps by connector ID, set `CWEB_GMAIL_CONNECTOR_ID`, `CWEB_OUTLOOK_EMAIL_CONNECTOR_ID`, or `CWEB_ICLOUD_MAIL_CONNECTOR_ID` using identifiers from your own account's app catalog. Leave unused IDs unset. Account authorization, tool visibility, and approval rules always apply.

---

## Everyday Work

- **Project Collections**: Group repositories by root directory while keeping ordinary conversations in isolated working directories. Review diffs, files, images, and tool output smoothly on both desktop and mobile.
- **Schedules**: Cron and one-shot jobs bound to any coding thread or companion topic, with run history and delivery receipts.
- **MCP Apps & Dynamic Tool Host**: Implements the `2026-01-26` MCP Apps host profile inside a double-iframe sandbox, plus reviewed JSON loading via `CWEB_DYNAMIC_TOOLS_FILE` when experimental support is enabled. See [host contracts](docs/HOSTS.md).
- **Web Push**: Opt-in notifications that jump straight to the matching conversation or pending approval, with foreground acks to reduce duplicates.

## Testing

```sh
npm run manifest:verify
npm run check
npm test
npm run test:sync
python3 -B -m unittest discover -s test/deploy
npx playwright-core install chromium
npm run test:e2e
```

Use `CWEB_CHROMIUM_PATH` to select an existing Chromium binary. [Plugin startup tests](test/e2e/plugins.test.mjs) verify both empty and companion-enabled UIs against local listeners. Companion-specific unit and E2E suites can also be run directly (see [`docs/THREE_COMPANIONS.md`](docs/THREE_COMPANIONS.md)). With the official Codex CLI installed, run `npm run seal:protocol` and `npm run audit:official`. Regenerate the tracked source inventory with `npm run manifest` after intentional edits.

## Project History

The [first commit](https://github.com/Shermanxwz/agent-web/commit/d0d4e0544f0785badae07faae0a77f9d97f9c63e) was recorded on **2026-08-24 at 21:23:14 UTC+8**. The initial 98 commits run through 2026-10-25 (62 calendar days earlier than the recorded start of DSH-GO). The standalone workspace release follows that history directly. Independent project under the [MIT license](LICENSE).

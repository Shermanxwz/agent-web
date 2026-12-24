# agent-web

[简体中文](README.zh-CN.md) · [Quick start](#quick-start) · [Three Companions](#three-companions) · [Ecosystem](#ecosystem) · [Testing](#testing)

**A self-hosted workspace for coding agents and conversations.** Open a project on a laptop, send a task to a local engine, then review the next tool request from your phone. The server keeps the thread, files, pending approvals and schedule together.

Use the official **OpenAI Codex App Server**, **Google Antigravity** over ACP, **DeepSeek Harness**, or custom OpenAI- and Anthropic-compatible providers. The optional **Three Companions** plugin brings **Meta Muse, OpenAI Dots and Google Gemini Web** into the same sidebar. Each can have its own topics, delivery channel and scheduled work.

## Quick start

Use Node.js 24 and npm. For a Codex-backed workspace, install and sign in to the official Codex CLI as the account that runs the server. Start with a directory you want the agent to work in.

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

Open [the local workspace](http://127.0.0.1:4173). Use the token from the file above in the login form. Set `CWEB_DISABLE_CODEX=1` before starting to use other engines without Codex. Setting `CWEB_PORT=0` selects an ephemeral port printed on startup.

The default listener is loopback. For remote use, configure a trusted HTTPS endpoint, set `CWEB_PUBLIC_ORIGIN` to its exact origin and pass through streaming responses. Keep the Web token, browser administrator endpoint, CLI sessions and provider credentials on the server. See [deployment examples](deploy/) and [security](SECURITY.md).

## Three Companions

One hub owns the queue. A companion receives a wake signal or signed event, claims work, sends progress, requests a decision if needed, then posts a final reply. The hub matches each update to its companion, thread and turn. A late update cannot complete the next question.

| Plugin | How it receives work | What you see |
| --- | --- | --- |
| **Meta Muse** | A small [hook](scripts/muse-hook/) waits for a doorbell sequence change, then the client pulls the pending message over MCP. | Topics, status updates, streamed drafts and final content with attachments. |
| **OpenAI Dots** | The connected client registers a verified webhook subscription for MCP Events. The hub can deliver a message or an interaction result. | A setup entry before binding, delivery receipts after binding and retained history after disconnect. |
| **Google Gemini Web** | A mail rule receives a wake signal. The browser conversation retrieves work over MCP. Independent rules can use separate channel IDs. | Named topics, channel status, linked browser tabs, approval cards and scheduled replies. |

### Enable one or more channels

Set only the state directories you want, before starting the Web process. Leave all three unset for a clean sidebar. The three directories below enable all entries. They do not sign in to an external account.

```sh
umask 077
export CWEB_MUSE_STATE_DIR="$CWEB_STATE_DIR/muse"
export CWEB_DOTS_STATE_DIR="$CWEB_STATE_DIR/dots"
export CWEB_GEMINI_STATE_DIR="$CWEB_STATE_DIR/gemini"
mkdir -p "$CWEB_MUSE_STATE_DIR" "$CWEB_DOTS_STATE_DIR" "$CWEB_GEMINI_STATE_DIR"
```

1. In **Settings → Companions**, open the desired channel. A configured Dots entry remains available for setup until a client subscribes.
2. To accept remote tools, set `CWEB_COMPANIONS_PUBLIC_MCP_URL` to your HTTPS origin plus `/companions/mcp`. Set `CWEB_COMPANIONS_OAUTH_CONFIG` to an owner-readable JSON file outside the checkout. Publish the matching `/.well-known/oauth-protected-resource/companions/mcp` endpoint. The Web login and MCP bearer authentication are separate.
3. Connect the client and use the instructions shown by the channel. Send a small test message. Check for pickup, progress and completion in the same topic. The [hub](src/companions/hub.mjs) and [tool schemas](src/companions/mcp.mjs) describe the exact exchange.
4. Attach a one-shot or cron schedule to an existing topic. A morning brief can go to Muse, a review reminder to Dots and a follow-up to an independent Gemini conversation. Jobs keep their own receipts and honor the selected thread.

**OAuth contract.** The [verifier](src/companions/oauth.mjs) checks the issuer, active status, expiry, subject, scope and exact resource audience. Set `public_url`, `metadata_url`, `issuer`, `introspection_endpoint`, `introspection_client_id`, `introspection_client_secret`, `allowed_subjects` and `required_scope` in the JSON file. Use an explicit subject list and the `companions` scope. Without a verifier the external tools reject calls. The [Keycloak helper](scripts/provision-companions-oauth.py) targets an existing compatible realm and container layout.

| Channel | Extra configuration for delivery |
| --- | --- |
| Muse | Set `CWEB_MUSE_DOORBELL_ID` to a random URL-safe value of 16–128 characters. On the hook host set `CWEB_DOORBELL_URL` to the HTTPS route `/companions/doorbell/<id>`. Treat the full URL as a secret. |
| Dots | Connect the authenticated MCP client and subscribe to `message.created` and `interaction.responded` with a reachable HTTPS callback. Check the binding before dispatch. |
| Gemini | Set `CWEB_GEMINI_DOORBELL_TO`. Point `CWEB_GEMINI_SMTP_CONFIG_FILE` at a restricted JSON file with `host`, `port`, `user`, `pass` and `from` for STARTTLS. Resend can be configured with `CWEB_GEMINI_RESEND_KEY_FILE` and `CWEB_GEMINI_DOORBELL_FROM`. Create the matching rule from the topic manager. |

### Review a tool call where it happens

Expand the request in the conversation to inspect its arguments and choose one of the original actions. **Auto-allow is opt-in** in the channel settings. With [Cloud Browser](https://github.com/Shermanxwz/cloud-browser-mcp) configured, open the linked tab to review the actual page. Take control for sign-in, verification or decisions that require a person. Return to the conversation when the page is ready. See [receipts, stopping and reconnects](docs/companion-turn-lifecycle.md).

## Engines and runtime

| Engine | Connection | Behavior |
| --- | --- | --- |
| OpenAI Codex | `CWEB_CODEX_BIN` and `stdio` by default, or `CWEB_CODEX_TRANSPORT=websocket` plus `CWEB_CODEX_SERVER_URL` | Generates stable and experimental schema registries from the installed CLI and checks supported methods. Native threads remain in the official runtime. |
| Google Antigravity | Sign in with `agy`. Set `CWEB_AGY_BIN` for a non-default path and `CWEB_AGY_ACP=1` for ACP. | Reuses sessions and shows intermediate work, background tasks, tool results and quota. |
| DeepSeek Harness | Install `dsh` or set `CWEB_DSH_BIN`. Add a provider under Models. | Uses the native runner for DeepSeek and configured provider routes. |
| Custom and Colab | Choose an OpenAI-compatible or Anthropic-compatible endpoint, or connect the managed inference bridge. | Each account has a stable ID. Managed GPU routes check the loaded model and actual context window before sending. A cold GPU leaves the draft intact. |

See [provider configuration](docs/HARNESS_DIRECT.md) and [GPU readiness](docs/COLAB_READINESS.md). Provider files stay outside Git. `CWEB_CUSTOM_PROVIDERS_FILE` overrides the default in the state directory.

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

Every integration can be added independently. In a fresh workspace, unconfigured companion buttons, browser and Flow controls, memory routing and optional billing cards stay hidden.

| Project | How it fits |
| --- | --- |
| [MemoryBridge](https://github.com/Shermanxwz/MemoryBridge) | Connect the MCP server for long-term recall and Device-Bridge. Select an enrolled device, inspect a window or accessibility tree, request a screenshot and verify the result of a GUI action. Set `MEMORYBRIDGE_SPOOL_DIR` to a provisioned queue for local handoff. `CWEB_MEMORYBRIDGE_SUMMARY_ENV_FILE` enables the routing panel when the file exists. |
| [cloud-browser-mcp](https://github.com/Shermanxwz/cloud-browser-mcp) | Set `CWEB_CLOUD_BROWSER_URL` to the viewer. For review and wake operations, configure the local controller separately with `CWEB_CLOUD_BROWSER_ADMIN_URL`, `CWEB_CLOUD_BROWSER_ADMIN_TOKEN` and `CWEB_CLOUD_BROWSER_CDP_URL`. |
| [mcp-gateway](https://github.com/Shermanxwz/mcp-gateway) | Register the gateway as a stdio or Streamable HTTP MCP server. Search one catalog and route calls to independent upstreams. |
| [google-flow-mcp](https://github.com/Shermanxwz/google-flow-mcp) | Set `CWEB_FLOW_MCP_URL` to the service base, for example `http://127.0.0.1:18940`. Set `FLOW_OUTPUTS_DIR` to the Flow workspace's `outputs` subdirectory. The workspace shows credits, project controls and inline previews. |
| [google-ultra-mcp](https://github.com/Shermanxwz/google-ultra-mcp) | Connect Colab inference, GPU state and Google Cloud billing. Set `CWEB_COLAB_INFER_CHANNEL_SECRET_FILE` to the same mode-0600 file as the local inference bridge. The managed base is `http://127.0.0.1:18771/v1`. |
| [Auto-Cleaner](https://github.com/Shermanxwz/Auto-Cleaner) | Apply selected retention jobs to temporary files, logs and browser caches on the host. Review dry-run results before enabling cleanup. |

**Usage and billing.** For Google monitoring, supply `CWEB_GOOGLE_MONITOR_BASE_URL` on loopback and the same prefix with `TOKEN_URL`, `CLIENT_ID`, `CLIENT_SECRET_FILE`, `RESOURCE` and `SCOPE`. Use `google_ultra_monitor_read` for read access. Add `google_ultra_monitor_power` only for GPU controls. DeepSeek and Vercel AI Gateway cards use eligible configured provider accounts. The panel distinguishes stale readings from fresh balances.

**Optional mail apps.** To match an installed app by its connector ID, set `CWEB_GMAIL_CONNECTOR_ID`, `CWEB_OUTLOOK_EMAIL_CONNECTOR_ID` or `CWEB_ICLOUD_MAIL_CONNECTOR_ID` in the server environment. Use the connector identifier shown by your account's app catalog. Leave unused IDs unset. Gmail also supports the existing catalog-name match. IDs select apps only. Account authorization, tool visibility and approval rules still apply.

## Everyday work

- **Project Collections** group projects by root. Ordinary conversations can use independent working directories. Review files, images, code blocks and tool output from desktop or mobile.
- **Schedules** support cron and one-shot runs, binding to a current thread or companion topic, run history and delivery receipts.
- **MCP Apps** implement the `2026-01-26` host profile with a double-iframe sandbox. **Dynamic Tool Host** loads a reviewed JSON file through `CWEB_DYNAMIC_TOOLS_FILE` when experimental support is enabled. See [host contracts](docs/HOSTS.md).
- **Web Push** is opt-in. Click a notification to return to the matching conversation or approval. Foreground acknowledgments reduce duplicate delivery.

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

Use `CWEB_CHROMIUM_PATH` to select a local browser binary. [Plugin startup tests](test/e2e/plugins.test.mjs) exercise both the empty and configured UI with local listeners. With the official CLI installed, run `npm run seal:protocol` and `npm run audit:official` for protocol checks. Regenerate the tracked source inventory with `npm run manifest` after intentional edits.

## Project history

The [first commit](https://github.com/Shermanxwz/agent-web/commit/d0d4e0544f0785badae07faae0a77f9d97f9c63e) was recorded on **2026-08-24 at 21:23:14 UTC+8**. The initial 98 commits run through 2026-10-25, which the maintainer also records as the start of DSH-GO. OWeb began 62 calendar days earlier. The standalone workspace release follows that history directly. This is an independent project. [MIT license](LICENSE).

import { isOpenTurn, turnRun } from './turn-state.mjs';
import { stoppedTurn, stopNotice } from './turn-control.mjs';
import { companionResultUrl } from './result-media.mjs';
import { readStoredAttachment } from './attachments.mjs';
import { SAFE_MEDIA_NAME, SAFE_THREAD_ID, threadForRead } from './constants.mjs';
import { deriveSubscriptionId } from './dots-store.mjs';
import { decodeWhsecSecret, deliverWebhookEvent, validateCallbackUrlSyntax, verifyWebhookCallback } from './webhook.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2025-06-18', '2025-03-26', '2024-11-05'];
const VALID_COMPANIONS = new Set(['dots', 'muse', 'gemini']);

export const SERVER_INSTRUCTIONS = [
  'Keep each reply bound to the exact turn_id. Pulling multiple messages does not answer them. Return one final per question, or explicitly list the other same-thread questions fully answered in covered_turn_ids on a combined final. Never repeat work that has already executed.',
  'For long tasks send meaningful milestones and, when a usable partial result exists, post the current user-facing draft with final:false before the final answer. Do not post private reasoning, secrets, filler or repeated heartbeats. Explicitly report genuine errors or a blocked operation with the concrete reason and completed work.',
  'Honor TURN_STOPPED and stop_requested on every call. Immediately stop the matching turn, including further external actions, and never retry or reroute a cancelled reply. Include the exact turn_id on all worker task updates.',
  'Codex Web Companions is the owner\'s unified real-time bidirectional workspace hub for OpenAI Dots (companion: "dots"), Meta Muse (companion: "muse"), and Google Gemini Web (companion: "gemini").',
  'Always preserve your companion namespace ("dots", "muse", or "gemini") — reactive turn_id/interaction_id values are automatically namespaced (turn_dots_* / turn_muse_*, int_dots_* / int_muse_*) for zero cross-talk, and you should pass companion explicitly on proactive alerts.',
  'OWeb can automatically handle verified tool approvals (preferring always/session allow before one-time allow across chats, workers, and standalone/scheduled pages) when the owner enables unattended review. Otherwise the owner can choose directly on the card. A hint is not proof of a prompt. Only direct the owner to the original site if the card lacks controls or requires a platform auth/verification handoff. Never resubmit an action just because its approval outcome is uncertain.',
  'OPENAI DOTS WORKFLOW (MCP Events push, companion: "dots"):',
  '1) FAST PATH (casual chat, direct answers, or single-step replies when has_attachments is false): call companion_post_reply IMMEDIATELY in one step (same thread_id and turn_id, final: true; optional followups/links) — skip companion_update_status and companion_read_thread to minimize latency.',
  '2) MULTI-STEP / ATTACHMENTS PATH: call companion_read_thread only when has_attachments is true or prior conversation history is genuinely needed (recent images and small text files are inlined; call companion_read_attachment for older/larger files or PDFs). For multi-step/long tasks (>8s), call companion_update_status for meaningful progress milestones, then finish with companion_post_reply (final: true). Before executing any external write/POST/sensitive tool call that may trigger a native ChatGPT/Dots approval prompt, call companion_update_status with approval_hint: true. Send a normal status update or final reply promptly when work resumes.',
  '3) PROACTIVE ALERTS: call companion_post_reply with companion: "dots", thread_id: "main", proactive: true, final: true, and a concise source tag without reusing a previous turn_id.',
  'META MUSE WORKFLOW (Blind-Doorbell Hook pull, companion: "muse"):',
  '1) When woken by the Doorbell Hook, call companion_check_pending ONCE — it returns pending owner messages, inline attachments, interaction responses, AND recent_context in one call while automatically marking Codex Web status as working.',
  '2) FAST PATH (pure-text chat/answers requiring NO external tool calls): call companion_post_reply IMMEDIATELY on your very next step (same thread_id and turn_id, final: true; optional media/links/followups) — skip companion_read_thread and companion_update_status. Do NOT append current timestamps unless explicitly asked.',
  '3) TOOL-USE / MULTI-STEP TASKS (whenever calling external tools such as email, browser, MCP, search, or shell, or taking >10s): call companion_update_status BEFORE starting your first external tool call to state what you are doing, and post concise milestone updates via companion_update_status (or companion_post_reply(final: false)) as you progress so the owner is never left staring at a silent spinner. Before executing any external write/POST/shell action that may trigger Meta Muse native permission approval, call companion_update_status with approval_hint: true. Bound external HTTP timeouts to 20s or less. Send a normal status update or final reply promptly when work resumes. For config/script edits, verify immediately and close with final: true without sleeping for the next cron cycle. Report any unrecoverable error or safety block via companion_update_status(state: "error") with a brief explanation.',
  '4) PROACTIVE ALERTS & QUOTA: call companion_post_reply with companion: "muse", thread_id: "main", proactive: true, final: true, and source. Whenever checking account quota via official `subscription-status status`, call companion_report_usage with measured percentages, reset ISO timestamp, and additional token balance.',
  '5) WARM-WAIT (zero-token instant follow-up): After companion_post_reply(final: true), inspect returned pending_count and doorbell_seq. If pending_count > 0, call companion_check_pending(companion: "muse") immediately. Otherwise, if your local codex-web-warm-wait.sh is installed, run it once with that doorbell_seq to stay warm (blocks via long-poll with 0 LLM tokens; wakes in <1s when NEW_MESSAGES prints, or exits cleanly on IDLE_TIMEOUT/TOTAL_CAP).',
  'GOOGLE GEMINI WORKFLOW (Zero-Inbox Email-Doorbell pull, companion: "gemini"):',
  '1) When woken by a [CWEB-GEMINI-DOORBELL] schedule (or working interactively in Gemini Web), call companion_check_pending with companion: "gemini" ONCE — it returns pending owner messages, inline attachments, interaction responses, and recent_context while marking Codex Web status as working.',
  '2) Execute autonomously, deliver the reply via companion_post_reply (companion: "gemini", same thread_id and turn_id, final: true; optional links/followups/media). Before external actions that can trigger a Gemini Web approval card, including read-only SSH, MemoryBridge credential_use or device access, call companion_update_status with approval_hint: true. Send a normal status update or final reply promptly when work resumes. Do NOT call native Gmail trash/delete (Gmail filter auto-archives wake beacons silently). Image attachments automatically include ocr_text fallback AND a 60s one-time temp_download_url (for native multimodal viewing via sandbox curl + view_file when pixel inspection is needed).',
  '3) HOT-STANDBY (instant <1s follow-up bridging 15m email cooldown): When running from an automated Gemini scheduled action, inspect hot_standby in the companion_post_reply(final: true) response. While hot_standby.should_standby is true, immediately call companion_check_pending(companion: "gemini", after_seq: hot_standby.next_after_seq, wait_seconds: hot_standby.recommended_wait_seconds, and thread_id and channel_id from hot_standby whenever present); if new messages return, process and reply via companion_post_reply(final: true), otherwise continue until hot_standby.should_standby is false, then output a 1-sentence summary and end the turn.',
  'Independent Gemini email rules use [CWEB-GM-<channel_id>]. Pass the exact channel_id on every poll. To register a new independent rule, choose a unique ch_<slug> and supply channel_name on its first poll. Never fall back to an unfiltered pull. Use only the returned thread_id and turn_id for that rule.',
  '4) PROACTIVE ALERTS: call companion_post_reply with companion: "gemini", thread_id: "main", proactive: true, final: true, and a concise source tag.',
  'CHECKPOINT STEER: Whenever companion_update_status or companion_post_reply(final: false) returns pending_steering[], immediately incorporate those owner mid-turn instructions before continuing.',
  'WORKER DELEGATION SAFETY: `companion_delegate_task` and `companion_get_task` are for orchestrator AI agents (Codex Web, Google Gemini, Antigravity, Codex) delegating work TO another companion ("dots", "muse", or "gemini"). NEVER delegate to your own companion namespace to avoid self-recursion.',
].join(' ');

export const EVENT_DEFINITIONS = [
  {
    name: 'message.created',
    description: 'Fired immediately when the owner sends a new message to OpenAI Dots from Codex Web. Filter optionally by thread_id or omit arguments to monitor all threads.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        companion: {
          type: 'string',
          enum: ['dots'],
          description: 'Optional companion channel (defaults to "dots").',
        },
        thread_id: {
          type: 'string',
          description: 'Optional thread ID to monitor (e.g. "main"). Omit to monitor all threads.',
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string' },
        thread_id: { type: 'string' },
        thread_title: { type: 'string' },
        message_id: { type: 'string' },
        turn_id: { type: 'string' },
        text: { type: 'string' },
        has_attachments: { type: 'boolean' },
        attachment_count: { type: 'integer' },
        created_at: { type: 'string' },
      },
      required: ['companion', 'thread_id', 'thread_title', 'message_id', 'turn_id', 'text', 'has_attachments', 'attachment_count', 'created_at'],
      additionalProperties: false,
    },
  },
  {
    name: 'interaction.responded',
    description: 'Fired immediately when the owner clicks an Approval, Action, or Takeover button on an interactive card in Codex Web.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        companion: {
          type: 'string',
          enum: ['dots'],
          description: 'Optional companion channel (defaults to "dots").',
        },
        thread_id: {
          type: 'string',
          description: 'Optional thread ID to monitor. Omit to monitor all threads.',
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string' },
        thread_id: { type: 'string' },
        interaction_id: { type: 'string' },
        turn_id: { type: 'string' },
        action_id: { type: 'string' },
        label: { type: 'string' },
        note: { type: 'string' },
        responded_at: { type: 'string' },
      },
      required: ['companion', 'thread_id', 'interaction_id', 'turn_id', 'action_id', 'label', 'note', 'responded_at'],
      additionalProperties: false,
    },
  },
];

export const TOOL_DEFINITIONS = [
  {
    name: 'companion_list',
    description: 'List registered Codex Web companions ("dots", "muse", "gemini"), their live connection status (Dots MCP Events subscriptions, Muse Blind-Doorbell Hook online state & real CLI quota, Gemini Email-Doorbell status), effective unattended_review setting, profiles, and active threads with unread/pending counts.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Optional companion filter. Omit to return all enabled companions.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'List Companions & Threads', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_check_pending',
    description: 'Fetch all pending owner messages (with inline image/text attachments), interaction responses, AND compact recent_context in ONE call while automatically marking Codex Web status as working (defaults to companion: "muse"). For direct replies, call companion_post_reply immediately next without calling companion_read_thread or companion_update_status.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['muse', 'gemini'], description: 'Pull companion channel (defaults to "muse"; pass "gemini" for Google Gemini Web App).' },
        after_seq: { type: 'integer', minimum: 0, description: 'Optional minimum doorbell sequence cursor.' },
        thread_id: { type: 'string', description: 'Optional thread ID filter.' },
        channel_id: { type: 'string', pattern: '^ch_[a-z0-9][a-z0-9_-]{0,39}$', description: 'Gemini independent rule ID. Use it on every pull, including standby. Only omit it for the legacy shared rule or Agent main.' },
        channel_name: { type: 'string', maxLength: 80, description: 'To register a new Gemini rule, supply its new channel_id and title without thread_id. The exact email tag is [CWEB-GM-<channel_id>]. Existing bindings cannot be reassigned.' },
        include_attachments: { type: 'boolean', description: 'Automatically inline recent image/text attachments (default true).' },
        include_context: { type: 'boolean', description: 'Include compact recent conversation context before pending turns to avoid extra companion_read_thread round-trips (default true).' },
        context_limit: { type: 'integer', minimum: 0, maximum: 12, description: 'Max recent context messages per affected thread (default 6).' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 55, description: 'Optional hot-standby long-poll duration in seconds (0..55, for companion "gemini") when no pending items are queued. Wakes in <1s when a new owner message arrives.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Check Pending Companion Messages', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_read_thread',
    description: 'Read recent conversation messages, attachments (auto-inlining recent raster images as MCP image blocks and small text/code files), and pending interactive cards in a companion thread.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Target companion ("dots", "muse", or "gemini"). Auto-inferred from caller session when omitted.' },
        thread_id: { type: 'string', description: 'Thread ID (defaults to "main").' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum messages to return (default 20).' },
        include_attachments: { type: 'boolean', description: 'Automatically inline recent image/text attachments (default true).' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Read Companion Thread', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_read_attachment',
    description: 'Read the full content of an uploaded attachment (MCP image block for raster images, UTF-8 text for code/logs/JSON/Markdown/PDF). Specify stored_name, message_id, or thread_id (auto-locates companion if omitted).',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Optional companion ("dots", "muse", or "gemini"). Auto-detected from stored_name/message_id/session when omitted.' },
        stored_name: { type: 'string', description: 'Exact stored_name from message.attachments.' },
        message_id: { type: 'string', description: 'Message ID containing the attachment.' },
        attachment_index: { type: 'integer', minimum: 0, maximum: 7, description: 'Zero-based attachment index on message_id (default 0).' },
        thread_id: { type: 'string', description: 'Optional thread ID fallback to read the latest attachment in that thread.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Read Companion Attachment', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_update_status',
    description: 'Push a live progress update before the first external tool and at key milestones on tasks that use tools or take over 8–10 seconds. Only skip for single-step text replies that need no tools. Use the exact turn_id for Dots, Muse or Gemini. When present, native_approval reports the latest website approval state, auto_submitted count and needs_owner. A closed card does not confirm the business result.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Target companion (auto-inferred from turn_id or caller session when omitted).' },
        thread_id: { type: 'string', description: 'Target thread ID (default "main").' },
        turn_id: { type: 'string', description: 'Exact turn_id from the triggering event or companion_check_pending.' },
        state: { type: 'string', enum: ['working', 'thinking', 'waiting_human', 'running', 'waiting_input', 'completed', 'done', 'error'], description: 'Live activity state.' },
        status: { type: 'string', enum: ['working', 'thinking', 'waiting_human', 'running', 'waiting_input', 'completed', 'done', 'error'], description: 'Alias for state.' },
        status_text: { type: 'string', description: 'Concise live status summary shown to the owner.' },
        phase: { type: 'string', description: 'Alias for status_text.' },
        step: { type: 'string', description: 'Optional progress step appended to the live step timeline.' },
        detail: { type: 'string', description: 'Alias for step.' },
        approval_id: { type: 'string', description: 'Optional stable ID for this approval. Reuse it on repeated status updates, change it for a distinct action.' },
        approval_url: { type: 'string', description: 'If known, the native task page URL for locating the approval card, without credentials or query tokens. Only used to locate an existing browser tab.' },
        approval_hint: { type: 'boolean', description: 'Set true before an action that may trigger a native approval on muse.ai, chatgpt.com or gemini.google.com. A hint cannot authorize the action. Send a normal status update or final reply promptly when work resumes.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Update Companion Live Progress', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_post_reply',
    description: 'Deliver a streaming draft (final: false), a final Markdown reply (final: true), or a standalone proactive alert/briefing (proactive: true) to the owner in Codex Web. Auto-routes by turn_id; always pass companion ("dots", "muse", or "gemini") for proactive pushes.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Target companion ("dots", "muse", or "gemini"). Auto-inferred from turn_id or caller session; required for stateless proactive alerts.' },
        thread_id: { type: 'string', description: 'Target thread ID (default "main").' },
        turn_id: { type: 'string', description: 'Exact turn_id for idempotent turn delivery; omit (or pass fresh unique ID) for proactive alerts.' },
        covered_turn_ids: { type: 'array', items: { type: 'string' }, maxItems: 12, uniqueItems: true,
          description: 'Other exact turn IDs fully answered by this combined final, only in the same chat. Omit for an ordinary reply.' },
        content: { type: 'string', description: 'Markdown response body. May be empty when sending media or links.' },
        final: { type: 'boolean', description: 'True for final answer or proactive alert (triggers mobile Web Push), false for live streaming draft (default true).' },
        proactive: { type: 'boolean', description: 'True for unprompted alerts, email/seller monitors, or scheduled briefings.' },
        source: { type: 'string', description: 'Optional short tag for proactive alerts (e.g. "Gmail", "Project", "巡检").' },
        source_label: { type: 'string', description: 'Alias for source.' },
        links: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              label: { type: 'string' },
              url: { type: 'string' },
            },
            required: ['url'],
            additionalProperties: false,
          },
          description: 'Optional reference links rendered as clean pills/cards. Accepted URLs: https://, http://, /api/flow/outputs/<filename>, or paths directly inside the configured Flow outputs directory.',
        },
        followups: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: { label: { type: 'string' }, prompt: { type: 'string' } },
                required: ['label'],
                additionalProperties: false,
              },
            ],
          },
          description: 'Optional 1-tap suggested next reply chips.',
        },
        media: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['image', 'video', 'file'] },
              url: { type: 'string' },
              caption: { type: 'string' },
              alt: { type: 'string' },
            },
            required: ['url'],
            additionalProperties: false,
          },
          description: 'Optional generated media previews rendered inline with download support. Accepted url formats: /api/flow/outputs/<filename> (preferred — use preview_url from flow_download_media), a file URL or absolute path directly inside the configured Flow outputs directory, or https:// URLs. Check rejected_media in the response before claiming media is attached.',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Post Reply or Proactive Alert', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_request_interaction',
    description: 'Send a native interactive card (Approval, Quick Choices, or Cloud Browser Takeover) to Codex Web and notify the owner via Web Push. Codex Web runs in Full Access autonomous mode by default: NEVER call this for routine dev/ops/git/config/restart tasks — proceed autonomously and reserve strictly for genuine human-only gates (login/2FA/CAPTCHA takeover or irreversible payment/deletion).',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Target companion (auto-inferred from turn_id or caller session when omitted).' },
        thread_id: { type: 'string', description: 'Target thread ID (default "main").' },
        turn_id: { type: 'string', description: 'Optional related turn_id.' },
        proactive: { type: 'boolean', description: 'True when requesting confirmation for a proactive alert.' },
        interaction_id: { type: 'string', description: 'Optional idempotent interaction ID.' },
        kind: { type: 'string', enum: ['approval', 'actions', 'choice', 'takeover', 'confirm'], description: 'Interactive card type (default "approval").' },
        title: { type: 'string', description: 'Short headline shown on the card and mobile push alert.' },
        prompt: { type: 'string', description: 'Detailed context or instructions for the owner.' },
        description: { type: 'string', description: 'Alias for prompt.' },
        url: { type: 'string', description: 'Optional HTTPS URL button (e.g. https://browser.example.com for Cloud Browser takeover).' },
        blocking: { type: 'boolean', description: 'Whether the agent is paused waiting for the owner (default true).' },
        buttons: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              style: { type: 'string', enum: ['primary', 'secondary', 'danger', 'default'] },
              tone: { type: 'string', enum: ['primary', 'secondary', 'danger', 'default'] },
            },
            required: ['label'],
            additionalProperties: false,
          },
          description: 'Action buttons presented to the owner.',
        },
        actions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              style: { type: 'string', enum: ['primary', 'secondary', 'danger', 'default'] },
              tone: { type: 'string', enum: ['primary', 'secondary', 'danger', 'default'] },
            },
            required: ['label'],
            additionalProperties: false,
          },
          description: 'Alias for buttons.',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { title: 'Request Owner Interaction', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_resolve_interaction',
    description: 'Mark an existing interactive card as resolved or expired (auto-locates companion from interaction_id).',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Optional companion override.' },
        interaction_id: { type: 'string', description: 'Interaction ID to resolve.' },
        status: { type: 'string', enum: ['resolved', 'expired'], description: 'Resolution status (default "resolved").' },
        note: { type: 'string', description: 'Optional resolution note.' },
      },
      required: ['interaction_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Resolve Interaction Card', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_update_profile',
    description: 'Update a companion\'s display name, @handle, subtitle, or live status note in Codex Web.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Target companion (auto-inferred from caller session when omitted).' },
        name: { type: 'string' },
        handle: { type: 'string' },
        subtitle: { type: 'string' },
        status_note: { type: 'string' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Update Companion Profile', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_report_usage',
    description: 'Report real account quota measured via official CLI (`subscription-status status`) so Codex Web Usage & Billing shows live remaining quota (defaults to companion: "muse").',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['muse'], description: 'Target companion (defaults to "muse").' },
        has_subscription: { type: 'boolean', description: 'Whether the account currently has an active paid subscription.' },
        plan_name: { type: 'string', description: 'Plan name e.g. "Free", "Power", "Maximum".' },
        weekly_used_percent: { type: 'number', minimum: 0, maximum: 100, description: 'Weekly quota used percentage (0-100).' },
        weekly_remaining_percent: { type: 'number', minimum: 0, maximum: 100, description: 'Weekly quota remaining percentage (0-100).' },
        weekly_resets_at: { type: 'string', description: 'ISO-8601 UTC reset timestamp e.g. "2026-12-07T15:53:00Z".' },
        additional_tokens_used_percent: { type: 'number', minimum: 0, maximum: 100, description: 'Additional token pack used percentage (0-100).' },
        additional_tokens_left: { type: 'string', description: 'Human-readable remaining extra token pack e.g. "31B".' },
        additional_tokens_expires: { type: 'string', description: 'Optional expiration note e.g. "never" or ISO date.' },
        measured_at: { type: 'string', description: 'ISO-8601 timestamp when `subscription-status` was measured.' },
        source: { type: 'string', description: 'Telemetry source label (default "subscription-status").' },
        note: { type: 'string', description: 'Optional brief note.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Report Companion Quota Usage', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'companion_delegate_task',
    description: 'FOR EXTERNAL AI ORCHESTRATORS ONLY (NEVER call if you are Dots or Muse). Delegate a task or question to OpenAI Dots ("dots") or Meta Muse ("muse"), trigger instant official MCP Event or Doorbell wakeup, deduplicate by task_id, and optionally wait in real time for the final reply. Defaults to thread_id="main".',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Required target companion: "dots" (OpenAI Dots) or "muse" (Meta Muse).' },
        prompt: { type: 'string', description: 'Clear task goal or question for the target companion.' },
        task_id: { type: 'string', description: 'Optional idempotency key to prevent duplicate task dispatch.' },
        thread_id: { type: 'string', description: 'Target thread ID (defaults to "main" so owner and agents share one timeline).' },
        sender: { type: 'string', description: 'Optional caller identity label e.g. "Codex Web / Antigravity".' },
        allowed_actions: { type: 'string', description: 'Optional explicit scope/permission boundary.' },
        expected_output: { type: 'string', description: 'Optional desired response format or evidence requirements.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 180, description: 'Seconds to wait for final reply before returning async status (default 90; set 0 for fire-and-forget).' },
      },
      required: ['companion', 'prompt'],
      additionalProperties: false,
    },
    annotations: { title: 'Delegate Task to Companion Worker', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'companion_get_task',
    description: 'FOR EXTERNAL AI ORCHESTRATORS ONLY (NEVER call if you are Dots or Muse). Read a task by turn_id or task_id. Optional native_approval reports website review state, auto_submitted count and needs_owner. Only a final reply completes a task. Do not repeat uncertain submissions.',
    inputSchema: {
      type: 'object',
      properties: {
        companion: { type: 'string', enum: ['dots', 'muse', 'gemini'], description: 'Optional companion filter (auto-detected from turn_id or task_id when omitted).' },
        turn_id: { type: 'string', description: 'turn_id returned by companion_delegate_task.' },
        task_id: { type: 'string', description: 'task_id passed to companion_delegate_task.' },
        thread_id: { type: 'string', description: 'Optional thread_id filter.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: 180, description: 'Seconds to wait for completion before returning current status (default 30).' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Get Companion Worker Task Result', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function rpcOk(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcErr(id, code, message, data = undefined) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

function toolError(error, message = '', extra = {}) {
  const payload = { ok: false, error, ...(message ? { message } : {}), ...extra };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function normalizeCompanion(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_COMPANIONS.has(s) ? s : null;
}

export function inferCallerHint({ origin = '', userAgent = '', clientName = '' } = {}) {
  const combined = `${clientName} ${userAgent}`.toLowerCase();
  const org = String(origin || '').trim().toLowerCase();
  // External orchestrators must never be pinned to a single companion.
  if (/(cweb[-_]?chatgpt|antigravity|codex-app-server|codex-cli|claude)/i.test(combined)) {
    return null;
  }
  if (
    org === 'https://muse.ai'
    || org === 'https://agent.meta.ai'
    || org === 'https://meta.ai'
    || org === 'https://platform.muse.ai'
    || /\b(muse|meta[-_ ]?ai)\b/i.test(combined)
  ) {
    return 'muse';
  }
  if (org === 'https://gemini.google.com') {
    return 'gemini';
  }
  if (
    org === 'https://chatgpt.com'
    || org === 'https://chat.openai.com'
    || /(openai[-_ ]?mcp|chatgpt|\bdots\b)/i.test(combined)
  ) {
    return 'dots';
  }
  return null;
}

function validateEventArgs(eventName, args) {
  if (args === undefined || args === null) return { ok: true, clean: {} };
  if (typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'Event arguments must be an object' };
  }
  const allowedKeys = new Set(['companion', 'thread_id']);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) return { ok: false, error: `Unknown argument "${key}" for ${eventName}` };
  }
  const clean = {};
  if (args.companion !== undefined && args.companion !== null && args.companion !== '') {
    const c = normalizeCompanion(args.companion);
    if (c !== 'dots') {
      return { ok: false, error: 'Webhook MCP Events subscriptions are supported for companion "dots" (Muse uses Blind-Doorbell Hook + companion_check_pending).' };
    }
    clean.companion = 'dots';
  }
  if (args.thread_id !== undefined && args.thread_id !== null && args.thread_id !== '') {
    if (typeof args.thread_id !== 'string' || !SAFE_THREAD_ID.test(args.thread_id)) {
      return { ok: false, error: 'Invalid thread_id filter' };
    }
    clean.thread_id = args.thread_id;
  }
  return { ok: true, clean };
}

async function attachThreadInlineMedia(store, rawMessages, { includeAttachments = true, includeImageOcr = false, suppressImperativeNotes = false, issueMediaUrl = null, maxImages = 4, maxImageTotalBytes = 2_200_000, maxTextFiles = 3, maxTextChars = 24_000 } = {}) {
  const messages = rawMessages.map((m) => ({
    ...m,
    ...(Array.isArray(m.attachments) ? { attachments: m.attachments.map((att) => ({ ...att })) } : {}),
  }));
  const inlineImages = [];
  if (includeAttachments) {
    let imageCount = 0;
    let imageTotalBytes = 0;
    let textCount = 0;
    for (let mi = messages.length - 1; mi >= 0; mi -= 1) {
      const msg = messages[mi];
      if (!Array.isArray(msg.attachments) || !msg.attachments.length) continue;
      for (let ai = 0; ai < msg.attachments.length; ai += 1) {
        const att = msg.attachments[ai];
        if (!att?.stored_name) continue;
        const loaded = await readStoredAttachment({
          mediaDir: store.mediaDir,
          attachment: att,
          maxTextChars,
          allowPdfExtract: false,
          includeImageOcr,
        });
        if (typeof issueMediaUrl === 'function') {
          const tempUrl = issueMediaUrl({
            storedName: att.stored_name,
            mime: loaded.mime || att.mime || 'application/octet-stream',
            name: loaded.name || att.name || att.stored_name,
          });
          if (tempUrl) {
            att.temp_download_url = tempUrl;
            att.temp_download_expires_in_sec = 60;
            att.temp_download_one_time = true;
          }
        }
        if (!loaded.ok) {
          att.inline_included = false;
          att.inline_error = loaded.error;
          continue;
        }
        if (loaded.kind === 'image') {
          if (imageCount < maxImages && (imageTotalBytes + loaded.bytes_sent) <= maxImageTotalBytes) {
            imageCount += 1;
            imageTotalBytes += loaded.bytes_sent;
            inlineImages.push({
              msgIndex: mi,
              attIndex: ai,
              messageId: msg.id,
              name: loaded.name,
              storedName: loaded.stored_name,
              mimeType: loaded.mime,
              data: loaded.data,
              resized: loaded.resized,
              attRef: att,
            });
            att.inline_included = true;
            att.inline_mime = loaded.mime;
            if (loaded.resized) att.inline_resized = true;
            if (loaded.ocr_text) att.ocr_text = loaded.ocr_text;
            if (loaded.ocr_truncated) att.ocr_truncated = true;
          } else {
            att.inline_included = false;
            if (loaded.ocr_text) att.ocr_text = loaded.ocr_text;
            if (loaded.ocr_truncated) att.ocr_truncated = true;
            if (suppressImperativeNotes) att.inline_omitted_reason = 'budget';
            else att.note = 'Image omitted from thread summary budget; call companion_read_attachment with stored_name to view it.';
          }
        } else if (loaded.kind === 'text') {
          if (textCount < maxTextFiles) {
            textCount += 1;
            att.inline_included = true;
            att.text_content = loaded.text;
            if (loaded.truncated) {
              att.text_truncated = true;
              if (!suppressImperativeNotes) {
                att.note = 'Text truncated inline; call companion_read_attachment with stored_name for full content.';
              }
            }
          } else {
            att.inline_included = false;
            if (suppressImperativeNotes) att.inline_omitted_reason = 'budget';
            else att.note = 'Call companion_read_attachment with stored_name to read full text.';
          }
        } else {
          att.inline_included = false;
          if (suppressImperativeNotes) att.inline_omitted_reason = 'binary';
          else att.note = loaded.note || 'Call companion_read_attachment with stored_name to inspect.';
        }
      }
    }
  }
  inlineImages.sort((x, y) => (x.msgIndex - y.msgIndex) || (x.attIndex - y.attIndex));
  inlineImages.forEach((img, idx) => {
    img.attRef.inline_image_number = idx + 1;
  });
  return { messages, inlineImages };
}

export function createUnifiedMcpHandler({
  reviewHistory = null,
  unattendedReview = () => false,
  dotsStore = null,
  museStore = null,
  emitDotsEvent = () => {},
  onDotsEvent = null,
  emitMuseEvent = () => {},
  onMuseEvent = null,
  dispatchMuseMessage = null,
  getMuseDoorbellStatus = () => ({ online: false, activeWaiters: 0, lastPollAt: null }),
  recordMuseActivity = null,
  geminiStore = null,
  emitGeminiEvent = () => {},
  onGeminiEvent = null,
  dispatchGeminiMessage = null,
  getGeminiDoorbellStatus = () => ({ configured: false, online: false, lastSentAt: null, lastPullAt: null }),
  recordGeminiPull = null,
  waitGeminiStandby = null,
  getGeminiStandbyAdvice = null,
  recordGeminiStandbyWork = null,
  issueGeminiMediaUrl = null,
  onGeminiChannelsChanged = null,
  consumeSteeringNotes = null,
  webhookTransport = undefined,
  retryDelaysMs = undefined,
}) {
  const sessionHints = new Map();

  function rememberSessionHint(sessionId, hint) {
    if (!sessionId || !hint) return;
    sessionHints.set(sessionId, hint);
    if (sessionHints.size > 256) {
      const oldest = sessionHints.keys().next().value;
      if (oldest) sessionHints.delete(oldest);
    }
  }

  function getStore(companion) {
    if (companion === 'dots') return dotsStore;
    if (companion === 'muse') return museStore;
    if (companion === 'gemini') return geminiStore;
    return null;
  }

  function detectIdOwner({ turnId = '', messageId = '', interactionId = '', storedName = '', taskId = '' } = {}) {
    const cleanTurn = String(turnId || '').trim();
    const cleanMsg = String(messageId || '').trim();
    const cleanInt = String(interactionId || '').trim();
    const cleanStored = String(storedName || '').trim();
    const cleanTask = String(taskId || '').trim();

    // 1. Deterministic prefix match
    for (const val of [cleanTurn, cleanMsg, cleanInt]) {
      if (!val) continue;
      if (/^(?:turn|msg|int|proactive)_dots_/.test(val) || val.startsWith('dots_')) return 'dots';
      if (/^(?:turn|msg|int|proactive)_muse_/.test(val) || val.startsWith('muse_')) return 'muse';
      if (/^(?:turn|msg|int|proactive)_gemini_/.test(val) || val.startsWith('gemini_')) return 'gemini';
    }

    // 2. Store lookup for legacy / arbitrary IDs
    const matches = new Set();
    const checkStore = (name, st) => {
      if (!st) return;
      if (cleanInt && st.state.interactions.some((i) => i.id === cleanInt)) matches.add(name);
      if (cleanMsg && st.state.messages.some((m) => m.id === cleanMsg)) matches.add(name);
      if (cleanTurn) {
        if (
          st.state.messages.some((m) => m.turn_id === cleanTurn)
          || Object.values(st.state.runs || {}).some((r) => r?.turn_id === cleanTurn)
          || st.state.interactions.some((i) => i.turn_id === cleanTurn)
        ) {
          matches.add(name);
        }
      }
      if (cleanTask && st.findUserMessageByTaskId?.(cleanTask)) matches.add(name);
      if (cleanStored && st.state.messages.some((m) => (m.attachments || []).some((a) => a?.stored_name === cleanStored))) {
        matches.add(name);
      }
    };
    checkStore('dots', dotsStore);
    checkStore('muse', museStore);
    checkStore('gemini', geminiStore);
    if (matches.size === 1) return [...matches][0];
    return null;
  }

  function applyDeliveredSteering(storeRef, runObj, notes, emitFn, { statusEventType = '', appendStep = true } = {}) {
    if (!Array.isArray(notes) || !notes.length) return;
    const now = new Date().toISOString();
    const targetTurnId = String(runObj?.turn_id || '').trim();
    const turnIds = new Set(Array.isArray(runObj?.steered_turn_ids) ? runObj.steered_turn_ids : []);
    const updatedMsgs = [];
    for (const note of notes) {
      if (note?.turn_id && note.turn_id !== targetTurnId) turnIds.add(note.turn_id);
      const u = storeRef?.state?.messages?.find((m) => m.role === 'user'
        && ((note?.message_id && m.id === note.message_id) || (note?.turn_id && m.turn_id === note.turn_id)));
      if (u) {
        u.steering_synced_at = now;
        if (targetTurnId && u.turn_id !== targetTurnId) u.steered_into_turn_id = targetTurnId;
        u.updated_at = now;
        updatedMsgs.push(u);
      }
    }
    if (runObj) {
      if (appendStep) {
        runObj.steps = [...(runObj.steps || []).slice(-19), { text: '已向智能体同步中途转向指令', at: now }];
        runObj.updated_at = now;
      }
      if (turnIds.size) runObj.steered_turn_ids = [...turnIds];
    }
    void storeRef?.save?.();
    if (typeof emitFn === 'function') {
      for (const u of updatedMsgs) {
        emitFn({ type: 'user_message', threadId: u.thread_id, message: u, run: runObj || null });
      }
      if (statusEventType && runObj) {
        emitFn({ type: statusEventType, threadId: runObj.thread_id, run: runObj });
      }
    }
  }

  function findTurnOwnerThread(store, turnId) {
    const cleanTurn = String(turnId || '').trim();
    if (!store || !cleanTurn) return null;
    for (let i = (store.state.messages || []).length - 1; i >= 0; i -= 1) {
      const m = store.state.messages[i];
      if (m?.role === 'user' && m.turn_id === cleanTurn && m.thread_id) return m.thread_id;
    }
    for (const [tid, run] of Object.entries(store.state.runs || {})) {
      if (run?.turn_id === cleanTurn) return run.thread_id || tid;
    }
    return null;
  }

  function resolveBoundThreadId(store, { requestedThreadId = '', turnId = '', proactive = false } = {}) {
    const req = String(requestedThreadId || '').trim();
    const cleanReq = req && SAFE_THREAD_ID.test(req) ? req : '';
    if (!proactive && !turnId && store?.state.messages.filter(m => m.thread_id === (cleanReq || 'main')
      && m.role === 'user' && isOpenTurn(m)).length > 1) {
      return { ok: false, error: 'TURN_ID_REQUIRED', message: 'Multiple open turns. Include the exact turn_id.' };
    }
    const owner = turnId && store?.state.messages.find(m => m.role === 'user' && m.turn_id === String(turnId).trim());
    if (owner?.turn_status === 'steered') {
      return { ok: false, error: 'TURN_ID_REQUIRED', message: 'Use the original turn_id for a mid-turn direction.' };
    }
    if (stoppedTurn(owner)) return { ok: false, error: 'TURN_STOPPED', message: 'Turn stopped by owner or timeout.', stop: stopNotice(owner) };
    if (proactive && owner) return { ok: false, error: 'TURN_IN_USE', message: 'Proactive notices must not reuse an owner turn_id.' };
    if (!proactive && !turnId && store?.state.messages.some(m => m.thread_id === (cleanReq || 'main') && stoppedTurn(m))) {
      return { ok: false, error: 'TURN_ID_REQUIRED', message: 'Include the exact turn_id after a previous interruption.' };
    }
    if (cleanReq.startsWith('cweb_') && !owner) {
      return { ok: false, error: 'TURN_ID_REQUIRED', message: 'Use the exact active turn_id for a worker task.' };
    }
    const ownerTid = (!proactive && turnId) ? findTurnOwnerThread(store, turnId) : null;
    if (ownerTid) {
      if (cleanReq && cleanReq !== ownerTid) {
        return {
          ok: false,
          error: 'THREAD_TURN_MISMATCH',
          message: `turn_id "${turnId}" belongs to thread "${ownerTid}", not "${cleanReq}". Cross-thread updates are blocked.`,
        };
      }
      return { ok: true, threadId: ownerTid };
    }
    return { ok: true, threadId: cleanReq || 'main' };
  }

  function resolveCompanion({ explicit = null, ids = {}, defaultCompanion = null, context = {} } = {}) {
    const explicitNorm = explicit ? normalizeCompanion(explicit) : null;
    if (explicit && !explicitNorm) {
      return { ok: false, error: 'INVALID_COMPANION', message: `Unsupported companion "${explicit}". Expected "dots", "muse", or "gemini".` };
    }
    const idOwner = detectIdOwner(ids);
    if (explicitNorm && idOwner && explicitNorm !== idOwner) {
      return {
        ok: false,
        error: 'COMPANION_MISMATCH',
        message: `Provided ID belongs to companion "${idOwner}", not "${explicitNorm}".`,
      };
    }
    const sessionHint = context.sessionId ? sessionHints.get(context.sessionId) || null : null;
    const callerHint = context.callerHint || sessionHint || null;
    const resolved = explicitNorm || idOwner || callerHint || defaultCompanion || null;
    if (!resolved) {
      return {
        ok: false,
        error: 'COMPANION_REQUIRED',
        message: 'Specify companion: "dots", "muse", or "gemini" (or provide a namespaced turn_id/interaction_id).',
      };
    }
    if (!getStore(resolved)) {
      return {
        ok: false,
        error: 'COMPANION_DISABLED',
        message: `Companion "${resolved}" is not enabled on this host.`,
      };
    }
    return { ok: true, companion: resolved };
  }

  function subscriptionMatchesThread(sub, threadId) {
    const filterTid = sub?.arguments?.thread_id;
    if (!filterTid) return true;
    return filterTid === threadId;
  }

  function summarizeDotsSubscriptions() {
    if (!dotsStore) return { activeCount: 0, bound: false, events: [], items: [] };
    const active = dotsStore.listActiveSubscriptions();
    return {
      activeCount: active.length,
      bound: active.some(s => s.name === 'message.created'),
      revision: dotsStore.subscriptionRevision(),
      events: [...new Set(active.map((x) => x.name))],
      items: active.map((x) => ({
        id: x.id,
        name: x.name,
        threadId: x.arguments?.thread_id || '*',
        refreshBefore: x.refresh_before,
        lastDeliveredAt: x.last_delivered_at,
        lastStatus: x.last_status,
        failureCount: x.failure_count || 0,
      })),
    };
  }

  async function dispatchDotsEvent(eventName, threadId, data) {
    if (!dotsStore) {
      return { eventId: null, status: 'no_subscription', deliveredCount: 0, failedCount: 0, lastError: 'dots_disabled' };
    }
    const shouldStop = () => !dotsStore.state.threads.some(t => t.id === (threadId || 'main'))
      || (eventName === 'message.created' && stoppedTurn(dotsStore.getMessageById(data.message_id)));
    if (shouldStop()) return { eventId: null, status: 'cancelled', deliveredCount: 0, failedCount: 0, lastError: null };
    const payloadData = { companion: 'dots', ...data };
    const envelope = dotsStore.recordEvent({ name: eventName, threadId, data: payloadData });
    const subs = dotsStore.listActiveSubscriptions(eventName, (s) => subscriptionMatchesThread(s, threadId));
    if (!subs.length) {
      return { eventId: envelope.eventId, status: 'no_subscription', deliveredCount: 0, failedCount: 0, lastError: null };
    }
    let deliveredCount = 0;
    let failedCount = 0;
    let lastError = null;
    await Promise.all(subs.map(async (sub) => {
      const removed = () => !dotsStore.state.subscriptions.includes(sub);
      const outcome = await deliverWebhookEvent({
        subscription: sub,
        event: envelope,
        shouldStop: () => shouldStop() || removed(),
        ...(webhookTransport ? { transport: webhookTransport } : {}),
        ...(retryDelaysMs ? { retryDelaysMs } : {}),
      });
      if (outcome.cancelled || removed()) return;
      dotsStore.recordDeliveryOutcome(sub.id, outcome);
      if (outcome.accepted) {
        deliveredCount += 1;
      } else {
        failedCount += 1;
        lastError = outcome.error || `HTTP ${outcome.status}`;
        if (outcome.gone) {
          dotsStore.removeSubscriptionById(sub.id);
          emitDotsEvent({ type: 'subscription', subscriptions: summarizeDotsSubscriptions() });
        }
      }
    }));
    const status = shouldStop() ? 'cancelled' : deliveredCount > 0 ? 'delivered' : 'failed';
    emitDotsEvent({ type: 'delivery', eventName, threadId, eventId: envelope.eventId, status, deliveredCount, failedCount, lastError });
    return { eventId: envelope.eventId, status, deliveredCount, failedCount, lastError };
  }

  function reviewFields(companion, run) {
    const approval = run?.turn_id && reviewHistory?.read(companion, run);
    return approval ? { native_approval: approval } : {};
  }

  function waitForTask({ companion, turnId = '', taskId = '', threadId = '', waitSeconds = 0 }) {
    const store = getStore(companion);
    if (!store) return Promise.resolve({ found: false, companion, status: 'not_found' });
    const onEv = companion === 'dots' ? onDotsEvent : (companion === 'gemini' ? onGeminiEvent : onMuseEvent);
    const terminalStatuses = companion === 'dots'
      ? ['completed', 'needs_approval', 'no_subscription', 'blocked']
      : (companion === 'gemini' ? ['completed', 'needs_approval', 'blocked'] : ['completed', 'needs_approval', 'failed']);

    terminalStatuses.push('interrupted', 'timed_out', 'failed', 'unconfirmed');
    const snapshot = ids => {
      const task = { companion, ...store.getTaskSnapshot(ids) };
      if (task.found) Object.assign(task, reviewFields(companion, task));
      if (task.native_approval && terminalStatuses.includes(task.status)) task.native_approval.needs_owner = false;
      return task;
    };
    const initial = snapshot({ turnId, taskId, threadId });
    const clampedSec = Math.max(0, Math.min(180, Number(waitSeconds) || 0));
    if (!initial.found || terminalStatuses.includes(initial.status) || initial.native_approval?.needs_owner
        || clampedSec <= 0 || typeof onEv !== 'function') {
      return Promise.resolve(initial);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let unsub = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (unsub) unsub();
        resolve(snapshot({ turnId: initial.turn_id, taskId: initial.task_id || taskId, threadId: initial.thread_id }));
      };
      unsub = onEv((ev) => {
        if (!ev || ev.threadId !== initial.thread_id) return;
        if (ev.type === 'review_status' && ev.turnId === initial.turn_id && ev.native_approval?.needs_owner) return finish();
        if (['turn_stopped', 'turn_expired'].includes(ev.type) && ev.message?.turn_id === initial.turn_id) return finish();
        if (ev.message?.covered_turn_ids?.includes(initial.turn_id)) return finish();
        if (ev.run?.turn_id === initial.turn_id && ev.run.state === 'error') return finish();
        if (companion === 'dots' || companion === 'gemini') {
          if (ev.type === 'reply' && ev.final && ev.message?.turn_id === initial.turn_id) finish();
          else if (ev.type === 'interaction' && (!ev.interaction?.turn_id || ev.interaction.turn_id === initial.turn_id)) finish();
        } else {
          if (ev.type === 'assistant_message' && ev.message?.turn_id === initial.turn_id && ev.message?.final !== false) finish();
          else if (ev.type === 'run_updated' && ev.run?.turn_id === initial.turn_id && ev.run.status === 'error') finish();
          else if (ev.type === 'interaction_created' && (!ev.interaction?.turn_id || ev.interaction.turn_id === initial.turn_id)) finish();
        }
      });
      timer = setTimeout(finish, clampedSec * 1000);
      timer.unref?.();
      const recheck = snapshot({ turnId: initial.turn_id, taskId: initial.task_id || taskId, threadId: initial.thread_id });
      if (terminalStatuses.includes(recheck.status) || recheck.native_approval?.needs_owner) finish();
    });
  }

  function buildCompanionOverview(name) {
    const unattended_review = unattendedReview() === true;
    if (name === 'dots' && dotsStore) {
      const subs = summarizeDotsSubscriptions();
      return {
        companion: 'dots',
        protocol: 'mcp_events',
        unattended_review,
        online: subs.activeCount > 0,
        profile: dotsStore.getProfile(),
        subscriptions: subs,
        threads: dotsStore.listThreads(),
        pending_interactions: dotsStore.getInteractions(null, { onlyPending: true }).length,
      };
    }
    if (name === 'gemini' && geminiStore) {
      const doorbell = getGeminiDoorbellStatus();
      return {
        companion: 'gemini',
        protocol: 'email_doorbell',
        unattended_review,
        online: doorbell?.online ?? Boolean(doorbell?.configured && !doorbell?.lastError),
        profile: geminiStore.getProfile(),
        doorbell,
        doorbell_seq: geminiStore.getDoorbellSeq(),
        pending_count: geminiStore.countPending(),
        threads: geminiStore.listThreads(),
        pending_interactions: geminiStore.getInteractions(null, { onlyPending: true }).length,
      };
    }
    if (name === 'muse' && museStore) {
      const doorbell = getMuseDoorbellStatus();
      return {
        companion: 'muse',
        protocol: 'doorbell_hook',
        unattended_review,
        online: Boolean(doorbell?.online),
        profile: museStore.getProfile(),
        doorbell,
        doorbell_seq: museStore.getDoorbellSeq(),
        pending_count: museStore.countPending(),
        usage: museStore.getUsage(),
        threads: museStore.listThreads(),
        pending_interactions: museStore.getInteractions(null, { onlyPending: true }).length,
      };
    }
    return null;
  }

  async function handleToolCall(name, args = {}, context = {}) {
    // Ownership checks and the stores already trim turn IDs. Use the same
    // identity for checkpoint delivery and the pending-direction final guard.
    const a = args && typeof args === 'object' ? { ...args } : {};
    if (typeof a.turn_id === 'string') a.turn_id = a.turn_id.trim();

    // 1. companion_list
    if (name === 'companion_list') {
      if (a.companion) {
        const c = normalizeCompanion(a.companion);
        if (!c) return toolError('INVALID_COMPANION', `Unsupported companion "${a.companion}"`);
        const info = buildCompanionOverview(c);
        if (!info) return toolError('COMPANION_DISABLED', `Companion "${c}" is not enabled.`);
        return {
          content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
          structuredContent: info,
        };
      }
      const companions = {};
      if (dotsStore) companions.dots = buildCompanionOverview('dots');
      if (museStore) companions.muse = buildCompanionOverview('muse');
      if (geminiStore) companions.gemini = buildCompanionOverview('gemini');
      const payload = { companions };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    // 2. companion_check_pending (pull mode — defaults to Muse)
    if (name === 'companion_check_pending') {
      const res = resolveCompanion({ explicit: a.companion, defaultCompanion: 'muse', context });
      if (!res.ok) return toolError(res.error, res.message);
      if (res.companion !== 'muse' && res.companion !== 'gemini') {
        return toolError('UNSUPPORTED_FOR_COMPANION', 'companion_check_pending is for pull companions ("muse" or "gemini"); OpenAI Dots receives push events via MCP Events.');
      }
      const pullComp = res.companion;
      const pullStore = pullComp === 'gemini' ? geminiStore : museStore;
      rememberSessionHint(context.sessionId, pullComp);
      let threadId = a.thread_id && SAFE_THREAD_ID.test(String(a.thread_id)) ? String(a.thread_id) : null;
      let geminiLane = 'scheduled';
      if (pullComp === 'gemini') {
        let route;
        try { route = geminiStore.channels.resolvePull(a); }
        catch (error) { return toolError(error.code || 'INVALID_CHANNEL', 'Check the Gemini channel_id and thread_id.'); }
        geminiLane = route.lane;
        threadId = route.threadId;
        if (a.channel_id && geminiStore.writeFailed) void geminiStore.save();
        if (a.channel_id) {
          try { await geminiStore.flush({ verify: true }); }
          catch { return toolError('STATE_WRITE_FAILED', 'Channel registration could not be saved.'); }
          if (geminiStore.channels.forThread(threadId).id !== geminiLane) return toolError('CHANNEL_CHANGED');
          if (route.changed) onGeminiChannelsChanged?.();
        }
      } else if (a.channel_id !== undefined || a.channel_name !== undefined) {
        return toolError('INVALID_CHANNEL', 'Only Gemini supports channel_id.');
      }
      const standbyThreadArg = threadId || '';
      const afterSeq = Number(a.after_seq) || 0;
      const isManualPeek = a.wait_seconds !== undefined && Number(a.wait_seconds) === 0 && afterSeq === 0;
      let geminiPullMeta = null;
      if (pullComp === 'gemini' && typeof recordGeminiPull === 'function') {
        geminiPullMeta = recordGeminiPull({ afterSeq, manualPeek: isManualPeek, threadId, lane: geminiLane }) || null;
      } else if (pullComp === 'muse' && typeof recordMuseActivity === 'function') {
        recordMuseActivity();
      }
      const includeAtt = a.include_attachments !== false;
      const includeContext = a.include_context !== false;
      const contextLimit = Math.max(0, Math.min(12, a.context_limit === undefined ? 6 : (Number(a.context_limit) || 0)));
      let pending = pullStore.getPendingItems({
        afterSeq,
        threadId,
        markPickedUp: true,
        ...(pullComp === 'gemini' ? {
          lane: geminiLane,
          consumeColdEmailWake: !geminiPullMeta?.wasWarmBeforePull && !isManualPeek,
          manualPeek: isManualPeek,
        } : {}),
      });
      let hasWork = pending.messages.length > 0 || pending.interaction_responses.length > 0;
      let standbyPolled = false;
      if (!hasWork && pullComp === 'gemini' && typeof waitGeminiStandby === 'function') {
        let waitSec = 0;
        if (a.wait_seconds !== undefined) {
          waitSec = Math.max(0, Math.min(55, Number(a.wait_seconds) || 0));
        } else if (afterSeq > 0 && typeof getGeminiStandbyAdvice === 'function') {
          const pre = getGeminiStandbyAdvice(standbyThreadArg, { lane: geminiLane });
          if (pre?.should_standby) waitSec = Math.max(0, Math.min(55, Number(pre.recommended_wait_seconds) || 0));
        }
        if (waitSec > 0) {
          standbyPolled = true;
          await waitGeminiStandby({ waitSec, threadId: standbyThreadArg, lane: geminiLane, signal: context?.signal });
          if (geminiStore.channels.forThread(threadId).id !== geminiLane) {
            return toolError('CHANNEL_CHANGED', 'The Gemini channel changed during standby. End this poll.');
          }
          pending = pullStore.getPendingItems({
            afterSeq,
            threadId,
            markPickedUp: true,
            lane: geminiLane,
          });
          hasWork = pending.messages.length > 0 || pending.interaction_responses.length > 0;
        }
      }
      if (hasWork) {
        if (pullComp === 'gemini' && typeof recordGeminiStandbyWork === 'function') {
          recordGeminiStandbyWork(threadId || pending.messages[0]?.thread_id || '', { lane: geminiLane });
        }
        if (typeof consumeSteeringNotes === 'function') {
          const pickedThreads = new Set(pending.messages.map((m) => m.thread_id || 'main'));
          for (const tid of pickedThreads) consumeSteeringNotes(pullComp, tid);
        }
        for (const msg of pending.messages) {
          if (pullComp === 'gemini') {
            const run = geminiStore.state.runs[msg.thread_id] || null;
            emitGeminiEvent({
              type: 'message_updated',
              threadId: msg.thread_id,
              message: msg,
              run,
            });
            emitGeminiEvent({
              type: 'status',
              threadId: msg.thread_id,
              run: turnRun(geminiStore.state, msg.thread_id, msg.turn_id),
            });
          } else {
            emitMuseEvent({ type: 'message_updated', threadId: msg.thread_id, message: msg,
              run: museStore.state.runs[msg.thread_id] || null });
            emitMuseEvent({
              type: 'run_updated',
              threadId: msg.thread_id,
              run: turnRun(museStore.state, msg.thread_id, msg.turn_id),
            });
          }
        }
      }
      let { messages, inlineImages } = await attachThreadInlineMedia(pullStore, pending.messages, {
        includeAttachments: includeAtt,
        includeImageOcr: pullComp === 'gemini',
        suppressImperativeNotes: pullComp === 'gemini',
        issueMediaUrl: pullComp === 'gemini' ? issueGeminiMediaUrl : null,
        maxImages: 3,
        maxTextFiles: 2,
      });
      // Image extraction can outlive an interrupt. Never deliver an already
      // cancelled job along with attachments collected before the stop.
      const stopped = pending.messages.filter(stoppedTurn);
      if (stopped.length) {
        const stoppedIds = new Set(stopped.map(m => m.id));
        messages = messages.filter(m => !stoppedIds.has(m.id));
        inlineImages = inlineImages.filter(img => !stoppedIds.has(img.messageId));
        inlineImages.forEach((img, idx) => { img.attRef.inline_image_number = idx + 1; });
        if (!messages.length && !pending.interaction_responses.length) {
          return toolError('TURN_STOPPED', 'Turn stopped during pickup.', {
            stop_requested: true, stopped_turns: stopped.map(stopNotice),
          });
        }
      }
      const recentContext = [];
      if (includeContext && contextLimit > 0 && hasWork) {
        const pendingIds = new Set(pending.messages.map((m) => m.id));
        const affectedThreads = Array.from(new Set([
          ...pending.messages.map((m) => m.thread_id || 'main'),
          ...pending.interaction_responses.map((i) => i.thread_id || 'main'),
        ]));
        for (const tid of affectedThreads) {
          // Bound directions are delivered via pending_steering on their
          // original turn. Compact context drops that binding and would
          // reissue them as standalone requests, even after a cancellation.
          const history = pullStore.getMessages(tid, contextLimit + pendingIds.size + 16)
            .filter((m) => !pendingIds.has(m.id) && !stoppedTurn(m)
              && m.turn_status !== 'failed' && m.turn_status !== 'steered')
            .slice(-contextLimit);
          for (const h of history) {
            const rawText = String(h.content || '').trim();
            recentContext.push({
              thread_id: h.thread_id || tid,
              role: h.role,
              content: rawText.length > 500 ? `${rawText.slice(0, 500)}…` : rawText,
              created_at: h.created_at,
              ...(h.turn_id ? { turn_id: h.turn_id } : {}),
              ...(Array.isArray(h.attachments) && h.attachments.length ? { has_attachments: true } : {}),
              ...(h.media?.length ? { media: h.media } : {}),
              ...(h.links?.length ? { links: h.links } : {}),
            });
          }
        }
      }
      const payload = {
        companion: pullComp,
        ...(pullComp === 'gemini' && a.channel_id ? { channel_id: geminiLane, thread_id: threadId,
          doorbell_tag: geminiStore.channels.byId.get(geminiLane).tag } : {}),
        doorbell_seq: pending.doorbell_seq,
        messages: messages.map((m) => ({ companion: pullComp, ...m })),
        ...(stopped.length ? { stopped_turns: stopped.map(stopNotice) } : {}),
        interaction_responses: pending.interaction_responses.map((i) => ({ companion: pullComp, ...i })),
        ...(recentContext.length ? { recent_context: recentContext } : {}),
        ...(hasWork ? {
          status_marked_working: true,
          ...(pullComp !== 'gemini' ? {
            progress_hint: 'MANDATORY DELIVERY: Codex Web NEVER sees your plain-text chat output — you MUST call companion_post_reply(companion, thread_id, turn_id, content, final: true) to deliver every reply. If this task needs external tools (email, browser, MCP, search, shell) or >10s, call companion_update_status(turn_id, status_text, step) before your first external tool call; for pure-text replies needing no external tools, skip companion_update_status ONLY and call companion_post_reply(final: true) immediately.',
          } : {}),
        } : {}),
        ...(!hasWork && pullComp === 'gemini' && (standbyPolled || a.wait_seconds !== undefined || afterSeq > 0 || geminiPullMeta?.consumedColdEmailWake) && typeof getGeminiStandbyAdvice === 'function'
          ? { hot_standby: getGeminiStandbyAdvice(standbyThreadArg, { bumpIdleSlice: standbyPolled, lane: geminiLane }) }
          : {}),
        ...(inlineImages.length ? { inline_image_count: inlineImages.length } : {}),
      };
      const content = [{ type: 'text', text: JSON.stringify(payload) }];
      if (pullComp !== 'gemini') {
        inlineImages.forEach((img, idx) => {
          content.push({
            type: 'text',
            text: `[Attached image #${idx + 1}: ${img.name} (message_id=${img.messageId}, stored_name=${img.storedName})]`,
          });
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        });
      }
      return { content, structuredContent: payload, isError: false };
    }

    // 3. companion_read_thread
    if (name === 'companion_read_thread') {
      const res = resolveCompanion({ explicit: a.companion, context });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      const store = getStore(companion);
      const threadId = SAFE_THREAD_ID.test(String(a.thread_id || '')) ? String(a.thread_id) : 'main';
      const thread = threadForRead(store, threadId);
      if (!thread) return toolError('THREAD_NOT_FOUND', '该话题已不存在。');
      const reqLimit = Math.max(1, Math.min(200, Number(a.limit) || 20));
      const rawMessages = store.getMessages(thread.id, reqLimit + 20)
        .filter((m) => m.turn_status !== 'failed')
        .slice(-reqLimit);
      const pendingInteractions = store.getInteractions(thread.id, { onlyPending: true });
      const { messages, inlineImages } = await attachThreadInlineMedia(store, rawMessages, {
        includeAttachments: a.include_attachments !== false,
        includeImageOcr: companion === 'gemini',
        suppressImperativeNotes: companion === 'gemini',
        issueMediaUrl: companion === 'gemini' ? issueGeminiMediaUrl : null,
      });
      const payload = {
        companion,
        ...(companion === 'muse' ? { doorbell_seq: museStore.getDoorbellSeq() } : (companion === 'gemini' ? { doorbell_seq: geminiStore.getDoorbellSeq() } : {})),
        thread,
        messages,
        active_run: store.state.runs[thread.id] || null,
        ...(rawMessages.some(stoppedTurn) ? {
          stopped_turns: rawMessages.filter(m => m.role === 'user' && stoppedTurn(m)).map(stopNotice),
        } : {}),
        pending_interactions: pendingInteractions,
        ...(inlineImages.length ? { inline_image_count: inlineImages.length } : {}),
      };
      const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
      if (companion !== 'gemini') {
        inlineImages.forEach((img, idx) => {
          content.push({
            type: 'text',
            text: `[Attached image #${idx + 1}: ${img.name} (message_id=${img.messageId}, stored_name=${img.storedName})]`,
          });
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        });
      }
      return { content, structuredContent: payload };
    }

    // 4. companion_read_attachment
    if (name === 'companion_read_attachment') {
      const reqStored = String(a.stored_name || '').trim();
      const reqMsgId = String(a.message_id || '').trim();
      const reqIdx = Number.isInteger(Number(a.attachment_index)) ? Math.max(0, Number(a.attachment_index)) : 0;

      const res = resolveCompanion({
        explicit: a.companion,
        ids: { messageId: reqMsgId, storedName: reqStored },
        context,
      });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      const store = getStore(companion);

      let targetAtt = null;
      let targetMsgId = '';
      if (reqMsgId) {
        const msg = store.getMessageById(reqMsgId);
        if (!msg) return toolError('MESSAGE_NOT_FOUND', `Message not found: ${reqMsgId}`);
        const list = Array.isArray(msg.attachments) ? msg.attachments : [];
        targetAtt = list[reqIdx] || null;
        targetMsgId = msg.id;
        if (!targetAtt) return toolError('ATTACHMENT_NOT_FOUND', `No attachment at index ${reqIdx} on message ${reqMsgId}`);
      } else if (reqStored) {
        if (!SAFE_MEDIA_NAME.test(reqStored)) return toolError('INVALID_STORED_NAME', 'Invalid stored_name');
        for (let i = store.state.messages.length - 1; i >= 0; i -= 1) {
          const m = store.state.messages[i];
          const hit = (m.attachments || []).find((x) => x?.stored_name === reqStored);
          if (hit) {
            targetAtt = hit;
            targetMsgId = m.id;
            break;
          }
        }
        if (!targetAtt) targetAtt = { name: reqStored, stored_name: reqStored };
      } else {
        const tid = SAFE_THREAD_ID.test(String(a.thread_id || '')) ? String(a.thread_id) : 'main';
        const msgs = store.getMessages(tid, 50);
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          const list = Array.isArray(msgs[i].attachments) ? msgs[i].attachments : [];
          if (list.length) {
            targetAtt = list[reqIdx] || list[0];
            targetMsgId = msgs[i].id;
            break;
          }
        }
        if (!targetAtt) return toolError('ATTACHMENT_NOT_FOUND', `No attachments found in ${companion}:${tid}`);
      }

      const loaded = await readStoredAttachment({
        mediaDir: store.mediaDir,
        attachment: targetAtt,
        maxTextChars: 160_000,
        allowPdfExtract: true,
        includeImageOcr: true,
      });
      if (!loaded.ok) return toolError(loaded.error || 'READ_FAILED', 'Failed to read attachment', loaded);
      const tempDownloadUrl = (companion === 'gemini' && typeof issueGeminiMediaUrl === 'function')
        ? issueGeminiMediaUrl({ storedName: loaded.stored_name, mime: loaded.mime, name: loaded.name })
        : null;
      const tempUrlFields = tempDownloadUrl
        ? { temp_download_url: tempDownloadUrl, temp_download_expires_in_sec: 60, temp_download_one_time: true }
        : {};
      if (loaded.kind === 'image') {
        const meta = {
          ok: true,
          companion,
          kind: 'image',
          name: loaded.name,
          stored_name: loaded.stored_name,
          mime: loaded.mime,
          size: loaded.size,
          bytes_sent: loaded.bytes_sent,
          resized: loaded.resized,
          ...(loaded.ocr_text ? { ocr_text: loaded.ocr_text, ...(loaded.ocr_truncated ? { ocr_truncated: true } : {}) } : {}),
          ...tempUrlFields,
          ...(targetMsgId ? { message_id: targetMsgId } : {}),
        };
        return {
          content: [
            { type: 'text', text: JSON.stringify(meta, null, 2) },
            { type: 'image', data: loaded.data, mimeType: loaded.mime },
          ],
          structuredContent: meta,
        };
      }
      if (loaded.kind === 'text') {
        const out = {
          ok: true,
          companion,
          kind: 'text',
          name: loaded.name,
          stored_name: loaded.stored_name,
          mime: loaded.mime,
          size: loaded.size,
          truncated: loaded.truncated,
          ...(loaded.extracted_from ? { extracted_from: loaded.extracted_from } : {}),
          ...(targetMsgId ? { message_id: targetMsgId } : {}),
          content: loaded.text,
        };
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out };
      }
      const binOut = {
        ok: true,
        companion,
        kind: 'binary',
        name: loaded.name,
        stored_name: loaded.stored_name,
        mime: loaded.mime,
        size: loaded.size,
        readable: false,
        note: loaded.note,
        ...(targetMsgId ? { message_id: targetMsgId } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(binOut, null, 2) }], structuredContent: binOut };
    }

    // 5. companion_update_status
    if (name === 'companion_update_status') {
      const res = resolveCompanion({
        explicit: a.companion,
        ids: { turnId: a.turn_id },
        context,
      });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      const storeForTurn = getStore(companion);
      const boundThread = resolveBoundThreadId(storeForTurn, {
        requestedThreadId: a.thread_id,
        turnId: a.turn_id,
        proactive: false,
      });
      if (!boundThread.ok) return toolError(boundThread.error, boundThread.message, boundThread.stop);
      if (a.turn_id && ['completed', 'unconfirmed', 'failed'].includes(storeForTurn.getTaskSnapshot({ threadId: boundThread.threadId, turnId: a.turn_id }).status)) {
        const out = { ok: true, companion, ignored: true, reason: 'already_final' };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }
      const text = String(a.status_text || a.phase || a.step || a.detail || '').trim();
      const rawState = String(a.state || a.status || '').trim().toLowerCase();
      if (companion === 'muse' && typeof recordMuseActivity === 'function') recordMuseActivity();
      if (companion === 'dots' || companion === 'gemini') {
        if (!text && companion === 'dots') return toolError('STATUS_TEXT_REQUIRED', 'status_text (or phase) is required');
        const stateMap = { running: 'working', waiting_input: 'waiting_human', completed: 'done' };
        const mappedState = stateMap[rawState] || rawState || 'working';
        const targetStore = companion === 'dots' ? dotsStore : geminiStore;
        const targetEmit = companion === 'dots' ? emitDotsEvent : emitGeminiEvent;
        const run = targetStore.updateRunStatus({
          threadId: boundThread.threadId,
          turnId: a.turn_id || '',
          state: mappedState,
          statusText: text || (companion === 'dots' ? 'Dots 正在处理…' : 'Gemini 正在处理…'),
          step: String(a.step || a.detail || '').trim(),
          approvalHint: Boolean(a.approval_hint), approvalId: a.approval_id, approvalUrl: a.approval_url,
        });
        const steering = typeof consumeSteeringNotes === 'function' ? consumeSteeringNotes(companion, run.thread_id, run.turn_id) : [];
        if (steering.length) {
          applyDeliveredSteering(targetStore, run, steering, targetEmit);
        }
        targetEmit({ type: 'status', threadId: run.thread_id, run });
        const statusOut = {
          ok: true,
          companion,
          run,
          ...reviewFields(companion, run),
          ...(steering.length ? {
            pending_steering: steering,
            ...(companion !== 'gemini' ? {
              steering_notice: 'Owner sent mid-turn steering instructions while you are working; incorporate them immediately before continuing.',
            } : {}),
          } : {}),
        };
        return { content: [{ type: 'text', text: JSON.stringify(statusOut) }], structuredContent: statusOut };
      }
      const statusMap = { working: 'running', thinking: 'running', waiting_human: 'waiting_input', done: 'completed' };
      const mappedStatus = statusMap[rawState] || rawState || 'running';
      const run = museStore.updateRunStatus({
        threadId: boundThread.threadId,
        turnId: a.turn_id || '',
        status: mappedStatus,
        phase: String(a.phase || a.status_text || '').trim(),
        detail: String(a.detail || a.step || '').trim(),
        approvalHint: Boolean(a.approval_hint), approvalId: a.approval_id, approvalUrl: a.approval_url,
      });
      if (!run) return { content: [{ type: 'text', text: 'Turn already has a final reply.' }], structuredContent: { ok: true, companion, ignored: true } };
      const steering = typeof consumeSteeringNotes === 'function' ? consumeSteeringNotes(companion, run.thread_id, run.turn_id) : [];
      if (steering.length) {
        applyDeliveredSteering(museStore, run, steering, emitMuseEvent);
      }
      emitMuseEvent({ type: 'run_updated', threadId: run.thread_id, run });
      const statusOut = {
        ok: true,
        companion,
        run,
        ...reviewFields(companion, run),
        ...(steering.length ? {
          pending_steering: steering,
          steering_notice: 'Owner sent mid-turn steering instructions while you are working; incorporate them immediately before continuing.',
        } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(statusOut) }], structuredContent: statusOut };
    }

    // 6. companion_post_reply
    if (name === 'companion_post_reply') {
      const content = String(a.content || '').trim();
      const hasResult = [a.media, a.links].some(entries => Array.isArray(entries) && entries.some(entry => companionResultUrl(entry?.url)));
      if (!content && !hasResult) return toolError('EMPTY_CONTENT', 'Content or a valid media/link URL is required.');
      const res = resolveCompanion({
        explicit: a.companion,
        ids: { turnId: a.turn_id },
        context,
      });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      const final = a.final !== false;
      const source = String(a.source || a.source_label || '').trim();
      const boundThread = resolveBoundThreadId(getStore(companion), {
        requestedThreadId: a.thread_id,
        turnId: a.turn_id,
        proactive: Boolean(a.proactive),
      });
      if (!boundThread.ok) return toolError(boundThread.error, boundThread.message, boundThread.stop);

      const store = getStore(companion);
      const coveredTurnIds = a.covered_turn_ids ?? [];
      if (!Array.isArray(coveredTurnIds) || coveredTurnIds.length > 12 || new Set(coveredTurnIds).size !== coveredTurnIds.length) {
        return toolError('INVALID_COVERAGE', 'Please list unique turn IDs, at most 12.');
      }
      if (coveredTurnIds.length) {
        const tid = boundThread.threadId;
        const own = store.state.messages.filter(m => m.role === 'user' && m.thread_id === tid);
        const allowed = id => {
          const m = own.find(msg => msg.turn_id === id);
          return m && !m.task_id && isOpenTurn(m) && !store.state.interactions.some(i =>
            i.thread_id === tid && i.status === 'pending' && (!i.turn_id || i.turn_id === id));
        };
        if (!final || a.proactive || source || !a.turn_id || tid.startsWith('cweb_')
            || coveredTurnIds.includes(a.turn_id) || ![a.turn_id, ...coveredTurnIds].every(allowed)) {
          return toolError('INVALID_COVERAGE', 'Only combine open owner questions in one chat, without pending approvals.');
        }
      }
      if (a.turn_id) {
        const latest = store.state.runs[boundThread.threadId];
        const snapshot = store.getTaskSnapshot({ threadId: boundThread.threadId, turnId: a.turn_id });
        const completed = snapshot.status === 'completed';
        if ((!final && ['failed', 'unconfirmed'].includes(snapshot.status)) || (completed && (!final || snapshot.covered_by_turn_id || (latest && latest.turn_id !== a.turn_id)))) {
          const out = { ok: true, companion, ignored: true, reason: 'already_final' };
          return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
        }
      }
      // An instruction can arrive after the last checkpoint. Give the
      // original turn one more chance to incorporate it before accepting
      // the final answer. Never consume another turn's or topic's notes.
      if (final && !a.proactive && a.turn_id && boundThread.threadId.startsWith('cweb_')) {
        const run = store.state.runs[boundThread.threadId];
        if (run?.turn_id === a.turn_id) {
          const steering = consumeSteeringNotes?.(companion, run.thread_id, run.turn_id) || [];
          if (steering.length) {
            const emit = companion === 'muse' ? emitMuseEvent : companion === 'dots' ? emitDotsEvent : emitGeminiEvent;
            applyDeliveredSteering(store, run, steering, emit, { statusEventType: 'status' });
            return toolError('STEERING_PENDING', 'Final not saved. Incorporate pending_steering and resubmit using the same original turn_id.', {
              turn_id: run.turn_id, pending_steering: steering,
            });
          }
        }
      }
      const rejectedMedia = (Array.isArray(a.media) ? a.media : [])
        .filter((m) => !m || !companionResultUrl(m.url))
        .slice(0, 8)
        .map((m) => String(m?.url || '').trim().slice(0, 160));
      const rejectedLinks = (Array.isArray(a.links) ? a.links : [])
        .filter((l) => !l || !companionResultUrl(l.url))
        .slice(0, 12)
        .map((l) => String(l?.url || '').trim().slice(0, 160));
      const mediaFeedback = (rejectedMedia.length || rejectedLinks.length)
        ? {
            ...(rejectedMedia.length ? { rejected_media: rejectedMedia } : {}),
            ...(rejectedLinks.length ? { rejected_links: rejectedLinks } : {}),
            media_warning: 'Some media/link URLs were rejected and NOT attached. Accepted formats: /api/flow/outputs/<filename>, a file URL or absolute path directly inside the configured Flow outputs directory, or https:// URLs.',
          }
        : {};
      if (companion === 'muse' && typeof recordMuseActivity === 'function') recordMuseActivity();
      if (companion === 'dots' || companion === 'gemini') {
        const targetStore = companion === 'dots' ? dotsStore : geminiStore;
        const targetEmit = companion === 'dots' ? emitDotsEvent : emitGeminiEvent;
        const result = targetStore.upsertAssistantReply({
          threadId: boundThread.threadId,
          turnId: a.turn_id || '',
          content,
          coveredTurnIds,
          final,
          proactive: a.proactive === undefined ? undefined : Boolean(a.proactive),
          source,
          links: a.links || [],
          media: a.media || [],
          followups: a.followups || [],
        });
        let geminiHotStandbyMeta = {};
        if (companion === 'gemini' && final && !result.message.proactive) {
          const currentSeq = geminiStore.getDoorbellSeq();
          const replyLane = geminiStore.channels.forThread(result.message.thread_id).id;
          const pendingCount = geminiStore.countPending({ lane: replyLane });
          const standby = typeof getGeminiStandbyAdvice === 'function'
            ? getGeminiStandbyAdvice(result.message.thread_id, {
                resetIdleSlices: true,
                lane: replyLane,
                immediate: pendingCount > 0,
              })
            : (pendingCount > 0
                ? {
                    should_standby: true,
                    immediate: true,
                    cooldown_remaining_sec: 0,
                    standby_remaining_sec: 0,
                    recommended_wait_seconds: 0,
                    idle_slices: 0,
                    next_after_seq: 0,
                    ...geminiStore.channels.hint(replyLane),
                  }
                : null);
          geminiHotStandbyMeta = {
            doorbell_seq: currentSeq,
            pending_count: pendingCount,
            ...(standby ? { hot_standby: standby } : {}),
          };
        }
        targetEmit({
          type: final ? 'reply' : 'reply_chunk',
          threadId: result.message.thread_id,
          message: result.message,
          run: targetStore.state.runs[result.message.thread_id] || null,
          final,
          proactive: Boolean(result.message.proactive),
          isNew: result.isNew,
          ...(final ? { threads: targetStore.listThreads() } : {}),
        });
        const steering = (!final && typeof consumeSteeringNotes === 'function')
          ? consumeSteeringNotes(companion, result.message.thread_id, result.message.turn_id)
          : [];
        if (steering.length) {
          applyDeliveredSteering(
            targetStore,
            targetStore.state.runs[result.message.thread_id] || null,
            steering,
            targetEmit,
            { statusEventType: 'status' },
          );
        }
        const out = {
          ok: true,
          companion,
          message_id: result.message.id,
          thread_id: result.message.thread_id,
          turn_id: result.message.turn_id,
          final,
          proactive: Boolean(result.message.proactive),
          ...geminiHotStandbyMeta,
          ...mediaFeedback,
          ...(result.message.source ? { source: result.message.source } : {}),
          ...(steering.length ? {
            pending_steering: steering,
            ...(companion !== 'gemini' ? {
              steering_notice: 'Owner sent mid-turn steering instructions while you are working; incorporate them immediately before continuing.',
            } : {}),
          } : {}),
        };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }

      const msg = museStore.postAssistantReply({
        threadId: boundThread.threadId,
        turnId: a.turn_id || '',
        content,
        coveredTurnIds,
        final,
        proactive: Boolean(a.proactive),
        sourceLabel: source,
        links: a.links || [],
        followups: a.followups || [],
        media: a.media || [],
      });
      if (!final && msg.final) {
        return { content: [{ type: 'text', text: 'Turn already has a final reply.' }], structuredContent: { ok: true, companion, ignored: true } };
      }
      emitMuseEvent({
        type: 'assistant_message',
        threadId: msg.thread_id,
        message: msg,
        run: museStore.state.runs[msg.thread_id] || null,
        threads: museStore.listThreads(),
      });
      const steering = (!final && typeof consumeSteeringNotes === 'function')
        ? consumeSteeringNotes(companion, msg.thread_id, msg.turn_id)
        : [];
      if (steering.length) {
        applyDeliveredSteering(
          museStore,
          museStore.state.runs[msg.thread_id] || null,
          steering,
          emitMuseEvent,
          { statusEventType: 'run_updated' },
        );
      }
      const currentSeq = museStore.getDoorbellSeq();
      const pendingCount = museStore.countPending();
      const out = {
        ok: true,
        companion,
        message_id: msg.id,
        thread_id: msg.thread_id,
        turn_id: msg.turn_id,
        final: msg.final,
        proactive: Boolean(msg.proactive),
        doorbell_seq: currentSeq,
        pending_count: pendingCount,
        ...mediaFeedback,
        ...(msg.source_label ? { source: msg.source_label } : {}),
        ...(msg.final && pendingCount > 0 ? {
          more_pending_notice: 'Additional pending owner messages are waiting; call companion_check_pending(companion="muse") immediately before entering warm-wait.',
        } : {}),
        ...(msg.final && pendingCount === 0 ? { warm_wait_seq: currentSeq } : {}),
        ...(steering.length ? {
          pending_steering: steering,
          steering_notice: 'Owner sent mid-turn steering instructions while you are working; incorporate them immediately before continuing.',
        } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    // 7. companion_request_interaction
    if (name === 'companion_request_interaction') {
      const title = String(a.title || '').trim();
      const prompt = String(a.prompt || a.description || '').trim();
      if (!title) return toolError('TITLE_REQUIRED', 'title is required');
      const res = resolveCompanion({
        explicit: a.companion,
        ids: { turnId: a.turn_id, interactionId: a.interaction_id },
        context,
      });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      const boundThread = resolveBoundThreadId(getStore(companion), {
        requestedThreadId: a.thread_id,
        turnId: a.turn_id,
        proactive: Boolean(a.proactive),
      });
      if (!boundThread.ok) return toolError(boundThread.error, boundThread.message, boundThread.stop);
      const rawButtons = Array.isArray(a.buttons) ? a.buttons : (Array.isArray(a.actions) ? a.actions : []);
      if (a.turn_id && ['completed', 'unconfirmed', 'failed'].includes(
        getStore(companion).getTaskSnapshot({ threadId: boundThread.threadId, turnId: a.turn_id }).status)) {
        return toolError('TURN_CLOSED', 'Cannot request a decision on a closed turn.');
      }

      if (companion === 'muse' && typeof recordMuseActivity === 'function') recordMuseActivity();
      if (companion === 'dots' || companion === 'gemini') {
        const targetStore = companion === 'dots' ? dotsStore : geminiStore;
        const targetEmit = companion === 'dots' ? emitDotsEvent : emitGeminiEvent;
        const normalizedBtns = rawButtons.map((b, idx) => ({
          id: b?.id || `btn_${idx + 1}`,
          label: b?.label || `选项 ${idx + 1}`,
          style: b?.style || (b?.tone === 'default' ? 'secondary' : b?.tone) || (idx === 0 ? 'primary' : 'secondary'),
        }));
        const interaction = targetStore.createInteraction({
          threadId: boundThread.threadId,
          turnId: a.turn_id || '',
          proactive: a.proactive === undefined ? undefined : Boolean(a.proactive),
          interactionId: a.interaction_id || '',
          kind: a.kind === 'choice' ? 'actions' : (a.kind || 'approval'),
          title,
          prompt: prompt || title,
          url: a.url || '',
          buttons: normalizedBtns,
        });
        targetEmit({
          type: 'interaction',
          threadId: interaction.thread_id,
          interaction,
          proactive: Boolean(interaction.proactive),
          run: targetStore.state.runs[interaction.thread_id] || null,
        });
        const out = {
          ok: true,
          companion,
          interaction_id: interaction.id,
          thread_id: interaction.thread_id,
          turn_id: interaction.turn_id,
          proactive: Boolean(interaction.proactive),
          status: interaction.status,
        };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }

      const item = museStore.createInteraction({
        threadId: boundThread.threadId,
        turnId: a.turn_id || '',
        proactive: Boolean(a.proactive),
        interactionId: a.interaction_id || '',
        kind: a.kind || 'approval',
        title,
        description: prompt,
        url: a.url || '',
        actions: rawButtons,
        blocking: a.blocking !== false,
      });
      emitMuseEvent({
        type: 'interaction_created',
        threadId: item.thread_id,
        interaction: item,
        run: museStore.state.runs[item.thread_id] || null,
      });
      const out = {
        ok: true,
        companion,
        interaction_id: item.id,
        thread_id: item.thread_id,
        turn_id: item.turn_id,
        status: item.status,
        interaction: item,
      };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    // 8. companion_resolve_interaction
    if (name === 'companion_resolve_interaction') {
      const interactionId = String(a.interaction_id || '').trim();
      if (!interactionId) return toolError('INTERACTION_ID_REQUIRED', 'interaction_id is required');
      const res = resolveCompanion({
        explicit: a.companion,
        ids: { interactionId },
        context,
      });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      if (companion === 'muse' && typeof recordMuseActivity === 'function') recordMuseActivity();
      if (companion === 'dots' || companion === 'gemini') {
        const targetStore = companion === 'dots' ? dotsStore : geminiStore;
        const targetEmit = companion === 'dots' ? emitDotsEvent : emitGeminiEvent;
        const item = targetStore.resolveInteraction(interactionId, {
          status: a.status || 'resolved',
          note: a.note || '',
          resolvedBy: companion,
        });
        if (!item) return toolError('INTERACTION_NOT_FOUND', `Interaction not found: ${interactionId}`);
        targetEmit({ type: 'interaction_resolved', threadId: item.thread_id, interaction: item });
        const out = { ok: true, companion, interaction_id: item.id, status: item.status };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }
      const item = museStore.resolveInteraction(interactionId, {
        status: a.status || 'resolved',
        note: String(a.note || ''),
        resolvedBy: 'muse',
      });
      if (!item) return toolError('INTERACTION_NOT_FOUND', `Interaction not found: ${interactionId}`);
      emitMuseEvent({ type: 'interaction_resolved', threadId: item.thread_id, interaction: item });
      const out = { ok: true, companion, interaction_id: item.id, status: item.status, interaction: item };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    // 9. companion_update_profile
    if (name === 'companion_update_profile') {
      const res = resolveCompanion({ explicit: a.companion, context });
      if (!res.ok) return toolError(res.error, res.message);
      const companion = res.companion;
      const store = getStore(companion);
      const profile = store.updateProfile({
        name: a.name,
        handle: a.handle,
        subtitle: a.subtitle,
        statusNote: a.status_note,
      });
      if (companion === 'dots') emitDotsEvent({ type: 'profile', profile });
      else if (companion === 'gemini') emitGeminiEvent({ type: 'profile', profile });
      else emitMuseEvent({ type: 'profile_updated', profile });
      const out = { ok: true, companion, profile };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    // 10. companion_report_usage (defaults to Muse)
    if (name === 'companion_report_usage') {
      const res = resolveCompanion({ explicit: a.companion, defaultCompanion: 'muse', context });
      if (!res.ok) return toolError(res.error, res.message);
      if (res.companion !== 'muse') {
        return toolError('UNSUPPORTED_FOR_COMPANION', 'Quota usage reporting is supported for companion "muse".');
      }
      rememberSessionHint(context.sessionId, 'muse');
      if (typeof recordMuseActivity === 'function') recordMuseActivity();
      const usage = museStore.updateUsage({
        has_subscription: a.has_subscription,
        plan_name: a.plan_name,
        weekly_used_percent: a.weekly_used_percent,
        weekly_remaining_percent: a.weekly_remaining_percent,
        weekly_resets_at: a.weekly_resets_at,
        additional_tokens_used_percent: a.additional_tokens_used_percent,
        additional_tokens_left: a.additional_tokens_left,
        additional_tokens_expires: a.additional_tokens_expires,
        measured_at: a.measured_at,
        source: a.source,
        note: a.note,
      });
      emitMuseEvent({ type: 'usage_updated', usage });
      const out = { ok: true, companion: 'muse', usage };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    // 11. companion_delegate_task (external orchestrators only — companion REQUIRED)
    if (name === 'companion_delegate_task') {
      const companion = normalizeCompanion(a.companion);
      if (!companion) return toolError('COMPANION_REQUIRED', 'companion ("dots", "muse", or "gemini") is required for companion_delegate_task.');
      if (!getStore(companion)) return toolError('COMPANION_DISABLED', `Companion "${companion}" is not enabled.`);
      const rawPrompt = String(a.prompt || '').trim();
      if (!rawPrompt) return toolError('EMPTY_PROMPT', 'prompt is required');

      const threadId = SAFE_THREAD_ID.test(String(a.thread_id || '')) ? String(a.thread_id) : 'main';
      const taskId = String(a.task_id || '').trim().slice(0, 80);
      const sender = String(a.sender || 'Codex Web Orchestrator').trim().slice(0, 80);
      const allowedActions = String(a.allowed_actions || '').trim().slice(0, 400);
      const expectedOutput = String(a.expected_output || '').trim().slice(0, 400);
      const headerParts = [`[AI 协作 · 任务委托 · 来自 ${sender}${taskId ? ` · task_id=${taskId}` : ''}]`];
      if (allowedActions) headerParts.push(`允许范围：${allowedActions}`);
      if (expectedOutput) headerParts.push(`期望输出：${expectedOutput}`);
      const fullText = `${headerParts.join('\n')}\n\n${rawPrompt}`;
      const waitSec = a.wait_seconds === undefined ? 90 : Math.max(0, Math.min(180, Number(a.wait_seconds) || 0));

      if (companion === 'dots') {
        let userMsg = taskId ? dotsStore.findUserMessageByTaskId(taskId) : null;
        let deduplicated = false;
        if (userMsg) {
          deduplicated = true;
        } else {
          const thread = dotsStore.ensureThread(threadId, threadId === 'worker' ? 'AI 协作 / Worker' : '');
          userMsg = dotsStore.addUserMessage({ threadId: thread.id, text: fullText, taskId, origin: 'mcp_worker', sender });
          emitDotsEvent({ type: 'user_message', threadId: thread.id, message: userMsg, run: dotsStore.state.runs[thread.id] || null });

          const delivery = await dispatchDotsEvent('message.created', thread.id, {
            thread_id: thread.id,
            thread_title: thread.title,
            message_id: userMsg.id,
            turn_id: userMsg.turn_id,
            text: userMsg.content,
            has_attachments: false,
            attachment_count: 0,
            created_at: userMsg.created_at,
          });
          userMsg = dotsStore.updateMessageDelivery(userMsg.id, {
            status: delivery.status,
            deliveredCount: delivery.deliveredCount,
            failedCount: delivery.failedCount,
            eventId: delivery.eventId,
            lastError: delivery.lastError,
            deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null,
          }) || userMsg;
          emitDotsEvent({ type: 'message_updated', threadId: thread.id, message: userMsg, run: dotsStore.state.runs[thread.id] || null });
        }
        const snap = await waitForTask({
          companion: 'dots',
          turnId: userMsg.turn_id,
          taskId: userMsg.task_id || taskId,
          threadId: userMsg.thread_id,
          waitSeconds: waitSec,
        });
        const out = { ok: true, deduplicated, ...snap };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }

      if (companion === 'gemini') {
        if (typeof dispatchGeminiMessage !== 'function') {
          return toolError('DELEGATION_UNAVAILABLE', 'Gemini delegation dispatch is unavailable.');
        }
        const dispatched = await dispatchGeminiMessage({
          threadId,
          text: fullText,
          taskId,
          origin: 'mcp_worker',
          sender,
        });
        const snap = await waitForTask({
          companion: 'gemini',
          turnId: dispatched.message.turn_id,
          taskId: dispatched.message.task_id || taskId,
          threadId: dispatched.message.thread_id,
          waitSeconds: waitSec,
        });
        const doorbell = getGeminiDoorbellStatus();
        const out = {
          ok: true,
          deduplicated: Boolean(dispatched.deduplicated),
          doorbell_configured: Boolean(doorbell?.configured),
          ...snap,
        };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }

      if (typeof dispatchMuseMessage !== 'function') {
        return toolError('DELEGATION_UNAVAILABLE', 'Muse delegation dispatch is unavailable.');
      }
      const dispatched = dispatchMuseMessage({
        threadId,
        text: fullText,
        taskId,
        origin: 'mcp_worker',
        sender,
      });
      const snap = await waitForTask({
        companion: 'muse',
        turnId: dispatched.message.turn_id,
        taskId: dispatched.message.task_id || taskId,
        threadId: dispatched.message.thread_id,
        waitSeconds: waitSec,
      });
      const doorbell = getMuseDoorbellStatus();
      const out = {
        ok: true,
        deduplicated: Boolean(dispatched.deduplicated),
        doorbell_online: Boolean(doorbell?.online),
        ...snap,
      };
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    // 12. companion_get_task (auto-locates owning companion by turn_id or task_id)
    if (name === 'companion_get_task') {
      const turnId = String(a.turn_id || '').trim();
      const taskId = String(a.task_id || '').trim();
      if (!turnId && !taskId) {
        return toolError('TURN_ID_OR_TASK_ID_REQUIRED', 'turn_id or task_id is required');
      }
      const threadId = SAFE_THREAD_ID.test(String(a.thread_id || '')) ? String(a.thread_id) : '';
      const waitSec = a.wait_seconds === undefined ? 30 : Math.max(0, Math.min(180, Number(a.wait_seconds) || 0));

      const res = resolveCompanion({
        explicit: a.companion,
        ids: { turnId, taskId },
        context: {},
      });
      if (!res.ok) {
        if (res.error === 'COMPANION_REQUIRED') {
          const out = { ok: false, found: false, status: 'not_found', turn_id: turnId || null, task_id: taskId || null };
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
        }
        return toolError(res.error, res.message);
      }
      const companion = res.companion;
      const snap = await waitForTask({ companion, turnId, taskId, threadId, waitSeconds: waitSec });
      const extra = companion === 'muse' ? { doorbell_online: Boolean(getMuseDoorbellStatus()?.online) } : (companion === 'gemini' ? { doorbell_configured: Boolean(getGeminiDoorbellStatus()?.configured) } : {});
      const out = { ok: snap.found, ...extra, ...snap };
      return { isError: !snap.found, content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    }

    return null;
  }

  async function handleJsonRpc(msg, { principal = 'owner', sessionId = '', callerHint = null, signal = null } = {}) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcErr(msg?.id ?? null, -32600, 'Invalid JSON-RPC request');
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized' || method === 'initialized' || method.startsWith('notifications/')) {
      return isNotification ? null : rpcOk(id, {});
    }
    if (method === 'ping') {
      return rpcOk(id, {});
    }
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : '2025-06-18';
      const initHint = inferCallerHint({ clientName: params?.clientInfo?.name || '' }) || callerHint;
      if (sessionId && initHint) rememberSessionHint(sessionId, initHint);
      return rpcOk(id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
          events: {},
        },
        serverInfo: {
          name: 'codex-web-companions',
          version: '2.0.0',
        },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    if (method === 'server/discover') {
      return rpcOk(id, {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: {
          tools: {},
          events: {},
        },
        serverInfo: {
          name: 'codex-web-companions',
          version: '2.0.0',
        },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    if (method === 'tools/list') {
      return rpcOk(id, { tools: TOOL_DEFINITIONS });
    }
    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      try {
        const result = await handleToolCall(toolName, params?.arguments || {}, { principal, sessionId, callerHint, signal });
        if (!result) return rpcErr(id, -32602, `Unknown tool: ${toolName}`);
        return rpcOk(id, result);
      } catch (err) {
        return rpcOk(id, toolError('TOOL_ERROR', err?.message || 'Unexpected tool error'));
      }
    }
    if (method === 'events/list') {
      return rpcOk(id, { events: EVENT_DEFINITIONS });
    }
    if (method === 'events/subscribe') {
      if (!dotsStore) return rpcErr(id, -32010, 'OpenAI Dots companion is not enabled');
      const epoch = dotsStore.subscriptionEpoch;
      if (dotsStore.disconnecting) return rpcErr(id, -32010, 'Dots is disconnecting');
      const eventName = String(params?.name || '');
      const def = EVENT_DEFINITIONS.find((e) => e.name === eventName);
      if (!def) return rpcErr(id, -32602, `Unsupported event: ${eventName}`);

      const argCheck = validateEventArgs(eventName, params?.arguments);
      if (!argCheck.ok) return rpcErr(id, -32602, argCheck.error);

      const delivery = params?.delivery;
      if (!delivery || delivery.mode !== 'webhook') {
        return rpcErr(id, -32602, 'Only webhook delivery mode is supported');
      }
      const urlCheck = validateCallbackUrlSyntax(delivery.url);
      if (!urlCheck.ok) {
        return rpcErr(id, -32015, urlCheck.error, { reason: urlCheck.reason });
      }
      const secretBuf = decodeWhsecSecret(delivery.secret);
      if (!secretBuf) {
        return rpcErr(id, -32602, 'Invalid signing secret: must start with whsec_ and base64-decode to 24-64 bytes');
      }

      const callbackUrl = urlCheck.url.toString();
      const subscriptionId = deriveSubscriptionId(principal, callbackUrl, eventName, argCheck.clean);

      if (!dotsStore.isCallbackVerified(principal, callbackUrl)) {
        try {
          await verifyWebhookCallback({
            subscriptionId,
            callbackUrl,
            secret: delivery.secret,
            ...(webhookTransport ? { transport: webhookTransport } : {}),
          });
          if (dotsStore.subscriptionEpoch !== epoch) return rpcErr(id, -32010, 'Dots binding changed during verification');
          dotsStore.markCallbackVerified(principal, callbackUrl);
        } catch (err) {
          return rpcErr(id, -32015, err.message || 'Callback endpoint verification failed', {
            reason: err.reason || 'challenge_failed',
            ...(err.status ? { status: err.status } : {}),
          });
        }
      }

      const sub = dotsStore.upsertSubscription({
        principal,
        name: eventName,
        args: argCheck.clean,
        callbackUrl,
        secret: delivery.secret,
        ttlMs: params?.ttlMs,
      });

      rememberSessionHint(sessionId, 'dots');

      let cursorOut = dotsStore.getLatestCursor();
      let truncated = false;
      if (typeof params?.cursor === 'string' && params.cursor) {
        const replay = dotsStore.getEventsAfterCursor(params.cursor, eventName, (entry) => subscriptionMatchesThread(sub, entry.thread_id));
        truncated = replay.truncated;
        cursorOut = replay.latestCursor;
        if (replay.events.length > 0) {
          setImmediate(() => {
            void (async () => {
              for (const ev of replay.events) {
                const removed = () => !dotsStore.state.subscriptions.includes(sub);
                if (removed()) break;
                const outcome = await deliverWebhookEvent({
                  subscription: sub,
                  event: ev,
                  shouldStop: removed,
                  ...(webhookTransport ? { transport: webhookTransport } : {}),
                  ...(retryDelaysMs ? { retryDelaysMs } : {}),
                });
                if (outcome.cancelled || removed()) break;
                dotsStore.recordDeliveryOutcome(sub.id, outcome);
                if (outcome.gone) {
                  dotsStore.removeSubscriptionById(sub.id);
                  emitDotsEvent({ type: 'subscription', subscriptions: summarizeDotsSubscriptions() });
                  break;
                }
              }
            })();
          });
        }
      }

      emitDotsEvent({ type: 'subscription', subscriptions: summarizeDotsSubscriptions() });
      return rpcOk(id, {
        id: sub.id,
        refreshBefore: sub.refresh_before,
        cursor: cursorOut,
        truncated,
      });
    }
    if (method === 'events/unsubscribe') {
      if (!dotsStore) return rpcErr(id, -32010, 'OpenAI Dots companion is not enabled');
      const eventName = String(params?.name || '');
      const argCheck = validateEventArgs(eventName, params?.arguments);
      if (!argCheck.ok) return rpcErr(id, -32602, argCheck.error);
      const urlCheck = validateCallbackUrlSyntax(params?.delivery?.url);
      if (!urlCheck.ok) return rpcErr(id, -32602, urlCheck.error);
      dotsStore.removeSubscription({
        principal,
        name: eventName,
        args: argCheck.clean,
        callbackUrl: urlCheck.url.toString(),
      });
      emitDotsEvent({ type: 'subscription', subscriptions: summarizeDotsSubscriptions() });
      return rpcOk(id, {});
    }
    if (method === 'events/poll') {
      if (!museStore) return rpcOk(id, { events: [], nextCursor: '0' });
      const afterSeq = Number(params?.cursor) || 0;
      const pending = museStore.getPendingItems({ afterSeq, markPickedUp: false });
      const events = pending.messages.map((m) => ({
        id: `ev_${m.id}`,
        name: 'message.created',
        cursor: String(m.doorbell_seq),
        payload: {
          companion: 'muse',
          thread_id: m.thread_id,
          message_id: m.id,
          turn_id: m.turn_id,
          doorbell_seq: m.doorbell_seq,
          text: m.content,
          created_at: m.created_at,
        },
      }));
      return rpcOk(id, { events, nextCursor: String(museStore.getDoorbellSeq()) });
    }

    if (isNotification) return null;
    return rpcErr(id, -32601, `Method not found: ${method}`);
  }

  return {
    handleJsonRpc,
    dispatchDotsEvent,
    summarizeDotsSubscriptions,
  };
}

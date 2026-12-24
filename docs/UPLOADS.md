# Upload budgets

The default per-file limit is 50 MiB (`CWEB_ATTACHMENT_MAX_BYTES`). Both declared `Content-Length` and chunked uploads
are bounded before the gateway reads the staging file into base64. Oversized input receives HTTP 413 and partial
staging files are removed. The browser reads the effective byte limit from `/api/meta` and rejects an oversized file
before sending it. Existing authentication, Origin checks, write controls and seven-day cleanup remain unchanged.

The official `fs/writeFile` contract carries base64, which adds roughly one third to the raw file size. The transport's
default buffered-write budget is therefore 96 MiB (`CWEB_MAX_STDIN_BUFFER`, bounded at 128 MiB). Explicitly smaller
budgets automatically lower the effective file limit, reserving 64 KiB for RPC and path metadata. Backpressure and
pending-RPC limits remain active. At most two uploads run per gateway at a time, bounding both base64 allocations and
temporary filesystem-helper processes; additional concurrent uploads get a retryable busy response. This is not an
unbounded buffer or a guarantee that arbitrarily many large uploads can be sent concurrently.

Turn requests use the separate 16 MiB JSON body limit (`CWEB_BODY_LIMIT`) so a message can include all ten compressed
native image previews. Large original files are still sent separately to `/api/attachments`, not embedded in that
HTTP JSON body. The gateway allows up to five minutes to receive a bounded request, while its header timeout stays at
ten seconds and its keepalive timeout at five seconds.

## Reverse proxy

See `deploy/nginx-site.conf.example`. Nginx's default 1 MiB request limit is too small for ordinary photos. Configure
`client_max_body_size 50m` on `/api/attachments` and `16m` on `/api/rpc`, with `proxy_request_buffering off` so the proxy
does not make another full disk-buffered copy. Keep smaller limits on unrelated endpoints. When changing the gateway
limits, align the proxy limits as well; other upstream proxies can impose their own smaller limit.

This gateway changes no provider or model limit. File transfer via the local official filesystem RPC is separate from
model image acceptance. See the [official OpenAI App Server documentation](https://learn.chatgpt.com/docs/app-server).
Verify large-file behavior with the installed runtime, since the documentation does not promise a transport-size cap.

An ordinary workspace using WebSocket sends file writes through a short-lived official stdio filesystem client. This
avoids native single-frame limits without disconnecting the WebSocket client that owns running Turns. The helper
starts no conversation or model Turn. Managed collections keep their existing isolated stdio client; they are never
redirected to an unisolated filesystem helper.

`npm run smoke:uploads` verifies byte-exact 5 MiB and 50 MiB writes with the installed official CLI, both directly over
stdio and through the stdio file helper while a WebSocket client remains connected. It starts isolated temporary
runtimes with an empty Codex home, starts no model Turns, and removes its own temporary files. Use
`CWEB_UPLOAD_SMOKE_BYTES` to select a smaller maximum on a constrained host.

Reload Nginx only after `nginx -t`. Restart only the Web gateway to load changed Node modules; do not restart the
independently supervised official App Server just to deploy upload settings. Keep any remote collection backend on
the same release, and update it while its owned collection runtimes have no running work.

## Conversation previews

The message renderer recognises the generated upload footer and Markdown delivery links such as
`[Report](sandbox:/mnt/data/report.pdf)`. The original user input remains available for copying and submission.
Inline images open a zoomable viewer. Text and source previews read at most 128 KiB and never execute markup.
Audio and video use HTTP byte ranges. PDF embedding depends on the browser's built-in viewer. DOCX, XLSX and
PPTX offer bounded text previews, including up to 120 rows and 24 columns from sheet1 or six slides. ZIP
previews list at most 200 entries. Office and ZIP previews are loaded on demand in the client, without uploading
documents elsewhere. Encrypted, damaged, oversized or unsupported documents can be downloaded separately.

The authenticated `GET` and `HEAD` route `/api/conversation-files/<sha256>` accepts a registered identifier.
Use `?download=1` for a forced download. Collection and project scope are checked separately from the digest.
The host sandbox is never shared with collection clients. Ordinary workspace paths are not served. The index
at `<stateDir>/conversation-files.sqlite` records metadata and file identity. It stores no file contents.

The gateway checks expiry on every request and runs cleanup on startup and hourly. Host uploads retain the
existing seven-day policy. Newly registered image references are released on expiry while other references
to the same bytes remain valid. Collection uploads live until their collection is deleted. Their disposable
lookup entries can be rebuilt from history. Dedicated Flow outputs keep their own lifecycle.

For host output files, the preview period is seven days from the file's modification time. Only an explicit
`sandbox:/mnt/data/…` link from a live assistant turn can mark a file created during that turn for deletion.
History reads, plain file links and code examples do not claim that ownership. The sweeper checks the original
file identity, size, timestamps, link count and mount boundaries again before unlinking.

A separate bounded sweep removes files older than fourteen days by modification time under local
`/mnt/data`, including unregistered files. It skips symlinks, hard links, mounts and in-flight files.
Both cleanup passes leave directory trees marked with `.keep` or `.log-cleanup.keep` intact.
Expiry does not remove conversation text or modify an official transcript.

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

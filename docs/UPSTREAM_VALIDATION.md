# Upstream Validation — v0.4.0

The runtime probe must cover both official history contracts: a Web-created thread should request and report `historyMode:'paginated'` when supported, while an existing `historyMode:'legacy'` thread must load through `thread/read(includeTurns:true)` without a paginated item call. A schema-only pass is not closure evidence.

## Rolling compatibility

Production uses the currently installed official CLI. The blocking CI matrix installs `@openai/codex@latest` and the historical regression version `0.150.1` independently. Each runs the core checks, Stable and Experimental protocol checks, and official-interface audit. Both regenerate App Server JSON Schema and TypeScript from the selected executable; capability coverage is checked without requiring release-specific protocol counts. The historical matrix entry does not constrain the production executable.

Deployment validation must also exercise runtime behavior, not only generated schema. `CWEB_RUNTIME_SMOKE_MODEL_TURN=1 npm run smoke:runtime` starts the exact selected binary, performs authenticated account/model RPCs, creates a read-only paginated thread, completes a real model Turn, reads that Turn back through `thread/turns/list` and `thread/items/list`, verifies a unique persisted assistant sentinel, and deletes the test thread. The Web client retains a bounded stable-read fallback for runtimes that advertise but reject optional history methods.

## Historical validation evidence

For the 2026-08-28 archive, that authenticated model-Turn probe passed independently on both the rollback runtime (`0.149.1`) and the then-selected baseline (`0.150.1`). These records are historical evidence, not deployment pins. The generated 0.150.1 surface contained 95 Stable ClientRequests, 153 Experimental ClientRequests, 79 ServerNotifications, 10 Stable/11 Experimental ServerRequests, and 18 ThreadItem variants. The universal bounded notification observer covered all 79 notifications, including the exported realtime and MCP event-stream notifications.

The installed 0.150.1 package SRI (`sha512-knrbhpJH3mEULAVStcZW4F5WEt9MQhBj6KFOonBSIUGTLcHlu9CE7FRmr95E33y94+sWNZSeVBBV/kYvlfgxkQ==`) exactly matched the current npm registry artifact. On this sealed Linux x64 host, the native executable SHA-256 is `abf1bb1643a79f73aa78ee627e111e02d4f8c98f25813a0cf6ce277709664386`. The regenerated Stable and Experimental schema digests are respectively `a1e1c28dc8e1b3220e086d17cde62b457f96c323a6ff5577bd79a726d3c86c99` and `6b822bc5f098e374f23117184b15e3c41aa1e746f5e273b3f0f9d9db44990aad`.

The same real model-Turn proof also passed through `https://codex.example.com`: Cloudflare, HTTPS login, Secure/HttpOnly/SameSite cookie, exact-origin rejection, SSE `connected` plus 15-second heartbeat, persistent official WebSocket transport, `thread/turns/list`, `thread/items/list`, unique assistant sentinel, thread deletion, and logout. This is the closure proof for the original Web-created paginated-history failure.

## Current-runtime validation

On 2026-09-19, official CLI `0.155.1` passed 64 unit/integration tests, static checks, the Stable/Experimental interface audit and protocol checks, a stdio paginated-thread lifecycle probe, and a WebSocket account/model RPC probe. Its generated surface contained 102 Stable ClientRequests, 164 Experimental ClientRequests, 82 ServerNotifications, 10 Stable/11 Experimental ServerRequests, and 19 ThreadItem variants. The deployed gateway returned HTTP 200 and the online App Server reported `0.155.1` with `gpt-6-astra` in `model/list`. No real model-Turn smoke was run as part of that upgrade check, so the older authenticated Turn evidence is not claimed for 0.155.1.

Push, pull-request and daily scheduled CI runs check `@latest` as a required target. A latest-version failure is a compatibility regression to investigate, not an advisory success. CI does not deploy upgrades or restart production. Operators upgrade their CLI using its existing installation method, validate the selected executable, wait for active Turns to finish, and restart the App Server and gateway together so protocol generation and execution use the same version.

The project also follows the stable MCP Apps `2026-01-26` contract for the Host capabilities it declares. The Web host uses official App Server MCP proxy methods rather than opening separate MCP transports from the browser.

No statement in this document means that private ChatGPT product APIs are part of the public App Server compatibility target.

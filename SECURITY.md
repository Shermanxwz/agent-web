# Security

## Network and browser boundary

Authentication is on by default. Non-loopback bind without authentication is refused. State-changing Web API calls require an exact same-origin check. `CWEB_PUBLIC_ORIGIN`, when set, must be an exact HTTP(S) origin.

Browser cookies use a seven-day sliding lease, renewed by a valid same-site session probe. The foreground UI probes on
return/focus and every fifteen minutes; hidden tabs do not send renewal heartbeats. Cookies remain HttpOnly,
SameSite=Strict and Secure on HTTPS. Only SHA-256 cookie digests, expiry and logout tombstones are persisted in the
private state directory. A stable cookie identity avoids multi-tab rotation races; logout wins over pending renewal,
and changing the login token invalidates persisted leases. This is independent of official Codex account tokens.

The product page uses a restrictive CSP and allows `frame-src data:` only for the MCP Apps Sandbox Proxy. The page itself remains non-frameable (`frame-ancestors 'none'`, `X-Frame-Options: DENY`).

## MCP Apps

MCP App HTML is untrusted.

- Web rendering uses the spec-required intermediate Sandbox Proxy on a different opaque origin.
- The inner App iframe follows the stable reference sandbox profile (`allow-scripts allow-same-origin allow-forms`). Its same-origin relationship is only with the already isolated outer proxy; it is never same-origin with the product Host page. Popups, top-navigation, downloads and unsandboxed escape flags remain absent.
- App CSP is generated from `_meta.ui.csp`; undeclared external connections/frames are denied. The sandbox follows the stable reference compatibility profile, including same-origin/inline/eval/blob allowances inside the already isolated sandbox origin; those allowances never apply to the product Host page.
- Powerful browser permissions are disabled unless explicitly allowed with `CWEB_MCP_APP_PERMISSIONS` and requested by the resource; browser secure-context and Permissions Policy enforcement may still deny them.
- postMessage traffic is source/origin-checked, JSON-RPC checked and size-bounded; initialization ordering and per-session request concurrency are bounded.
- App tool calls are scoped to the originating MCP server and blocked when tool visibility excludes `app`; inventories/caches/list pages also have cardinality bounds.
- External links are host-mediated and require user confirmation. `downloadFile` is not advertised; sandboxed Apps cannot assume host file-download support.

## Dynamic Tool Host

Dynamic Tools are operator-defined executable integrations and require experimental mode.

- executable command and cwd must be absolute;
- `spawn` always uses `shell:false`;
- model arguments travel only over stdin JSON;
- process environment is minimal, with explicit `inheritEnv` allow-list entries;
- every `CWEB_*` name is forbidden from Dynamic Tool inheritance;
- config size/count, request size, runtime, stdout and returned content are bounded;
- image/audio outputs must be inline base64 data URLs.

A Dynamic Tool executable itself is trusted operator code. The host does not claim to sandbox arbitrary native executables beyond the process/environment/resource boundary above; use OS/container isolation if a handler is not trusted.

## Codex non-interference

The gateway never writes the ordinary Codex `auth.json`, `config.toml` or rollout/session files. Managed collection runtimes use a read-only mount of the shared `config.toml` and a private copy of the owner's `auth.json` written inside the collection, with its refresh token blanked, so a collection can never rotate or overwrite the owner's login. The gateway refreshes the owner's login only through the owner's own Codex near expiry, and it reads that file only to make the copy and to check the access token expiry. Managed collection runtimes own independent official state directories. Collection deletion removes the complete owned directory only after stopping its runtime. The acceptance script compares shared file hashes without printing their contents. Neither mode installs/upgrades Codex or uses process-wide kill commands. All `CWEB_*` variables are stripped from Codex subprocess environments.

Collection isolation confines direct filesystem writes and descendant processes using Linux bubblewrap. The gateway's saved project memory and diagnostics are hidden from the developer namespace by a private temporary mount. It is a single-user lifecycle boundary: host files remain readable, non-`CWEB_*` gateway environment variables are inherited, and network services remain reachable. Remote service changes, external MCP effects and writes through host administration APIs are not rolled back. Gateway-side Dynamic Tools are disabled for collections. See [Project collections](docs/PROJECT_COLLECTIONS.md) for the precise cleanup contract.

Platform-only `account/chatgptAuthTokens/refresh` and `attestation/generate` are rejected from the browser boundary rather than emulated.

## Resource bounds

Pending RPCs/ServerRequests, App Server stdin, JSONL records, JSON RPC HTTP bodies, SSE slow-client buffers, event frames, sessions, rate-limit keys, MCP App messages/resources/inventories, and Dynamic Tool runtime/output are bounded. Authenticated attachment uploads are streamed to a gateway-owned staging file and deliberately have no application-level file-size cap per the product contract; the seven-day cleanup pass only removes files with the gateway's generated attachment names inside `.cweb-uploads`.

The browser's Official Events observer is separately bounded to 200 entries and 1 MiB. An individual official notification above 128 KiB retains only method identity and payload byte size. This prevents a high-volume or oversized official event from becoming an unbounded page-memory sink.

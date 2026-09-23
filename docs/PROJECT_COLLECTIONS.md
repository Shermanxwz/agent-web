# Project collections

Collections are opt-in, gateway-managed development environments. The ordinary workspace continues to use its existing official App Server. A collection contains multiple projects; each project has its own official conversations. Collections use the installed Codex binary and host base tools without installing a VM or a separate Linux distribution.

## Product workflow

1. Create a collection in the sidebar, then add a project.
2. Select the project and create a conversation. Its working directory is fixed to that project. Models, turns, approvals, attachments, history and streaming use the installed official App Server protocol.
3. Archive a collection to stop its development processes while retaining its files and conversations. Restore it to continue later.
4. After pushing or exporting the required work, inspect usage and delete the collection by typing its name. Deletion stops the owned runtime, blocks new writes, waits for outstanding uploads/requests to finish, removes the owned directory, and only then removes its registry entry. A failed deletion stays visible and can be retried.

The collection root is configurable in the sidebar. Changing it affects new collections; existing collections retain their original paths. Collection/project directories use generated IDs, so display names never become filesystem paths. The default root is `~/CodexProjects`; `CWEB_COLLECTION_ROOT` sets the initial value. `CWEB_COLLECTION_MAX_ACTIVE` defaults to 3 and limits simultaneously allocated collection runtimes. Archive an unused collection to release its runtime slot.

## Custom instructions and project memory

Open **Settings** on a collection or project to edit **Custom instructions and memory**. Collection settings apply to its projects; project settings apply only to conversations selected under that project. Each editor accepts up to 8,000 characters of user-maintained background, preferences, reference material or credentials. Saving an empty editor clears that scope's current settings. Archived collections retain readable settings and must be restored before editing.

Before each managed `turn/start` or `turn/steer`, the gateway reads the latest saved collection and project settings and supplies them using the installed official App Server's `additionalContext` field. Stable application-context source keys identify the two current snapshots. This keeps existing conversations current on their next message without rewriting the visible user prompt or overriding built-in plan-mode instructions. The official [App Server protocol](https://learn.chatgpt.com/docs/app-server) and the locally generated protocol schema are the integration authority; versions lacking the required field fail explicitly when nonempty memory would otherwise be silently ignored.

This is manually maintained project memory, not automatic summarization or retrieval of every conversation. Saving does not change a model request already in progress. Updated or cleared settings supersede previous settings for subsequent requests, but historical content already used by the model can remain in official conversation history. Deleting the collection removes its private settings and official state together.

Settings are private files under the collection's protected `.gateway/memory` directory, outside project source directories. The developer runtime sees an empty temporary mount over `.gateway`, so shell commands in one project cannot read another project's saved settings directly. They are not added to Git files, the global collection registry, collection-list responses or browser local storage. Files use mode `0600`; directories use `0700`. Atomic writes and revision checks prevent concurrent editors from silently overwriting each other. The editor deliberately loads content only when opened.

Credential text is stored as ordinary local private data, not as an encrypted password vault. It is sent to the model when that project is used and may be retained in its official history. Host administrators and processes with sufficient filesystem access can read it. Use the editor for information the project's model should be allowed to use.

The collection runtime also inherits the gateway's non-`CWEB_*` process environment. Host-provided credential variables may therefore be visible to development commands. This is a trusted single-user environment; start the gateway without unrelated secrets in its environment when those secrets should not be available to projects.

## Ownership and lifecycle

The gateway keeps the small identity registry outside collection roots, under `CWEB_STATE_DIR`. Each collection owns its code, project dependencies, home directory, official Codex state, redirected caches, temporary files, attachment staging and runtime diagnostics. Files that projects deliberately write under their writable collection directory are removed with that collection. The registry uses atomic persistence and records directory identities so a replaced directory, symlink or changed mount cannot silently redirect deletion.

An independent official stdio App Server runs lazily for each active collection. Its `CODEX_HOME` and database/log paths belong to that collection. Where the installed schema supports it, projects are registered with official `project/create` using a stable idempotency key. Official `thread/start`, `thread/list`, `thread/read`, `turn/start` and the installed history interfaces remain the conversation authority. The gateway does not invent model messages, rewrite rollout records or import the ordinary workspace's conversations. A complete collection deletion removes its entire private official state after the runtime has exited.

HTTP requests, streaming events, pending approvals, request deduplication and plan snapshots are scoped to their runtime. Project selection constrains official thread creation/listing and validates conversation ownership before thread operations. Browser conversation preferences and selection are scoped to the collection/project and cleared when that collection is deleted. Model/effort preferences in a collection are applied through official conversation/turn parameters and do not rewrite shared account configuration. Managed attachments remain with the collection until it is deleted; ordinary workspace uploads retain their existing seven-day policy.

Collection runtimes are owned by the gateway process. Restarting it stops their active tasks; completed official history and files survive, and a later project visit starts a new runtime. An interrupted model generation is not automatically resumed. The ordinary separately supervised WebSocket App Server retains its existing independent lifecycle.

## Shared tools and system boundary

Linux and working `bubblewrap` are required for managed development. Capability probing is fail-closed: an unsupported system cannot silently launch an unrestricted collection runtime. The host filesystem is mounted read-only, the collection is writable, and processes use a private PID namespace, `/proc`, device view and temporary/runtime paths. Closing the namespace terminates its child processes, including detached descendants. Base executables and libraries are shared; project installations belong inside the collection. Host-wide package installation, kernel changes and privileged services are outside this development mode.

When advertised by the installed schema, turns and commands use the official `externalSandbox` policy to describe this outer isolation. Explicit read-only and named permission profiles retain their additional restrictions. The gateway's `.gateway` control directory is mounted read-only inside the development namespace; only the host writes attachment staging and bounded process diagnostics there. This prevents a project from replacing host-written diagnostics with links to unrelated files.

The ordinary official credential and configuration files are shared through read-only mounts. The gateway does not parse, copy or mutate credential contents. Collection settings requiring modification of those shared files are unavailable; update the shared official setup through the ordinary environment. Token refresh that requires replacing a read-only credential file may require refreshing the official login outside the collection and restarting that collection. Gateway-side Dynamic Tool executables are not injected into managed collections because they would run outside its process/filesystem lifecycle.

This is a single-user development and cleanup boundary, not a hostile multi-tenant security boundary. Host files are readable; networking is shared to support model access, dependency downloads and deployment. Writes performed through remote services, an external MCP server, local network APIs, GitHub, deployed applications or other machines are external effects and are not rolled back by deleting a collection. Do not grant a managed process access to host administration services if those services can write outside its collection. Browser storage on another offline device is also outside a server-side filesystem deletion.

## Storage and capacity

Use a local Linux filesystem for active source, dependency installation, SQLite state and compilation. A custom mount must provide the filesystem semantics required by those workloads, including reliable locking, rename, permissions and stable identity. Pointing the root at a CloudDrive2/115 mount does not turn cloud storage into a native Linux disk or guarantee SQLite/build compatibility. Cloud mounts are more suitable for explicitly exported assets and archives.

Usage and removed-byte reports describe owned files, not a guaranteed change in physical device free space. Shared base tools remain installed. Filesystem snapshots, cloud recycle bins, backups, server/provider logs and external storage caches have their own lifecycle. Deletion is normal filesystem removal, not forensic secure erasure. A project whose peak working data exceeds local free space still needs less data or more storage; collection cleanup only reclaims data after it is no longer needed.

## Verification

`npm test` covers store integrity, request/runtime lifetime, cancellation, isolation and UI scoping alongside the existing gateway suite. `npm run check`, the official schema audit and both protocol seals remain required.

`npm run smoke:collections` creates disposable collections on the local host, starts a private authenticated gateway and verifies creation, project/session boundaries, SSE routing, filesystem restrictions, official file uploads, archive/restore, gateway restart and deletion. Set `CWEB_COLLECTION_SMOKE_MODEL_TURN=1` to include a real authenticated model turn and persisted history recovery. With an existing independent official service, `CWEB_COLLECTION_SMOKE_TRANSPORT=websocket` attaches the smoke gateway's ordinary workspace to that service; managed collections always use their own isolated official stdio runtime. The report is written to `.state/collections-smoke.json`. This command uses the existing official login and never restarts the user's running service.

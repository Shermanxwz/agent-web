# Local project collections

Open **Project collections** in the sidebar. New chats use the collection directory. Moving a local chat in keeps its existing working directory and changes which collection owns its history. Moving a chat out leaves its files in place. Move any files worth keeping out of the collection directory before deleting it.

## Tools and instructions

Collection instructions, memory and allocation settings live in the local OWeb registry. The editor lists direct MCP servers from the configured Codex CLI. Local process, loopback and network are connection categories. Endpoints, headers and commands stay on the host.

Account entries come from the installed app inventory. The editor distinguishes Apps SDK and connector identifier families and keeps an additional group for unknown identifiers. Tool counts use the runtime MCP inventory. An overlap label requires at least two matching tool names covering at least 80% of the larger inventory. It does not establish permission or functional equivalence. Each route is selected independently. Missing assignments can be removed explicitly. A failed inventory request prevents saving an incomplete selection.

## Storage and ownership

Disk usage sums logical file sizes and database record payloads. It deduplicates file identities and counts history and tool calls even when the workspace is empty. Shared files can count toward usage and remain after deletion. SQLite may retain pages for reuse. Total usage therefore cannot predict the increase in free disk space.

1. Open the deletion preview to inspect the membership, usage and exact workspace path. The API accepts the collection name and a current inventory revision. A changed membership, replaced directory or changed workspace inventory invalidates confirmation.
2. The server checks active work, local mounts, process references, common service, cron and web server configurations, and local Docker and Podman inventories including stopped containers. Direct references block deletion. Indirect or outside deployments can be invisible to these checks. Keep deployments outside the collection and export unpushed work before confirming.
3. OWeb deletes current members including moved-in and archived chats. It follows verified subagent spawn relations and neutral-thread mappings. A matching path alone cannot authorize a deletion. The official App Server owns native history deletion. OWeb checks the result and handles unindexed migrated subagent files only after validating their identity and parent.
4. Cleanup covers owned engine sessions, calls, hot and cold history, rollover records, image references, input receipts, thread-specific logs, notifications, collection schedules and their execution history. Other users of a shared asset or engine session keep it. A shared upload inside the directory blocks the batch.
5. OWeb checks references again before removing the collection directory, then removes the registry entry. A failure leaves the collection registered for a manual retry. Operations across providers and filesystems cannot be rolled back as a single transaction.

Detached chats, external project folders, GitHub remotes, previously stored MemoryBridge memories, independently managed backups, and global logs remain outside this operation. Shared temporary deliveries in the host output folder retain their regular expiry. Browser clients clear known drafts, queued submission recovery keys and plans after a successful deletion. A reconnect can match in-memory hashes of the most recent 2048 deleted identifiers for up to 24 hours or until a gateway restart, whichever happens first. Previously offline devices can retain local data after this window.

## Verification

Run the collection, storage, deployment and sidebar tests with disposable data. The collections smoke script uses a temporary home and an installed Codex App Server with a loopback-only test provider. It interrupts a synthetic turn, verifies that a process blocks deletion, and then checks native files, indexes and a separate deployment sentinel. It uses no production login.

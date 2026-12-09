# This fork

`main` of this fork is upstream [es617/obsidian-sync-mcp](https://github.com/es617/obsidian-sync-mcp) main at `83529a3`, release v0.15.0 (brought in with merge commits) plus the features below (the CHANGELOG is upstream's; fork features are listed here only), each merged from its own branch with a merge commit, so each one can be rebased or dropped on its own when upstream moves. Everything not listed here is upstream's.

## Features in main

| Feature | Branch merged | Upstream status |
| --- | --- | --- |
| Group commit: edits queued on one server for the same note are written together, so a busy note costs fewer revision rounds | none: upstream's code since `af88aa0`, no longer a fork feature | upstream (#73) |
| Plugins: the loader (`PLUGINS` allow-list, `PLUGIN_DIR`, symlinks, plugin dir outside `VAULT_PATH`, reserved built-in names, frozen `ctx`) is upstream's; the fork layers on it `ctx.store` (keyed by the plugin's FILE name, `plugin:new-item.mjs:<key>`), `writes: true` tools taking `op_id` (left out under `READ_ONLY`), `PluginWriteError.code`, `READ_FOLDERS` on `ctx.vault`, and the example plugin `examples/new-item.mjs` | `plugin-store-v014`, re-layered on upstream's loader in the #74 merge | upstream (#74) + fork plugin-store |
| `write_note` `create_only`, checked by CouchDB across instances | `plugin-store-v014` | not proposed yet |
| `op_id`: retried writes apply once (`OPS_DATABASE`) | `plugin-store-v014` | not proposed yet |
| `set_properties` and `append_to_section` | `note-properties-v014` | not proposed yet |
| `search_notes` matches whole words, ranks aliases/`summary`/`case` with names, `SEARCH_DEFAULT_EXCLUDE` | `search-matching-v014` | not proposed yet |
| `read_note` on a missing path suggests notes by file name or alias | `read-note-alias-suggestion-v014` | not proposed yet |
| Sync conflicts: `CONFLICT:` line on reads, `list_conflicts`, `get_conflict`, `resolve_conflict` | `conflict-surfacing-v014` | not proposed yet |
| `query_notes`: filter by frontmatter with an exact total and a keyset cursor | `query-notes-v014` | not proposed yet |
| `READ_FOLDERS`: a server-wide read scope; everything outside it reads as missing and can't be written | `read-scope-v014` | not proposed yet |
| `rename_note` (links rewritten at the revision they were read) and `delete_note` turning links to the deleted note into plain text | `rename-checked-v014` (contains `rename-note-v014` and `delete-unlink-v014`) | not proposed yet |
| Bounded session memory: idle sessions closed only when `MCP_SESSION_IDLE_TIMEOUT_SECONDS` is set (default `0`, off; the server logs at startup which applies; a session never deleted then costs about 27 KiB of heap), sessions whose `initialize` was rejected closed after a grace period, and one capped event store shared by all sessions instead of mcp-proxy's unbounded store per session, each session reading and writing it through its own view, with event ids `<stream>_<random 128-bit session key>_<that session's own sequence>` so no id tells anything about another session's ids or traffic (`src/session-lifecycle.ts`, `test:session-lifecycle`; limits below) | `fix/heap-leak-feeder-sessions` | not proposed yet |

Authentication and write permissions are upstream's: one `MCP_AUTH_TOKEN` and the server-wide `WRITE_FOLDERS`. The read scope (`READ_FOLDERS`) is server-wide too.

## Session lifecycle limits

- Activity is an authenticated `POST`: mcp-proxy does not authenticate `GET`, so an open `GET` stream does not keep its session alive, and a tool call that runs longer than `MCP_SESSION_IDLE_TIMEOUT_SECONDS` is cut when the reaper closes its session. With the timeout set high (an hour) that is accepted; in-flight requests are not tracked. A client that does not initialize again after the `404` keeps failing, which is why the timeout is off unless set.
- Only streamable-HTTP sessions (`/mcp`) are closed for being idle. Legacy `/sse` sessions are exempt: mcp-proxy routes their `POST /messages` around `authenticate`, so the reaper never sees that activity and used to close a busy `/sse` session after the timeout (its next `POST` got 400 "No active transport"). An `/sse` session ends when its `GET` response closes, which mcp-proxy already handles, so it needs no idle timeout; one whose client keeps the `GET` open forever stays open. The exemption applies only to sessions that have an id: the cleanup of sessions whose `initialize` was rejected is unchanged. The test is the same transport-shape probe as the view binding below (`_webStandardTransport`), so an SDK change that breaks it would exempt every session from the idle timeout too; the binding's warning is the tell, and `test:session-lifecycle` (scenarios `sse` and `reaped`) catches both directions.
- Each session's view is bound by replacing a private field of the SDK transport (`_webStandardTransport._eventStore`) in FastMCP's `connect` event. If an SDK update changes that shape, the binding fails closed: the server logs one warning and that session stores nothing and resumes nothing (no memory growth, no other session's messages).
- Closing a session whose `initialize` was rejected also removes it from `server.sessions`, which relies on FastMCP's `sessions` getter returning its live list (true in 3.34). If it ever returns a copy, those sessions are closed every grace period but stay listed; `test:session-lifecycle` (scenario `rejected`) catches that.
- A resumed standalone `GET` stream (`Last-Event-ID` with a `_GET_stream_...` id) gets the messages its session missed, but later server-initiated messages are not written to it; they are stored, and the next reconnect replays them. mcp-proxy's own store resumed that stream with nothing at all. Writing them live would need the SDK to unmap a resumed stream when its client leaves; it does not, and a stale mapping made every later `GET` of the session 409.
- For the same reason a resumed `POST` stream is mapped under its stream id only while the session still has an event of that stream stored; otherwise under no id. The stream part of a `Last-Event-ID` is client text, and taking it as given let one session add a never-removed mapping (about 2 KB) per `GET` with made-up stream parts. Cost: once every event of a stream has been evicted, a response still pending on it is not written to the resumed stream.

## Kept on branches, not in main

| Branch | Status | What it is |
| --- | --- | --- |
| `named-tokens-v014` | kept for later | Several named bearer tokens (`MCP_TOKENS_FILE`), each with its own write permissions. Merging it needs every write path above (including plugin tools and the linker writes of `rename_note`/`delete_note`) moved to the per-call scope, plus a test per token. |
| `desk-answer-event-v014` | kept for later | `ctx.onNoteChange` from the CouchDB changes feed, `ctx.parseFrontmatter`, and the example plugin `examples/desk-answer-webhook.mjs` (signed webhook per desk answer). |

## Harnesses (need a throwaway CouchDB)

`test:concurrency`, `test:idempotency`, `test:new-item`, `test:conflicts`, `test:delete-unlink`, `test:rename-race`, `test:read-scope`, besides upstream's `test:couchdb` and `test:smoke`. `test:session-lifecycle` needs no CouchDB (local mode).

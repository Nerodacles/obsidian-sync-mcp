# This fork

`main` of this fork is upstream [es617/obsidian-sync-mcp](https://github.com/es617/obsidian-sync-mcp) at `81398d9`, release v0.15.3 (brought in with merge commits) plus the features below (the CHANGELOG is upstream's; fork features are listed here only), each merged from its own branch with a merge commit, so each one can be rebased or dropped on its own when upstream moves. Everything not listed here is upstream's.

## Features in main

| Feature | Branch merged | Upstream status |
| --- | --- | --- |
| Group commit: edits queued on one server for the same note are written together, so a busy note costs fewer revision rounds | none: upstream's code since `af88aa0`, no longer a fork feature | upstream (#73) |
| Plugins: the loader (`PLUGINS` allow-list, `PLUGIN_DIR`, symlinks, plugin dir outside `VAULT_PATH`, reserved built-in names, frozen `ctx`) is upstream's; the fork layers on it `ctx.store` (keyed by the plugin's FILE name, `plugin:new-item.mjs:<key>`), `writes: true` tools taking `op_id` (left out under `READ_ONLY`), `PluginWriteError.code`, `READ_FOLDERS` on `ctx.vault`, and the example plugin `examples/new-item.mjs` | `plugin-store-v014`, re-layered on upstream's loader in the #74 merge | upstream (#74) + fork plugin-store |
| `write_note` `create_only`. The create underneath (one create-only put that CouchDB refuses once anyone else has saved the path, across instances and Obsidian) is upstream's since v0.15.2 (#88), which replaced the fork's own implementation | `plugin-store-v014` | parameter: not proposed yet; create check: upstream (#88) |
| `op_id`: retried writes apply once (`OPS_DATABASE`) | `plugin-store-v014` | not proposed yet |
| `set_properties` and `append_to_section` | `note-properties-v014` | not proposed yet |
| `search_notes` matches whole words, ranks aliases/`summary`/`case` with names, `SEARCH_DEFAULT_EXCLUDE` | `search-matching-v014` | not proposed yet |
| `read_note` on a missing path suggests notes by file name or alias | `read-note-alias-suggestion-v014` | not proposed yet |
| Sync conflicts: `CONFLICT:` line on reads, `list_conflicts`, `get_conflict`, `resolve_conflict` | `conflict-surfacing-v014` | not proposed yet |
| `query_notes`: filter by frontmatter with an exact total and a keyset cursor | `query-notes-v014` | not proposed yet |
| `READ_FOLDERS`: a server-wide read scope; everything outside it reads as missing and can't be written | `read-scope-v014` | not proposed yet |
| `rename_note` (links rewritten at the revision they were read) and `delete_note` turning links to the deleted note into plain text | `rename-checked-v014` (contains `rename-note-v014` and `delete-unlink-v014`) | not proposed yet |
| Bounded session memory (`MCP_SESSION_IDLE_TIMEOUT_SECONDS`, the capped event store, closing sessions whose `initialize` was rejected) and `: keepalive` comments on idle event streams (`MCP_SSE_KEEPALIVE_SECONDS`) | none: upstream's code since v0.15.1 (#81, #84), no longer a fork feature; its limits are in the README, "MCP sessions" | upstream (#81, #84) |
| `MCP_BEARER_LOCKOUT=off`: wrong static Bearer tokens are still refused and logged but never lock the route (default `on`, upstream's lockout). Its counter is one per process, shared by every static-token client, and a correct token never resets it, so with a long random token there is nothing to guess and the lockout only lets one stale client lock out every other one | none: `src/bearer-lockout.ts` wraps upstream's `bearer-guard.ts`, which stays untouched | not proposed |

Authentication and write permissions are upstream's: one `MCP_AUTH_TOKEN` and the server-wide `WRITE_FOLDERS`. Since v0.15.3 wrong static Bearer tokens lock that route out for every static-token client of the server (5 failures, then 5 s doubling up to about 43 min, see SECURITY.md); with a 64-hex `MCP_AUTH_TOKEN` a stale 64-hex token counts too. `MCP_BEARER_LOCKOUT=off` turns that lockout off (above). The read scope (`READ_FOLDERS`) is server-wide too.

## Kept on branches, not in main

| Branch | Status | What it is |
| --- | --- | --- |
| `named-tokens-v014` | kept for later | Several named bearer tokens (`MCP_TOKENS_FILE`), each with its own write permissions. Merging it needs every write path above (including plugin tools and the linker writes of `rename_note`/`delete_note`) moved to the per-call scope, plus a test per token. |
| `desk-answer-event-v014` | kept for later | `ctx.onNoteChange` from the CouchDB changes feed, `ctx.parseFrontmatter`, and the example plugin `examples/desk-answer-webhook.mjs` (signed webhook per desk answer). |

## Harnesses (need a throwaway CouchDB)

`test:concurrency`, `test:idempotency`, `test:new-item`, `test:conflicts`, `test:delete-unlink`, `test:rename-race`, `test:read-scope`, besides upstream's `test:couchdb` and `test:smoke`. Upstream's `test:session-lifecycle` needs no CouchDB (local mode).

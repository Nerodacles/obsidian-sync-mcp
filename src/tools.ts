import type { FastMCP } from "fastmcp";
import { z } from "zod";
import { makeDeepLink } from "./deeplink.js";
import { ConflictChangedError, ConflictLeafUnreadableError, NoteExistsError, NoteNotFoundError, RevisionMismatchError, UpdateRetriesExhaustedError, type ConflictLeaf, type VaultBackend } from "./vault-backend.js";
import { diffLines, unifiedDiff } from "./line-diff.js";
import { termWords, type SearchIndex } from "./search.js";
import { allowedActions, checkWrite, describeFolders, describeReadScope, describeWriteScope, type ReadScope, type WriteScope } from "./write-scope.js";
import { describeIndexState, describeListing, describeNoMatch } from "./list-format.js";
import {
    QUERY_DEFAULT_LIMIT,
    QUERY_MAX_CONDITIONS,
    QUERY_MAX_LIMIT,
    QUERY_OPS,
    QueryError,
    describeRows,
    describeTotal,
    runQuery,
    toJson,
} from "./query.js";
import { describeExcluded, describeHits, describeQuery, describeSync, type SyncStatus } from "./search-format.js";
import { fingerprint, OP_ID_PATTERN, type OpStore } from "./op-store.js";
import { appendToSection, EditRefused, setProperties } from "./structured-edits.js";
import { addAlias, noteName, rewriteLinks, unlinkLinks, type UnlinkResult } from "./rename.js";
import { BACKSLASH_FOLDER_MESSAGE } from "./note-path.js";

const debugLogging = process.env.LOG_LEVEL === "debug";

/** Runs a CouchDB catch-up before a search; undefined in local (VAULT_PATH) mode. */
export type SyncBeforeSearch = () => Promise<{ unreadable: number; error?: string }>;

export const SEARCH_MAX_HITS = 20;
/** Each term is one more regex pass over every note (synchronous), so the count is capped. */
export const SEARCH_MAX_TERMS = 20;
/** Each term is compiled into a regex; a very long one overflows the stack (~10 KB with flags iu) or blocks the event loop, so its length is capped. */
export const SEARCH_MAX_TERM_LENGTH = 200;
/** Each distinct word is one more regex pass over every note, so their number across all terms is capped too. */
export const SEARCH_MAX_WORDS = 100;

/** Trim, drop empty terms, cut each to SEARCH_MAX_TERM_LENGTH and clamp to SEARCH_MAX_TERMS — a backstop behind the schema's .max(). */
export function cleanSearchTerms(terms: string[] | undefined): string[] {
    return (terms ?? [])
        .map((t) => t.trim().slice(0, SEARCH_MAX_TERM_LENGTH))
        .filter((t) => t.length > 0)
        .slice(0, SEARCH_MAX_TERMS);
}

const WRITE_TOOLS = ["write_note", "edit_note", "set_properties", "append_to_section", "delete_note", "move_note", "rename_note", "resolve_conflict"] as const;

/**
 * edit_note rounds when another writer changes the note between its read and
 * its write (CouchDB mode): at least this many, then more until
 * EDIT_MIN_RETRY_MS has passed or 5 x this many rounds have run, whichever
 * comes first (on a fast database usually the round cap). write_note uses the
 * same budget to replace an existing note. Edits queued on one server are
 * written together (see Vault.updateNote), and every round reads and writes
 * under the note's lock, so rounds are lost only to other instances. A
 * write_note, move_note or delete_note of the note on this instance takes
 * that lock ahead of edits still queued, so it can run before them (order,
 * not rounds). A refused edit answers "Failed to edit note" and writes
 * nothing; it is never silently dropped.
 */
export const EDIT_MAX_ATTEMPTS = 10;
/** edit_note keeps retrying past EDIT_MAX_ATTEMPTS until this much time has passed or 5 x the attempts have run. */
export const EDIT_MIN_RETRY_MS = 3000;

export const NO_REVISIONS_MESSAGE =
    "expected_revision needs CouchDB mode: this vault has no revisions. Nothing was written.";

export const CONFLICTS_NEED_COUCHDB_MESSAGE =
    "Conflicts exist only in CouchDB mode: this vault has no revisions, so a note can't have two live versions.";

/**
 * First line of read_note and get_note_metadata when the note has other live
 * revision leaves in CouchDB. Agents can match on the leading "CONFLICT: ".
 */
export function conflictLine(others: number): string {
    return `CONFLICT: ${others} other live version${others === 1 ? "" : "s"} of this note; see get_conflict.`;
}

/**
 * get_conflict output bound: the diffs of all other versions together stay
 * under this many characters (shared equally between them), so the answer
 * stays inline in clients that move large tool results to a file.
 */
export const GET_CONFLICT_MAX_DIFF_CHARS = 30_000;
/** Diff lines longer than this are cut. */
export const GET_CONFLICT_MAX_LINE_CHARS = 500;

/** A Markdown fence longer than any backtick run in the text. */
function fenceFor(text: string): string {
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    return "`".repeat(Math.max(3, longest + 1));
}

function describeLeaf(leaf: ConflictLeaf): string {
    const when = leaf.mtime ? `modified ${new Date(leaf.mtime).toISOString()}` : "modified (unknown)";
    const notes = [leaf.deleted ? "a deletion (LiveSync marked the note deleted in this version)" : "", leaf.content === null ? "its text could not be read" : ""].filter(Boolean);
    return `${leaf.revision}, ${when}, ${leaf.size} bytes${notes.length ? `; ${notes.join("; ")}` : ""}`;
}


/** delete_note and rename_note: a linking note's fresh text no longer holds a link to change, so nothing is written. */
class NoLinkLeft extends Error {}

/** Apply one edit_note operation to a note's text; throws EditRefused when it can't be applied. */
export function applyEdit(existing: string, op: "append" | "prepend" | "replace", newContent: string, oldText?: string): string {
    if (op === "replace") {
        if (!oldText) throw new EditRefused("old_text is required for replace operation.");
        const idx = existing.indexOf(oldText);
        if (idx === -1) throw new EditRefused("old_text not found in note.");
        if (existing.indexOf(oldText, idx + 1) !== -1) {
            throw new EditRefused("old_text matches multiple times. Provide a longer, unique string.");
        }
        return existing.slice(0, idx) + newContent + existing.slice(idx + oldText.length);
    }
    if (op === "prepend") {
        // Insert after frontmatter if present
        const fmMatch = existing.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
        if (fmMatch) {
            const afterFm = fmMatch[0].length;
            return existing.slice(0, afterFm) + newContent + "\n" + existing.slice(afterFm);
        }
        return newContent + "\n" + existing;
    }
    return existing.endsWith("\n") ? existing + newContent : existing + "\n" + newContent;
}

export type WriteMode = "upsert" | "create" | "update";

/**
 * The write mode WRITE_FOLDERS allows for a whole-note write at `path`, or the
 * refusal to show. Whether it creates or updates depends on the note existing,
 * so the backend decides in the same step as the write.
 */
function chooseWriteMode(path: string, writeFolders: WriteScope, readFolders: ReadScope = null): { mode: WriteMode } | { denied: string } {
    const allow = allowedActions(path, writeFolders, readFolders);
    const canCreate = allow.has("create");
    const canUpdate = allow.has("update");
    if (!canCreate && !canUpdate) return { denied: checkWrite(path, "create", writeFolders, readFolders)! };
    return { mode: canCreate && canUpdate ? "upsert" : canCreate ? "create" : "update" };
}

/**
 * Why a write was refused, for a caller that reacts to it (a plugin picking
 * another path on "exists", say); the message is the answer itself.
 */
export type WriteRefusalCode = "denied" | "exists" | "not_found" | "revision_mismatch" | "unsupported" | "failed";

/** A refused or failed write: the answer to give. Nothing was written. */
export interface Refused {
    refused: string;
    code: WriteRefusalCode;
}

const refusal = (refused: string, code: WriteRefusalCode): Refused => ({ refused, code });

/**
 * The whole-note write of write_note (without expected_revision), shared with
 * plugins so both answer alike: the mode WRITE_FOLDERS allows (only "create"
 * with `createOnly`), edit_note's retry budget, and on success the search
 * index updated. Returns null when saved, else the answer to give; nothing
 * was written then.
 */
export async function writeNoteChecked(
    vault: VaultBackend,
    searchIndex: SearchIndex,
    writeFolders: WriteScope,
    path: string,
    content: string,
    createOnly = false,
    readFolders: ReadScope = null,
): Promise<Refused | null> {
    let mode: WriteMode;
    if (createOnly) {
        const denied = checkWrite(path, "create", writeFolders, readFolders);
        if (denied) return refusal(denied, "denied");
        mode = "create";
    } else {
        const choice = chooseWriteMode(path, writeFolders, readFolders);
        if ("denied" in choice) return refusal(choice.denied, "denied");
        mode = choice.mode;
    }
    let ok: boolean;
    try {
        // CouchDB mode replaces an existing note with a revision-checked put,
        // retried within edit_note's budget.
        ok = await vault.writeNote(path, content, { mode, maxAttempts: EDIT_MAX_ATTEMPTS, minRetryMs: EDIT_MIN_RETRY_MS });
    } catch (err) {
        if (err instanceof NoteExistsError) {
            // Only "create" refuses an existing note: either the folder allows no update, or createOnly asked for it.
            const denied = checkWrite(path, "update", writeFolders, readFolders);
            return refusal(denied ? `${denied} The note already exists; choose a new path.` : `Note already exists: ${path}`, "exists");
        }
        if (err instanceof NoteNotFoundError) {
            const denied = checkWrite(path, "create", writeFolders, readFolders);
            return denied ? refusal(denied, "denied") : refusal(`Note not found: ${path}`, "not_found");
        }
        if (err instanceof UpdateRetriesExhaustedError) {
            return refusal(`Failed to write note: ${path} kept changing during ${err.attempts} attempts. Nothing was written; try again.`, "failed");
        }
        throw err;
    }
    if (!ok) return refusal(`Failed to write note: ${path}`, "failed");
    searchIndex.update(path, content, Date.now());
    return null;
}

/**
 * Change a note's text with `apply`: the write path of edit_note,
 * set_properties and append_to_section, shared with plugins. Checks
 * WRITE_FOLDERS ("update"). In CouchDB mode the change is applied to the text
 * it was read with and written only if the note is still at that revision (or
 * at `expectedRevision`); when another writer got in between, `apply` runs
 * again on the new text, so it must have no side effects. In local mode the
 * note is read, changed and written back, never recreating a note deleted in
 * between. `apply` throws EditRefused to refuse with its message; any other
 * throw propagates. Updates the search index.
 */
export async function editNoteChecked(
    vault: VaultBackend,
    searchIndex: SearchIndex,
    writeFolders: WriteScope,
    path: string,
    apply: (content: string) => string,
    expectedRevision?: string,
    readFolders: ReadScope = null,
    tool = "edit",
): Promise<Refused | { content: string; revision?: string }> {
    const denied = checkWrite(path, "update", writeFolders, readFolders);
    if (denied) return refusal(denied, "denied");
    if (vault.updateNote) {
        try {
            const { content, revision, attempts } = await vault.updateNote(path, apply, { expectedRevision, maxAttempts: EDIT_MAX_ATTEMPTS, minRetryMs: EDIT_MIN_RETRY_MS });
            if (debugLogging && attempts > 1) console.log(`[tool] ${tool} applied after ${attempts} attempts`);
            searchIndex.update(path, content, Date.now());
            return { content, revision };
        } catch (err) {
            if (err instanceof EditRefused) return refusal(err.message, "failed");
            if (err instanceof NoteNotFoundError) return refusal(`Note not found: ${path}`, "not_found");
            if (err instanceof RevisionMismatchError) return refusal(describeMismatch(err), "revision_mismatch");
            if (err instanceof UpdateRetriesExhaustedError) {
                return refusal(`Failed to edit note: ${path} kept changing during ${err.attempts} attempts. Nothing was written; try again.`, "failed");
            }
            throw err;
        }
    }
    if (expectedRevision !== undefined) return refusal(NO_REVISIONS_MESSAGE, "unsupported");
    const existing = await vault.readNote(path);
    if (existing === null) return refusal(`Note not found: ${path}`, "not_found");
    let content: string;
    try {
        content = apply(existing);
    } catch (err) {
        if (err instanceof EditRefused) return refusal(err.message, "failed");
        throw err;
    }
    let ok: boolean;
    try {
        // "update": a note deleted since it was read isn't recreated.
        ok = await vault.writeNote(path, content, { mode: "update" });
    } catch (err) {
        if (err instanceof NoteNotFoundError) return refusal(`Note not found: ${path}`, "not_found");
        throw err;
    }
    if (!ok) return refusal(`Failed to edit note: ${path}`, "failed");
    searchIndex.update(path, content, Date.now());
    return { content };
}

/** delete_note's write path without unlinking (unlink=false), shared with plugins. Returns null when deleted, else the answer to give. */
export async function deleteNoteChecked(vault: VaultBackend, searchIndex: SearchIndex, writeFolders: WriteScope, path: string, readFolders: ReadScope = null): Promise<Refused | null> {
    const denied = checkWrite(path, "delete", writeFolders, readFolders);
    if (denied) return refusal(denied, "denied");
    // The sync layer reports success even when nothing existed at the
    // path, so "Deleted" would claim a cleanup that never happened.
    // readNote returns "" for an empty note and null only when absent.
    const existing = await vault.readNote(path);
    if (existing === null) return refusal(`Note not found: ${path}`, "not_found");
    if (!(await vault.deleteNote(path))) return refusal(`Failed to delete: ${path}`, "failed");
    searchIndex.remove(path);
    return null;
}

/** move_note's write path, shared with plugins. Returns null when moved, else the answer to give. */
export async function moveNoteChecked(vault: VaultBackend, searchIndex: SearchIndex, writeFolders: WriteScope, from: string, to: string, readFolders: ReadScope = null): Promise<Refused | null> {
    // A move deletes at the source and creates at the destination.
    const denied = checkWrite(from, "delete", writeFolders, readFolders) ?? checkWrite(to, "create", writeFolders, readFolders);
    if (denied) return refusal(denied, "denied");
    const content = await vault.readNote(from);
    let ok: boolean;
    try {
        ok = await vault.moveNote(from, to);
    } catch (err) {
        if (err instanceof NoteExistsError) return refusal(`A note already exists at ${to}. Choose another path.`, "exists");
        throw err;
    }
    if (!ok) return refusal(`Failed to move: ${from} → ${to}`, "failed");
    searchIndex.remove(from);
    // content === "" is an empty-but-present note: keep it indexed at the new path.
    if (content !== null) searchIndex.update(to, content, Date.now());
    return null;
}

function describeMismatch(err: RevisionMismatchError): string {
    return `Revision mismatch: ${err.path} is at revision ${err.current}, not ${err.expected}. Nothing was written; read the note again and reapply your change.`;
}

// Shaped like a CouchDB revision (`<generation>-<hex>`): the value is echoed in
// the mismatch answer, so an empty, huge or multi-line value is refused here.
const expectedRevisionParam = z
    .string()
    .min(1)
    .max(100)
    .regex(/^[1-9]\d*-[0-9a-f]+$/, "expected_revision must be a revision from read_note or get_note_metadata, like 12-3f9c...")
    .optional()
    .describe("Optional, CouchDB mode: the revision from read_note or get_note_metadata. The write only happens if the note is still at that revision; otherwise nothing is written and the current revision is returned.");

export const NO_OP_STORE_MESSAGE = "op_id needs OPS_DATABASE (CouchDB mode): this server keeps no operation records. Nothing was written.";

const opIdParam = z
    .string()
    .regex(OP_ID_PATTERN, "op_id: 1-128 characters from A-Z a-z 0-9 . _ : -")
    .optional()
    .describe("Optional idempotency key, unique per intended change (e.g. a UUID). A retry with the same op_id returns the first call's answer instead of writing again.");

/**
 * Run a write tool at most once per op_id: the first call claims the id and
 * stores its answer; a repeat gets that answer back without running.
 */
async function runOnce(opStore: OpStore, tool: string, args: Record<string, unknown>, run: () => Promise<unknown>): Promise<unknown> {
    const opId = args.op_id as string;
    const claim = await opStore.claim(opId, fingerprint(tool, args));
    if (claim.state === "done") return claim.result;
    if (claim.state === "mismatch") return `op_id ${opId} was already used for a different call (another tool or other arguments). Nothing was written; use a new op_id.`;
    if (claim.state === "pending") {
        return `op_id ${opId} was claimed at ${new Date(claim.startedAt).toISOString()} and has not finished: it is still running, or it was interrupted and its outcome is unknown. ` +
            "Nothing was done by this call. Read the note to see whether the change is there before retrying with a new op_id.";
    }
    // If the call throws, the record stays pending: the write may or may not have happened.
    const result = await run();
    await opStore.complete(opId, claim.token, typeof result === "string" ? result : JSON.stringify(result));
    return result;
}

// Claude Code persists any MCP tool result above ~50 000 characters to a file
// and hands the model a 2 kB preview instead of the text. A tool can raise its
// own threshold (hard ceiling 500 000) by declaring
// `_meta["anthropic/maxResultSizeChars"]` in its tools/list entry; text from
// such a tool is then also exempt from MAX_MCP_OUTPUT_TOKENS. See
// https://code.claude.com/docs/en/mcp#raise-the-limit-for-a-specific-tool
// read_note returns whole notes, so it declares 100 000: enough for a large
// note to arrive in one piece, small enough to keep one read inside a sane
// context budget. Other clients ignore the key.
export const READ_NOTE_MAX_RESULT_SIZE_CHARS = 100_000;

export function registerTools(
    server: FastMCP,
    vault: VaultBackend,
    searchIndex: SearchIndex,
    vaultName: string,
    readOnly = false,
    writeFolders: WriteScope = null,
    syncBeforeSearch?: SyncBeforeSearch,
    opStore?: OpStore,
    /** SEARCH_DEFAULT_EXCLUDE, parsed by parseSearchExclude: folders search_notes leaves out unless asked for. */
    searchExclude: string[] = [],
    /**
     * READ_FOLDERS, parsed by parseReadFolders. `vault` and `searchIndex` must
     * already be filtered to it (readScopedVault, SearchIndex.restrictTo); here
     * it only makes writes outside it refused before anything else is checked.
     */
    readFolders: ReadScope = null,
) {
    if (readOnly) {
        console.log(`READ_ONLY mode: write tools disabled (${WRITE_TOOLS.join(", ")}).`);
    } else if (writeFolders) {
        console.log(`WRITE_FOLDERS: writes restricted to ${describeFolders(writeFolders)}.`);
    }
    if (readFolders) console.log(`READ_FOLDERS: only ${describeReadScope(readFolders)} can be read or written; everything else reads as missing.`);
    const writeScopeNote = describeWriteScope(writeFolders);

    /**
     * Change an existing note with `apply`, which gets its current text and
     * returns the new one, or throws EditRefused. In CouchDB mode the change is
     * applied to the text it was read with and written only if the note is
     * still at that revision; when another writer got in between, it is
     * re-applied to the new text, so nobody's change is lost. `label` names the
     * change in the answer: "Note edited (<label>)". The write path is
     * editNoteChecked, the one plugins' editNote uses.
     */
    async function editExisting(tool: string, path: string, label: string, apply: (existing: string) => string, expectedRevision?: string): Promise<string> {
        const result = await editNoteChecked(vault, searchIndex, writeFolders, path, apply, expectedRevision, readFolders, tool);
        if ("refused" in result) return result.refused;
        const revisionLine = result.revision ? `\nRevision: ${result.revision}` : "";
        return `Note edited (${label}): ${path}${revisionLine}\n[Open in Obsidian](${makeDeepLink(vaultName, path)})`;
    }
    const _addTool = server.addTool.bind(server);
    server.addTool = (tool: any) => {
        // A plugin tool marked `writes: true` is treated like a built-in write tool.
        const pluginWrite = tool.writes === true;
        delete tool.writes;
        if (!readOnly && (pluginWrite || (WRITE_TOOLS as readonly string[]).includes(tool.name))) {
            tool.parameters = tool.parameters.extend({ op_id: opIdParam });
            const write = tool.execute;
            tool.execute = async (args: any, ctx: any) => {
                if (args.op_id === undefined) return write(args, ctx);
                if (!opStore) return NO_OP_STORE_MESSAGE;
                const { op_id: _opId, ...rest } = args;
                return runOnce(opStore, tool.name, args, () => write(rest, ctx));
            };
        }
        const original = tool.execute;
        tool.execute = async (args: any, ctx: any) => {
            if (debugLogging) console.log(`[tool] ${tool.name}(${JSON.stringify(args)})`);
            const start = performance.now();
            const result = await original(args, ctx);
            if (debugLogging) console.log(`[tool] ${tool.name} → ${((performance.now() - start)).toFixed(0)}ms`);
            return result;
        };
        return _addTool(tool);
    };
    server.addTool({
        name: "read_note",
        description:
            "Read the content of a note from the Obsidian vault. Returns the markdown content and a deep link to open it in Obsidian; in CouchDB mode also the note's revision, which write_note and edit_note accept as expected_revision. " +
            "For a path that doesn't exist, it says so and lists notes with that file name or alias elsewhere, if any. " +
            "When the note has other live versions in CouchDB (a sync conflict), the answer starts with a line 'CONFLICT: N other live versions of this note; see get_conflict.' and the text shown is only the version CouchDB picked.",
        _meta: { "anthropic/maxResultSizeChars": READ_NOTE_MAX_RESULT_SIZE_CHARS },
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'daily/2026-03-23.md'"),
        }),
        execute: async ({ path }) => {
            // Text and revision come from one fetch, so the revision names exactly this text.
            const revised = vault.readNoteRevision ? await vault.readNoteRevision(path) : null;
            const content = revised ? revised.content : await vault.readNote(path);
            if (content === null) {
                const suggestions = searchIndex.suggestByName(path);
                if (suggestions.length === 0) return `Note not found: ${path}`;
                const lines = suggestions.map((s) => `- ${s.path} (${s.alias !== undefined ? `alias "${s.alias}"` : "same file name"})`);
                return [`Note not found: ${path}`, "Did you mean:", ...lines].join("\n");
            }
            const deepLink = makeDeepLink(vaultName, path);
            const revisionLine = revised ? `\nRevision: ${revised.revision}` : "";
            const conflict = revised?.conflicts?.length ? `${conflictLine(revised.conflicts.length)}\n` : "";
            return `${conflict}[Open in Obsidian](${deepLink})${revisionLine}\n\n---\n\n${content}`;
        },
    });

    if (!readOnly) server.addTool({
        name: "write_note",
        description:
            "Write or update a note in the Obsidian vault. Creates the note if it doesn't exist. Replaces the entire content if it does — read first if you need to preserve existing content." + writeScopeNote,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'daily/2026-03-23.md'"),
            content: z.string().describe("Full markdown content for the note"),
            expected_revision: expectedRevisionParam,
            create_only: z
                .boolean()
                .optional()
                .describe("Only create: if a note already exists at the path, write nothing and say so. Default false (create or replace)."),
        }),
        execute: async ({ path, content, expected_revision, create_only }) => {
            if (expected_revision !== undefined && create_only) return "expected_revision names an existing note, so it can't be combined with create_only. Nothing was written.";
            if (expected_revision !== undefined) {
                // A revision names an existing note, so this is an update.
                const denied = checkWrite(path, "update", writeFolders, readFolders);
                if (denied) return denied;
                if (!vault.updateNote) return NO_REVISIONS_MESSAGE;
                try {
                    const { revision } = await vault.updateNote(path, () => content, { expectedRevision: expected_revision });
                    searchIndex.update(path, content, Date.now());
                    return `Note saved: ${path}\nRevision: ${revision}\n[Open in Obsidian](${makeDeepLink(vaultName, path)})`;
                } catch (err) {
                    if (err instanceof RevisionMismatchError) return describeMismatch(err);
                    if (err instanceof NoteNotFoundError) return `Note not found: ${path}`;
                    throw err;
                }
            }
            const refused = await writeNoteChecked(vault, searchIndex, writeFolders, path, content, create_only ?? false, readFolders);
            if (refused !== null) {
                if (create_only && refused.code === "exists") return `Note already exists: ${path}. Nothing was written (create_only); choose a new path.`;
                return refused.refused;
            }
            return `Note saved: ${path}\n[Open in Obsidian](${makeDeepLink(vaultName, path)})`;
        },
    });

    server.addTool({
        name: "list_notes",
        description: "List markdown notes in the vault with modification timestamps. Examples: list_notes(sort_by='modified', limit=10) for 10 most recent notes. list_notes(name='meeting') to find notes by name. list_notes(folder='daily') for a specific folder. list_notes(tag='project') for notes with a specific tag. Returns up to 100 notes by default.",
        parameters: z.object({
            folder: z
                .string()
                .optional()
                .describe("Folder to filter by, e.g. 'daily' or 'projects'. Omit for all notes."),
            name: z
                .string()
                .optional()
                .describe("Filter by name (case-insensitive substring match on path), e.g. 'meeting' or 'project-x'."),
            tag: z
                .string()
                .optional()
                .describe("Filter by tag, e.g. 'project' or 'daily'. Use list_tags to discover available tags."),
            sort_by: z
                .enum(["name", "modified"])
                .optional()
                .describe("Sort order: 'name' (default) or 'modified' (most recent first)."),
            modified_after: z
                .string()
                .optional()
                .describe("Only include notes modified after this ISO date, e.g. '2026-03-25' or '2026-03-25T10:00'."),
            limit: z.coerce
                .number()
                .optional()
                .describe("Max number of notes to return. Default 100."),
        }),
        execute: async ({ folder, name, tag, sort_by, modified_after, limit }) => {
            if (folder?.includes("\\")) return BACKSLASH_FOLDER_MESSAGE;
            // Use search index (works with encrypted vaults), fall back to vault
            let notes = searchIndex.listWithMtime(folder);
            let vaultTotal: number | null = searchIndex.size;
            let servedByVault = false;
            if (notes.length === 0) {
                notes = await vault.listNotesWithMtime(folder);
                servedByVault = notes.length > 0;
                // The fallback only tells us the vault total when it was unscoped.
                if (vaultTotal === 0) vaultTotal = folder ? null : notes.length;
            }
            const folderTotal = folder ? notes.length : null;
            const filters: string[] = [];
            if (name) {
                const lower = name.toLowerCase();
                notes = notes.filter((n) => n.path.toLowerCase().includes(lower));
                filters.push(`name="${name}"`);
            }
            if (tag) {
                notes = notes.filter((n) => searchIndex.getTags(n.path).includes(tag));
                filters.push(`tag="${tag}"`);
            }
            if (modified_after) {
                const cutoff = new Date(modified_after).getTime();
                if (isNaN(cutoff)) return `Invalid date format: ${modified_after}. Use ISO format like '2026-03-25'.`;
                notes = notes.filter((n) => n.mtime >= cutoff);
                filters.push(`modified_after="${modified_after}"`);
            }
            const index = { state: searchIndex.state, size: searchIndex.size, servedByVault };
            if (notes.length === 0) {
                return describeNoMatch({ vaultTotal, folder, folderTotal, filters, index });
            }
            const sortBy = sort_by === "modified" ? "modified" : "name";
            if (sortBy === "modified") {
                notes.sort((a, b) => b.mtime - a.mtime);
            }
            const cap = limit ?? 100;
            const total = notes.length;
            const capped = notes.slice(0, cap);
            const header = describeListing({
                shown: capped.length,
                matched: total,
                vaultTotal,
                folder,
                folderTotal,
                filters,
                sortBy,
                limit: cap,
                omitted: notes.slice(cap).map((n) => n.path),
                index,
            });
            const lines = capped.map((n) => {
                const deepLink = makeDeepLink(vaultName, n.path);
                const date = n.mtime ? new Date(n.mtime).toISOString().slice(0, 16) : "";
                return `- ${date} [${n.path}](${deepLink})`;
            });
            return [header, ...lines].join("\n");
        },
    });

    server.addTool({
        name: "search_notes",
        description:
            "Search note contents for terms, case-insensitive.\n" +
            "Paths, frontmatter titles, aliases and the summary and case properties are searched first and such hits rank on top, marked [path/title]; content hits follow. " +
            "Returns paths with one context line each, never the note body: call read_note on a hit before relying on it. " +
            "Give `terms` (a note matches when ANY term matches — OR, so list synonyms, field names and other-language wordings; ranked by how many terms match). " +
            "A term matches when ALL its words (split at spaces and hyphens) occur as whole words, in any order: 'garden plan' finds 'plan for the garden', 'ups' does not find 'backups', and 'site-loss' equals 'site loss'. " +
            "Filters: folder, tag, modified_after. " +
            "The first line of every response is the index status: the CouchDB sequence the index is caught up with after a catch-up run just before the search, " +
            "the server time (local zone and UTC), its age in minutes, how many notes carry content, and any documents that could not be read" +
            (searchExclude.length > 0
                ? `; folders ${searchExclude.join(", ")} are left out unless \`folder\` points inside one, and the status line says how many matching notes they held.`
                : "."),
        parameters: z.object({
            terms: z
                .array(z.string().max(SEARCH_MAX_TERM_LENGTH))
                .max(SEARCH_MAX_TERMS)
                .optional()
                .describe(`Case-insensitive words or groups of words, at most ${SEARCH_MAX_TERMS} of at most ${SEARCH_MAX_TERM_LENGTH} characters each; a note matches when any term matches, and a term matches when all its words occur. E.g. ['drag i kanban', 'kanban', 'labels på kategori'].`),
            folder: z
                .string()
                .optional()
                .describe("Folder to search in, e.g. 'projects'. Omit for the whole vault."),
            tag: z
                .string()
                .optional()
                .describe("Only notes carrying this tag, e.g. 'project'."),
            modified_after: z
                .string()
                .optional()
                .describe("Only notes modified after this ISO date, e.g. '2026-03-25' or '2026-03-25T10:00'."),
            limit: z.coerce
                .number()
                .optional()
                .describe(`Max hits to return, default and maximum ${SEARCH_MAX_HITS}.`),
        }),
        execute: async ({ terms, folder, tag, modified_after, limit }) => {
            if (folder?.includes("\\")) return BACKSLASH_FOLDER_MESSAGE;
            const cleanTerms = cleanSearchTerms(terms);
            if (cleanTerms.length === 0) {
                return "Give at least one term.";
            }
            const words = new Set(cleanTerms.flatMap(termWords)).size;
            if (words > SEARCH_MAX_WORDS) {
                return `Too many words: ${words} distinct words across all terms, at most ${SEARCH_MAX_WORDS}. Use fewer or shorter terms.`;
            }
            let modifiedAfter: number | undefined;
            if (modified_after) {
                modifiedAfter = new Date(modified_after).getTime();
                if (isNaN(modifiedAfter)) return `Invalid date format: ${modified_after}. Use ISO format like '2026-03-25'.`;
            }
            const cap = Math.max(1, Math.min(SEARCH_MAX_HITS, limit ?? SEARCH_MAX_HITS));

            // Catch up first, so a hit can never predate the vault (see main.ts).
            const sync = syncBeforeSearch ? await syncBeforeSearch() : { unreadable: 0 };
            const status: SyncStatus = {
                mode: syncBeforeSearch ? "couchdb" : "local",
                state: searchIndex.state,
                seq: searchIndex.since,
                syncedAt: searchIndex.lastSyncAt,
                now: Date.now(),
                notes: searchIndex.size,
                withContent: searchIndex.contentCount,
                unreadable: sync.unreadable,
                error: sync.error,
            };
            const { hits, total, excluded } = searchIndex.search({ terms: cleanTerms, folder, tag, modifiedAfter, exclude: searchExclude, limit: cap });
            const query = describeQuery(cleanTerms);
            const excludedNote = describeExcluded(searchExclude, folder, excluded);
            return `${describeSync(status)}${excludedNote}\n${describeHits(hits, total, query, (p) => makeDeepLink(vaultName, p))}`;
        },
    });

    const scalar = z.union([z.string().max(1000), z.number(), z.boolean()]);
    server.addTool({
        name: "query_notes",
        description:
            "Filter notes by frontmatter properties, with an exact total.\n" +
            "Reads only the metadata index, never note bodies. The first line always states how many notes match and which ones are shown, " +
            "e.g. '412 notes match; showing 1-50; next cursor: …' — pass that cursor back with the same where/sort/folder/tag for the next page. " +
            "Examples: where=[{field:'type',op:'eq',value:'recipe'},{field:'status',op:'ne',value:'done'}], sort={field:'priority'}, select=['title','status','updated']. " +
            "Operators: eq, ne, in (value is a list), contains (a list holds the value, or a text contains it; case-insensitive), exists, missing, lt, gt (numbers as numbers, ISO dates as dates, else text). " +
            "On a list property eq/in/lt/gt hold when any element does, ne when none equals; ne and missing also match notes without the field. " +
            "Pseudo-fields: path, folder (parent folder, '' at the root), tags (frontmatter and inline tags), mtime (takes an ISO date or milliseconds). " +
            "Rows show `title` as the frontmatter title or else the file name (in where/sort it is only the property). A 'Note:' second line carries index or catch-up warnings. format='json' returns {total, shown, start, next_cursor, index, warnings, rows}.",
        parameters: z.object({
            where: z
                .array(
                    z.object({
                        field: z.string().min(1).max(200).describe("Frontmatter property, or path, folder, tags, mtime."),
                        op: z.enum(QUERY_OPS),
                        value: z.union([scalar, z.array(scalar).max(100)]).optional().describe("Omit for exists/missing; a list for in."),
                    }),
                )
                .max(QUERY_MAX_CONDITIONS)
                .optional()
                .describe("Conditions, all of which must hold (AND). Omit to match every note."),
            select: z
                .array(z.string().min(1).max(200))
                .max(30)
                .optional()
                .describe("Fields to show per note besides the path. Default ['title']."),
            sort: z
                .object({
                    field: z.string().min(1).max(200),
                    order: z.enum(["asc", "desc"]).optional().describe("Default asc."),
                })
                .optional()
                .describe("One field. Notes without it come last either way; ties, and the order without a sort, by path."),
            limit: z.coerce
                .number()
                .int()
                .min(1)
                .max(QUERY_MAX_LIMIT)
                .optional()
                .describe(`Rows per page, default ${QUERY_DEFAULT_LIMIT}, at most ${QUERY_MAX_LIMIT}.`),
            cursor: z.string().max(4000).optional().describe("The `next cursor` of the previous page."),
            folder: z.string().optional().describe("Only notes in this folder and its subfolders."),
            tag: z.string().optional().describe("Only notes carrying this tag."),
            format: z.enum(["text", "json"]).optional().describe("'text' (default) or 'json' for scripts."),
        }),
        execute: async ({ where, select, sort, limit, cursor, folder, tag, format }) => {
            if (folder?.includes("\\")) return BACKSLASH_FOLDER_MESSAGE;
            const sync = syncBeforeSearch ? await syncBeforeSearch() : { unreadable: 0 };
            let res;
            try {
                res = runQuery(searchIndex.queryRecords(folder, tag), { where, select, sort, limit, cursor, folder, tag });
            } catch (err) {
                if (err instanceof QueryError) return err.message;
                throw err;
            }
            const warnings: string[] = [];
            const indexNote = describeIndexState({ state: searchIndex.state, size: searchIndex.size }).trim();
            if (indexNote) warnings.push(indexNote);
            else if (searchIndex.size === 0) warnings.push("Index: holds no notes; query_notes reads only the index.");
            if (sync.error) warnings.push(`Catch-up with the vault failed (${sync.error}); results may be stale.`);
            if (sync.unreadable > 0) warnings.push(`${sync.unreadable} document(s) could not be read and are not counted.`);
            if (res.unknownFields.length > 0) {
                warnings.push(`No note has ${res.unknownFields.map((f) => JSON.stringify(f)).join(", ")}; check the spelling with get_note_metadata.`);
            }
            if (format === "json") return toJson(res, { index: searchIndex.state, warnings });
            // Warnings get their own line, so the cursor stays the last token of the first.
            const head = warnings.length > 0 ? [describeTotal(res), `Note: ${warnings.join(" ")}`] : [describeTotal(res)];
            return [...head, ...describeRows(res.rows, (p) => makeDeepLink(vaultName, p))].join("\n");
        },
    });

    server.addTool({
        name: "list_folders",
        description:
            "List all folders in the vault. Use this to discover folder names before writing or listing notes. Returns the folder tree with note counts.",
        parameters: z.object({}),
        execute: async () => {
            let paths = searchIndex.listPaths();
            if (paths.length === 0) {
                paths = await vault.listNotes();
            }
            const folders = new Map<string, number>();
            for (const p of paths) {
                const lastSlash = p.lastIndexOf("/");
                if (lastSlash === -1) {
                    folders.set("(root)", (folders.get("(root)") ?? 0) + 1);
                } else {
                    const folder = p.slice(0, lastSlash);
                    folders.set(folder, (folders.get(folder) ?? 0) + 1);
                    // Ensure all parent folders appear in the list
                    let parent = folder;
                    while (parent.includes("/")) {
                        parent = parent.slice(0, parent.lastIndexOf("/"));
                        if (!folders.has(parent)) folders.set(parent, 0);
                    }
                }
            }
            if (folders.size === 0) {
                return "Vault is empty.";
            }
            const sorted = [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0]));
            return sorted.map(([f, count]) => `- ${f} (${count} notes)`).join("\n");
        },
    });

    server.addTool({
        name: "list_tags",
        description:
            "List all tags used in the vault, sorted by frequency. Use this to discover tags before filtering with list_notes.",
        parameters: z.object({}),
        execute: async () => {
            const tags = searchIndex.listAllTags();
            if (tags.length === 0) {
                return "No tags found in the vault.";
            }
            return tags.map(({ tag, count }) => `- #${tag} (${count} notes)`).join("\n");
        },
    });



    if (!readOnly) server.addTool({
        name: "edit_note",
        description:
            "Edit a note without rewriting it. Use 'append' (default) to add content to the end, 'prepend' to add after frontmatter, or 'replace' to swap old_text with new content. For replace, the old_text must match exactly once." + writeScopeNote,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'daily/2026-03-25.md'"),
            content: z.string().describe("Text to append, prepend, or use as replacement for old_text"),
            operation: z
                .enum(["append", "prepend", "replace"])
                .optional()
                .describe("'append' (default): add to end. 'prepend': add after frontmatter. 'replace': swap old_text with content."),
            old_text: z
                .string()
                .optional()
                .describe("Required for replace operation. Exact text to find and replace. Must match exactly once."),
            expected_revision: expectedRevisionParam,
        }),
        execute: async ({ path, content: newContent, operation, old_text, expected_revision }) => {
            const denied = checkWrite(path, "update", writeFolders, readFolders);
            if (denied) return denied;
            const op = operation ?? "append";
            return await editExisting("edit_note", path, op, (existing) => applyEdit(existing, op, newContent, old_text), expected_revision);
        },
    });

    // A frontmatter value: text, number, true/false, or a list of those.
    const propertyScalar = z.union([z.string(), z.number(), z.boolean()]);

    if (!readOnly) server.addTool({
        name: "set_properties",
        description:
            "Set or remove frontmatter properties of a note without rewriting it. Only the keys named change; every other line of the frontmatter (comments, order, quoting) and the body stay exactly as they were. Adds the frontmatter if the note has none. Lists are written as YAML block lists. Refuses a note whose frontmatter isn't valid YAML." + writeScopeNote,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'Projects/Garden plan.md'"),
            set: z
                .record(z.string(), z.union([propertyScalar, z.array(propertyScalar)]))
                .describe("Properties to add or change, e.g. {\"state\": \"done\", \"priority\": 2, \"tags\": [\"garden\"]}. Use {} to only remove."),
            remove: z.array(z.string()).optional().describe("Property names to delete. A name that isn't there is ignored."),
            expected_revision: expectedRevisionParam,
        }),
        execute: async ({ path, set, remove, expected_revision }) => {
            const denied = checkWrite(path, "update", writeFolders, readFolders);
            if (denied) return denied;
            return await editExisting("set_properties", path, "set_properties", (existing) => setProperties(existing, set, remove), expected_revision);
        },
    });

    if (!readOnly) server.addTool({
        name: "append_to_section",
        description:
            "Append one line at the end of a section: under the first heading (any level) with this text, after the section's last line and before the next heading of the same or a higher level. Headings inside code blocks don't count. If the heading is missing, nothing is written unless create_heading is true, which adds '## heading' and the line at the end of the note. Concurrent appends to one section all land." + writeScopeNote,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'Projects/Garden plan.md'"),
            heading: z.string().describe("The heading's text without the #s, e.g. 'Log' for '## Log'. Matched exactly, ignoring surrounding spaces."),
            line: z.string().describe("The line to add, e.g. '- 2026-04-01 seeds ordered'. One line: a line break inside is refused."),
            create_heading: z.boolean().optional().describe("Default false. When true and the heading is missing, add '## heading' with the line at the end of the note."),
        }),
        execute: async ({ path, heading, line, create_heading }) => {
            const denied = checkWrite(path, "update", writeFolders, readFolders);
            if (denied) return denied;
            return await editExisting("append_to_section", path, "append_to_section", (existing) => appendToSection(existing, heading, line, create_heading ?? false));
        },
    });

    if (!readOnly) server.addTool({
        name: "delete_note",
        description:
            "Delete a note from the Obsidian vault. By default the links to it are removed first: in every note that links to it, each wikilink, embed and markdown link pointing at it becomes plain text (the link's label, or the note's name); links in code, and short links several notes share, are left alone. Nothing but the note is deleted. " +
            "Not atomic: each unlinked note and the deletion are separate writes, and the answer lists every note it unlinked and every note it could not. unlink=false deletes the note only." + writeScopeNote,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note to delete"),
            unlink: z.boolean().optional().describe("Turn the links to the note in other notes into plain text before deleting it. Default true."),
        }),
        execute: async ({ path, unlink }) => {
            if (unlink === false) return (await deleteNoteChecked(vault, searchIndex, writeFolders, path, readFolders))?.refused ?? `Deleted: ${path}`;
            const denied = checkWrite(path, "delete", writeFolders, readFolders);
            if (denied) return denied;
            // The sync layer reports success even when nothing existed at the
            // path, so "Deleted" would claim a cleanup that never happened.
            // readNote returns "" for an empty note and null only when absent.
            const existing = await vault.readNote(path);
            if (existing === null) return `Note not found: ${path}`;

            // Backlinks are keyed by path and by name; the name with .md also
            // catches a markdown link written as a bare file name, and each
            // shorter tail of the path a partial one ([[Projects/Garden plan]]
            // for Work/Projects/Garden plan.md). unlinkLinks then decides which
            // of their links really resolve to the note.
            const notes = searchIndex.listPaths();
            if (!notes.some((n) => n.toLowerCase() === path.toLowerCase())) notes.push(path);
            const segments = path.split("/");
            const keys = [path, noteName(path) + ".md", ...segments.slice(1, -1).map((_, i) => segments.slice(i + 1).join("/"))];
            const linkers = [...new Set(keys.flatMap((k) => searchIndex.getBacklinks(k)))]
                .filter((p) => p.toLowerCase() !== path.toLowerCase())
                .sort();
            let unlinkedNotes = 0;
            let unlinkedLinks = 0;
            let skipped = 0;
            let unchanged = 0;
            const details: string[] = [];
            const unlinkedPaths: string[] = [];
            for (const linker of linkers) {
                const ctx = { target: path, notes, source: linker };
                try {
                    const text = await vault.readNote(linker);
                    if (text === null) {
                        skipped++;
                        details.push(`- Not unlinked: ${linker}, the note is gone`);
                        continue;
                    }
                    const first = unlinkLinks(text, ctx);
                    const leftovers = describeLeftovers(first);
                    if (first.unlinked === 0) {
                        unchanged++;
                        details.push(`- Unchanged: ${linker}, no link in it needs removing${leftovers}`);
                        continue;
                    }
                    const refused = checkWrite(linker, "update", writeFolders, readFolders);
                    if (refused) {
                        skipped++;
                        details.push(`- Not unlinked: ${linker} (${plural(first.unlinked, "link")}), no update permission: ${refused}`);
                        continue;
                    }
                    let result = first;
                    if (vault.updateNote) {
                        // CouchDB mode: written only at the revision it was read
                        // at, re-applied to the newer text when another writer
                        // got in between, so no concurrent edit is overwritten.
                        try {
                            await vault.updateNote(linker, (fresh) => {
                                result = unlinkLinks(fresh, ctx);
                                if (result.unlinked === 0) throw new NoLinkLeft();
                                return result.content;
                            }, { maxAttempts: EDIT_MAX_ATTEMPTS, minRetryMs: EDIT_MIN_RETRY_MS });
                        } catch (err) {
                            if (err instanceof NoLinkLeft) {
                                unchanged++;
                                details.push(`- Unchanged: ${linker}, its links were removed by another writer${describeLeftovers(result)}`);
                                continue;
                            }
                            throw err;
                        }
                    } else if (!(await vault.writeNote(linker, first.content, { mode: "update" }))) {
                        skipped++;
                        details.push(`- Not unlinked: ${linker} (${plural(first.unlinked, "link")}), the write failed`);
                        continue;
                    }
                    searchIndex.update(linker, result.content, Date.now());
                    unlinkedNotes++;
                    unlinkedLinks += result.unlinked;
                    unlinkedPaths.push(linker);
                    details.push(`- Unlinked: ${linker} (${plural(result.unlinked, "link")})${describeLeftovers(result)}`);
                } catch (err) {
                    skipped++;
                    const why = err instanceof NoteNotFoundError
                        ? "the note is gone"
                        : err instanceof UpdateRetriesExhaustedError
                            ? `it kept changing during ${err.attempts} attempts`
                            : `error: ${(err as Error).message}`;
                    details.push(`- Not unlinked: ${linker}, ${why}`);
                }
            }

            const ok = await vault.deleteNote(path);
            if (ok) searchIndex.remove(path);
            const lines = [ok ? `Deleted: ${path}` : `Failed to delete: ${path}`];
            if (linkers.length > 0) {
                lines.push(`Links: ${plural(unlinkedLinks, "link")} turned into plain text in ${plural(unlinkedNotes, "note")}; ${skipped} not unlinked; ${unchanged} unchanged.`);
                if (!ok && unlinkedNotes > 0) {
                    lines.push(`The note is still there, but the links to it in ${unlinkedPaths.join(", ")} are already plain text.`);
                }
            }
            // A failed delete with no linking note found has no list for the index state to qualify (and then
            // answers exactly as delete_note unlink=false and a plugin's deleteNote do).
            if (searchIndex.state !== "ready" && (ok || linkers.length > 0)) {
                lines.push(`The search index is still ${searchIndex.state}, so notes linking to ${path} may be missing from this list.`);
            }
            lines.push(...details);
            return lines.join("\n");
        },
    });

    if (!readOnly) server.addTool({
        name: "move_note",
        description:
            "Move or rename a note. Use this to rename a note within the same folder, move it to a different folder, or both at once. Creates destination folders automatically. Never replaces an existing note at the destination." + writeScopeNote,
        parameters: z.object({
            from: z.string().describe("Current path, e.g. 'daily/old-name.md'"),
            to: z.string().describe("New path, e.g. 'projects/new-name.md'"),
        }),
        execute: async ({ from, to }) => {
            const refused = await moveNoteChecked(vault, searchIndex, writeFolders, from, to, readFolders);
            if (refused !== null) return refused.refused;
            return `Moved: ${from} → ${to}\n[Open in Obsidian](${makeDeepLink(vaultName, to)})`;
        },
    });

    if (!readOnly) server.addTool({
        name: "rename_note",
        description:
            "Rename or move a note and update the links to it. Moves the note like move_note (never onto an existing note), then rewrites, in every note that links to it, the wikilinks, embeds and markdown links that point at the old path, keeping each link's label, heading, block reference and style; links in code are left alone. " +
            "By default the old name is also added to the note's frontmatter `aliases`. " +
            "Not atomic: the rename and each rewritten note are separate writes, and the answer lists every note it rewrote and every note it could not, with counts." + writeScopeNote,
        parameters: z.object({
            from: z.string().describe("Current path, e.g. 'Projects/Garden plan.md'"),
            to: z.string().describe("New path, e.g. 'Projects/Garden/Spring planting.md'"),
            update_links: z.boolean().optional().describe("Rewrite the links in other notes. Default true."),
            keep_alias: z.boolean().optional().describe("Add the old name to the moved note's frontmatter aliases. Default true."),
        }),
        execute: async ({ from, to, update_links, keep_alias }) => {
            // The note itself: the same checks as move_note.
            const denied = checkWrite(from, "delete", writeFolders, readFolders) ?? checkWrite(to, "create", writeFolders, readFolders);
            if (denied) return denied;
            const content = await vault.readNote(from);
            if (content === null) return `Note not found: ${from}`;
            // Linkers are taken before the index forgets the old path. Backlinks
            // are keyed by path and by name; the name with .md also catches a
            // markdown link written as a bare file name.
            const notesBefore = searchIndex.listPaths();
            const linkers = update_links === false
                ? []
                : [...new Set([...searchIndex.getBacklinks(from), ...searchIndex.getBacklinks(noteName(from) + ".md")])]
                    .filter((p) => p.toLowerCase() !== from.toLowerCase())
                    .sort();
            let ok: boolean;
            try {
                ok = await vault.moveNote(from, to);
            } catch (err) {
                if (err instanceof NoteExistsError) return `A note already exists at ${to}. Nothing was renamed or rewritten.`;
                throw err;
            }
            if (!ok) return `Failed to move: ${from} → ${to}. Nothing was rewritten.`;
            searchIndex.remove(from);
            const lines = [`Renamed: ${from} → ${to}`];

            // The moved note: its own links to itself, and the alias. Both
            // count as part of creating it at the destination.
            let moved = content;
            let selfLinks = 0;
            if (update_links !== false) {
                const self = rewriteLinks(content, { from, to, notesBefore, sourceBefore: from, sourceAfter: to });
                moved = self.content;
                selfLinks = self.rewritten;
            }
            const oldName = noteName(from);
            let aliasLine: string | null = null;
            if (keep_alias !== false && oldName.toLowerCase() !== noteName(to).toLowerCase()) {
                const alias = addAlias(moved, oldName);
                if (alias.status === "added") {
                    moved = alias.content;
                    aliasLine = `Alias added to ${to}: ${oldName}`;
                } else if (alias.status === "present") {
                    aliasLine = `Alias already present in ${to}: ${oldName}`;
                } else {
                    aliasLine = `Alias not added to ${to}: its frontmatter isn't valid YAML (${alias.reason})`;
                }
            }
            if (moved !== content && !(await vault.writeNote(to, moved, { mode: "update" }).catch(() => false))) {
                aliasLine = `Not updated: ${to} (alias and links to itself), the write failed`;
                selfLinks = 0;
                moved = content;
            }
            // Indexed once: a second update in the same millisecond would be ignored.
            searchIndex.update(to, moved, Date.now());
            if (aliasLine) lines.push(aliasLine);
            if (selfLinks > 0) lines.push(`Rewritten: ${to} (${plural(selfLinks, "link")} to itself)`);

            let rewrittenNotes = 0;
            let rewrittenLinks = 0;
            let skipped = 0;
            let unchanged = 0;
            const details: string[] = [];
            for (const path of linkers) {
                try {
                    const text = await vault.readNote(path);
                    if (text === null) {
                        skipped++;
                        details.push(`- Not rewritten: ${path}, the note is gone`);
                        continue;
                    }
                    const ctx = { from, to, notesBefore, sourceBefore: path, sourceAfter: path };
                    const first = rewriteLinks(text, ctx);
                    const ambiguousOf = (r: { ambiguous: number }) => r.ambiguous > 0 ? `; ${plural(r.ambiguous, "link")} left as written, since several notes share that name` : "";
                    if (first.rewritten === 0) {
                        unchanged++;
                        details.push(`- Unchanged: ${path}, no link in it needs rewriting${ambiguousOf(first)}`);
                        continue;
                    }
                    const refused = checkWrite(path, "update", writeFolders, readFolders);
                    if (refused) {
                        skipped++;
                        details.push(`- Not rewritten: ${path} (${plural(first.rewritten, "link")}), no update permission: ${refused}`);
                        continue;
                    }
                    let result = first;
                    if (vault.updateNote) {
                        // CouchDB mode: written only at the revision it was read
                        // at, re-applied to the newer text when another writer
                        // got in between, so no concurrent edit is overwritten.
                        try {
                            await vault.updateNote(path, (fresh) => {
                                result = rewriteLinks(fresh, ctx);
                                if (result.rewritten === 0) throw new NoLinkLeft();
                                return result.content;
                            }, { maxAttempts: EDIT_MAX_ATTEMPTS, minRetryMs: EDIT_MIN_RETRY_MS });
                        } catch (err) {
                            if (err instanceof NoLinkLeft) {
                                unchanged++;
                                details.push(`- Unchanged: ${path}, its links were changed by another writer${ambiguousOf(result)}`);
                                continue;
                            }
                            throw err;
                        }
                    } else if (!(await vault.writeNote(path, first.content, { mode: "update" }))) {
                        skipped++;
                        details.push(`- Not rewritten: ${path} (${plural(first.rewritten, "link")}), the write failed`);
                        continue;
                    }
                    searchIndex.update(path, result.content, Date.now());
                    rewrittenNotes++;
                    rewrittenLinks += result.rewritten;
                    details.push(`- Rewritten: ${path} (${plural(result.rewritten, "link")})${ambiguousOf(result)}`);
                } catch (err) {
                    skipped++;
                    const why = err instanceof NoteNotFoundError
                        ? "the note is gone"
                        : err instanceof UpdateRetriesExhaustedError
                            ? `it kept changing during ${err.attempts} attempts`
                            : `error: ${(err as Error).message}`;
                    details.push(`- Not rewritten: ${path}, ${why}`);
                }
            }
            if (update_links === false) {
                lines.push("Links: not updated (update_links=false).");
            } else {
                lines.push(`Links: ${plural(rewrittenLinks, "link")} rewritten in ${plural(rewrittenNotes, "note")}; ${skipped} not rewritten; ${unchanged} unchanged.`);
                if (searchIndex.state !== "ready") {
                    lines.push(`The search index is still ${searchIndex.state}, so notes linking to ${from} may be missing from this list.`);
                }
            }
            lines.push(...details);
            lines.push(`[Open in Obsidian](${makeDeepLink(vaultName, to)})`);
            return lines.join("\n");
        },
    });

    server.addTool({
        name: "get_note_metadata",
        description:
            "Get metadata about a note without reading its full content. Returns frontmatter, tags, outgoing links, backlinks (notes that link to this one), size, and timestamps. Use this to navigate the knowledge graph. " +
            "Starts with a 'CONFLICT: ' line, as read_note does, when the note has other live versions in CouchDB.",
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'projects/my-project.md'"),
        }),
        execute: async ({ path }) => {
            const meta = await vault.getMetadata(path);
            if (!meta) {
                return `Note not found: ${path}`;
            }
            const deepLink = makeDeepLink(vaultName, path);
            const lines = [
                ...(meta.conflicts?.length ? [conflictLine(meta.conflicts.length)] : []),
                `**${path}**`,
                `Size: ${meta.size} bytes`,
                `Created: ${new Date(meta.ctime).toISOString()}`,
                `Modified: ${new Date(meta.mtime).toISOString()}`,
            ];
            if (meta.revision) lines.push(`Revision: ${meta.revision}`);
            if (meta.frontmatterError) {
                lines.push(`\nFrontmatter: not read, it isn't valid YAML (${meta.frontmatterError})`);
            }
            if (Object.keys(meta.frontmatter).length > 0) {
                lines.push(`\nFrontmatter:`);
                for (const [k, v] of Object.entries(meta.frontmatter)) {
                    lines.push(`  ${k}: ${v}`);
                }
            }
            if (meta.tags.length > 0) {
                lines.push(`\nTags: ${meta.tags.map((t) => `#${t}`).join(", ")}`);
            }
            if (meta.links.length > 0) {
                lines.push(`\nOutgoing links: ${meta.links.join(", ")}`);
            }
            const backlinks = searchIndex.getBacklinks(path);
            if (backlinks.length > 0) {
                lines.push(`\nBacklinks: ${backlinks.join(", ")}`);
            }
            lines.push(`\n[Open in Obsidian](${deepLink})`);
            return lines.join("\n");
        },
    });

    server.addTool({
        name: "list_conflicts",
        description:
            "List notes that have more than one live version in CouchDB (a sync conflict, e.g. an Obsidian edit racing an agent edit), with how many other versions each has. " +
            "Reads no note text. Use get_conflict on a listed note to see the versions and resolve_conflict to settle it.",
        parameters: z.object({
            folder: z.string().optional().describe("Folder to list, e.g. 'projects'. Omit for the whole vault."),
        }),
        execute: async ({ folder }) => {
            if (!vault.listConflicts) return CONFLICTS_NEED_COUCHDB_MESSAGE;
            if (folder?.includes("\\")) return BACKSLASH_FOLDER_MESSAGE;
            const { conflicts, unreadable } = await vault.listConflicts(folder);
            const scope = folder ? ` in ${folder.replace(/\/+$/, "")}/` : "";
            const unreadableLine = unreadable ? `\n${unreadable} conflicted document${unreadable === 1 ? "" : "s"} could not be read (path not decryptable) and ${unreadable === 1 ? "is" : "are"} not listed.` : "";
            if (conflicts.length === 0) return `No conflicted notes${scope}.${unreadableLine}`;
            const lines = conflicts.map((c) =>
                `- [${c.path}](${makeDeepLink(vaultName, c.path)}): ${c.conflicts.length} other live version${c.conflicts.length === 1 ? "" : "s"}, winner ${c.revision}`);
            return [`${conflicts.length} conflicted note${conflicts.length === 1 ? "" : "s"}${scope}:`, ...lines].join("\n") + unreadableLine;
        },
    });

    server.addTool({
        name: "get_conflict",
        description:
            "Show a note's conflicting versions (CouchDB mode): the winner, which read_note shows, and every other live version as a line diff against the winner, each with its revision. " +
            "The 'Leaves:' line is what resolve_conflict expects as expected_leaves. " +
            `Diffs are cut to ${GET_CONFLICT_MAX_DIFF_CHARS} characters in total; pass revision to get one version's full text.`,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'projects/my-project.md'"),
            revision: z.string().optional().describe("Optional: one version's revision from a previous get_conflict; returns that version's full text instead of the diffs."),
        }),
        execute: async ({ path, revision }) => {
            if (!vault.getConflict) return CONFLICTS_NEED_COUCHDB_MESSAGE;
            const detail = await vault.getConflict(path);
            if (!detail) return `Note not found: ${path}`;
            const leaves = [detail.winner, ...detail.others];
            if (revision !== undefined) {
                const leaf = leaves.find((l) => l.revision === revision);
                if (!leaf) return `${path} has no live version ${revision}. Live versions: ${leaves.map((l) => l.revision).join(",")}`;
                if (leaf.content === null) return `Version ${describeLeaf(leaf)}`;
                return `Version ${describeLeaf(leaf)}\n\n---\n\n${leaf.content}`;
            }
            if (detail.others.length === 0) return `No conflict: ${path} has one live version (revision ${detail.winner.revision}).`;
            const out = [
                `Conflict: ${path} has ${leaves.length} live versions.`,
                `Leaves: ${leaves.map((l) => l.revision).join(",")}`,
                `Winner (what read_note shows): ${describeLeaf(detail.winner)}`,
            ];
            const budget = Math.floor(GET_CONFLICT_MAX_DIFF_CHARS / detail.others.length);
            for (const leaf of detail.others) {
                out.push("", `Other version: ${describeLeaf(leaf)}`);
                if (leaf.content === null || detail.winner.content === null) {
                    out.push("No diff: a version's text could not be read.");
                    continue;
                }
                const { lines, omitted } = unifiedDiff(diffLines(detail.winner.content, leaf.content), { maxChars: budget, maxLineChars: GET_CONFLICT_MAX_LINE_CHARS });
                if (lines.length === 0 && omitted === 0) {
                    out.push("Same text as the winner.");
                    continue;
                }
                const body = [`--- ${detail.winner.revision} (winner)`, `+++ ${leaf.revision}`, ...lines].join("\n");
                const fence = fenceFor(body);
                out.push(`${fence}diff`, body, fence);
                if (omitted) out.push(`${omitted} more diff line${omitted === 1 ? "" : "s"} not shown; get_conflict with revision="${leaf.revision}" prints this version in full.`);
            }
            out.push(
                "",
                `To resolve: resolve_conflict with expected_leaves="${leaves.map((l) => l.revision).join(",")}" and either keep="<revision>" (that version's text, unchanged) or content="<merged text>". Every other version is then deleted.`,
                `[Open in Obsidian](${makeDeepLink(vaultName, path)})`,
            );
            return out.join("\n");
        },
    });

    if (!readOnly) server.addTool({
        name: "resolve_conflict",
        description:
            "Settle a note's sync conflict (CouchDB mode): keep one version's text as it is (keep), or write merged text (content); either becomes the note's new revision and every other version is deleted. " +
            "Pass the 'Leaves:' line of get_conflict as expected_leaves: if the versions changed since, nothing is written." + writeScopeNote,
        parameters: z.object({
            path: z.string().describe("Vault-relative path to the note, e.g. 'projects/my-project.md'"),
            expected_leaves: z.string().describe("The comma-separated revisions from the 'Leaves:' line of get_conflict."),
            keep: z.string().optional().describe("The revision of the version to keep unchanged. Give keep or content, not both."),
            content: z.string().optional().describe("Merged full markdown text to write. Give keep or content, not both."),
        }),
        execute: async ({ path, expected_leaves, keep, content }) => {
            const denied = checkWrite(path, "update", writeFolders, readFolders);
            if (denied) return denied;
            if (!vault.resolveConflict) return CONFLICTS_NEED_COUCHDB_MESSAGE;
            if ((keep === undefined) === (content === undefined)) return "Give exactly one of keep or content. Nothing was written.";
            const expected = expected_leaves.split(",").map((r) => r.trim()).filter(Boolean);
            if (keep !== undefined && !expected.includes(keep)) return `keep must be one of the revisions in expected_leaves (${expected.join(",")}). Nothing was written.`;
            let result;
            try {
                result = await vault.resolveConflict(path, expected, keep !== undefined ? { keep } : { content: content! });
            } catch (err) {
                if (err instanceof NoteNotFoundError) return `Note not found: ${path}`;
                if (err instanceof ConflictChangedError) {
                    return `The versions of ${path} changed since get_conflict: live now ${err.current.join(",") || "(none)"}, not ${err.expected.join(",")}. Nothing was written; call get_conflict again.`;
                }
                if (err instanceof ConflictLeafUnreadableError) return `${err.message}. Nothing was written.`;
                throw err;
            }
            if (result.removed.length === 0 && result.content === null && result.remaining.length === 0) {
                return `No conflict: ${path} has one live version (revision ${result.revision}). Nothing was written.`;
            }
            if (result.content !== null) searchIndex.update(path, result.content, Date.now());
            const lines = [
                `${result.remaining.length ? "Conflict partly resolved" : "Conflict resolved"}: ${path}`,
                `Revision: ${result.revision}`,
                `Removed ${result.removed.length} other version${result.removed.length === 1 ? "" : "s"}${result.removed.length ? `: ${result.removed.join(",")}` : ""}`,
            ];
            if (result.remaining.length) lines.push(`Still live: ${result.remaining.join(",")} (changed while resolving); call get_conflict again.`);
            lines.push(`[Open in Obsidian](${makeDeepLink(vaultName, path)})`);
            return lines.join("\n");
        },
    });
}

/** What unlinkLinks left as written, for a delete_note answer line. */
function describeLeftovers(result: UnlinkResult): string {
    const parts: string[] = [];
    if (result.ambiguous > 0) parts.push(`${plural(result.ambiguous, "link")} left as written, since several notes share that name`);
    if (result.frontmatterKept > 0) parts.push(`${plural(result.frontmatterKept, "link")} in the frontmatter left as written, since removing them would break its YAML`);
    return parts.length > 0 ? "; " + parts.join("; ") : "";
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

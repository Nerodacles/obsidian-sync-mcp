// Upstream refuses a backslash in note paths and folder arguments (#76).
// These cover the fork's tools and plugin writes, which reach the vault
// through the same backends and must be refused the same way.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalVault } from "./vault-local.js";
import { SearchIndex } from "./search.js";
import { parseWriteFolders } from "./write-scope.js";
import { registerTools } from "./tools.js";
import { loadPlugins, trackToolNames } from "./plugins.js";
import { parseReadFolders, readScopedVault, isReadable } from "./read-scope.js";
import { BACKSLASH_FOLDER_MESSAGE } from "./note-path.js";
import type { VaultBackend } from "./vault-backend.js";

const REFUSED = /use '\/' to separate folders \(backslashes are not allowed\)/;

const PLUGIN = `
export default function register(ctx) {
    const { z } = ctx;
    ctx.addTool({
        name: "put_note",
        description: "Write a note.",
        parameters: z.object({ path: z.string(), content: z.string(), createOnly: z.boolean().optional() }),
        execute: async ({ path, content, createOnly }) => { await ctx.vault.writeNote(path, content, { createOnly }); return "written"; },
    });
    ctx.addTool({
        name: "touch_note",
        description: "Append to a note.",
        parameters: z.object({ path: z.string() }),
        execute: async ({ path }) => { await ctx.vault.editNote(path, (t) => t + "!"); return "edited"; },
    });
    ctx.addTool({
        name: "drop_note",
        description: "Delete a note.",
        parameters: z.object({ path: z.string() }),
        execute: async ({ path }) => { await ctx.vault.deleteNote(path); return "deleted"; },
    });
    ctx.addTool({
        name: "shift_note",
        description: "Move a note.",
        parameters: z.object({ from: z.string(), to: z.string() }),
        execute: async ({ from, to }) => { await ctx.vault.moveNote(from, to); return "moved"; },
    });
}
`;

/** The answer, or the message of the error the tool threw (FastMCP shows that one to the agent). */
async function answer(p: Promise<string>): Promise<string> {
    try {
        return await p;
    } catch (err) {
        return (err as Error).message;
    }
}

describe("backslash paths in the fork's tools (#76)", () => {
    let dir: string;
    before(async () => {
        dir = await mkdtemp(join(tmpdir(), "backslash-"));
    });
    after(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    const NOTE = "---\nstatus: open\n---\n# Plan\n\n## Log\n- first\n";
    const LINKER = "See [[Plan]] and [p](MCP/Plan.md).\n";

    async function setup({ writeFolders = "MCP,Journal", wrap }: { writeFolders?: string; wrap?: (v: VaultBackend) => VaultBackend } = {}) {
        const root = await mkdtemp(join(dir, "v-"));
        const local = new LocalVault(root);
        const searchIndex = new SearchIndex();
        const notes: Record<string, string> = { "MCP/Plan.md": NOTE, "Journal/Monday.md": LINKER };
        for (const [path, content] of Object.entries(notes)) {
            await local.writeNote(path, content);
            searchIndex.update(path, content, Date.now());
        }
        searchIndex.state = "ready";
        const vault = wrap ? wrap(local) : local;
        const tools: any[] = [];
        const server = { addTool: (t: any) => { tools.push(t); } };
        const toolNames = trackToolNames(server);
        const scope = parseWriteFolders(writeFolders);
        registerTools(server as any, vault, searchIndex, "vault", false, scope);
        const call = (name: string, args: any): Promise<string> => {
            const tool = tools.find((t) => t.name === name);
            assert.ok(tool, `${name} registered`);
            return answer(tool.execute(tool.parameters.parse(args), {}));
        };
        const loadPlugin = async () => {
            const pluginDir = await mkdtemp(join(dir, "p-"));
            await writeFile(join(pluginDir, "paths.mjs"), PLUGIN);
            await loadPlugins(pluginDir, { kind: "all" }, { server, toolNames, vault, searchIndex, vaultName: "vault", readOnly: false, writeFolders: scope });
        };
        /** Nothing written: both notes as seeded, and no file named with a backslash anywhere. */
        const untouched = async () => {
            assert.equal(await local.readNote("MCP/Plan.md"), NOTE);
            assert.equal(await local.readNote("Journal/Monday.md"), LINKER);
            const names = await readdir(root, { recursive: true });
            assert.deepEqual(names.filter((n) => n.includes("\\")), [], "no file named with a backslash");
            assert.deepEqual(names.filter((n) => n.endsWith(".md")).sort(), ["Journal/Monday.md", "MCP/Plan.md"]);
        };
        return { local, searchIndex, call, loadPlugin, untouched };
    }

    it("rename_note to a backslash path is refused, and nothing is moved, rewritten or aliased", async () => {
        const { call, untouched } = await setup();
        for (const to of ["MCP\\Renamed.md", "MCP/sub\\Renamed.md", "Journal\\Plan.md"]) {
            assert.match(await call("rename_note", { from: "MCP/Plan.md", to }), REFUSED, to);
        }
        await untouched();
    });

    it("rename_note from a backslash spelling of an existing note is refused", async () => {
        const { call, untouched } = await setup();
        assert.match(await call("rename_note", { from: "MCP\\Plan.md", to: "MCP/Renamed.md" }), REFUSED);
        await untouched();
    });

    it("delete_note on a backslash spelling is refused before any linker is unlinked", async () => {
        const { call, untouched } = await setup();
        assert.match(await call("delete_note", { path: "MCP\\Plan.md" }), REFUSED);
        await untouched();
    });

    it("set_properties and append_to_section on a backslash path are refused", async () => {
        const { call, untouched } = await setup();
        assert.match(await call("set_properties", { path: "MCP\\Plan.md", set: { status: "done" } }), REFUSED);
        assert.match(await call("append_to_section", { path: "MCP\\Plan.md", heading: "Log", line: "- second" }), REFUSED);
        assert.match(await call("append_to_section", { path: "MCP\\New.md", heading: "Log", line: "- x", create_heading: true }), REFUSED);
        await untouched();
    });

    it("plugin writes through ctx.vault with a backslash are refused with the same message", async () => {
        const { call, loadPlugin, untouched } = await setup();
        await loadPlugin();
        assert.match(await call("put_note", { path: "MCP\\x.md", content: "x" }), REFUSED);
        assert.match(await call("put_note", { path: "MCP\\y.md", content: "y", createOnly: true }), REFUSED);
        assert.match(await call("put_note", { path: "MCP\\Plan.md", content: "replaced" }), REFUSED);
        assert.match(await call("touch_note", { path: "MCP\\Plan.md" }), REFUSED);
        assert.match(await call("drop_note", { path: "MCP\\Plan.md" }), REFUSED);
        assert.match(await call("shift_note", { from: "MCP/Plan.md", to: "MCP\\Moved.md" }), REFUSED);
        await untouched();
    });

    it("query_notes and list_conflicts refuse a folder with a backslash instead of listing nothing", async () => {
        const conflicts = (v: VaultBackend) => ({ ...v, listConflicts: async () => ({ conflicts: [], unreadable: 0 }) }) as VaultBackend;
        const { call } = await setup({ wrap: conflicts });
        assert.equal(await call("query_notes", { folder: "MCP\\sub" }), BACKSLASH_FOLDER_MESSAGE);
        assert.equal(await call("list_conflicts", { folder: "MCP\\sub" }), BACKSLASH_FOLDER_MESSAGE);
        assert.match(await call("query_notes", { folder: "MCP" }), /^1 note matches/);
        assert.equal(await call("list_conflicts", { folder: "MCP" }), "No conflicted notes in MCP/.");
    });

    it("READ_FOLDERS: no backslash spelling serves a hidden note, and a visible one gets the refusal", async () => {
        const scope = parseReadFolders("Journal");
        const { call, untouched } = await setup({ writeFolders: "/", wrap: (v) => readScopedVault(v, scope) });
        for (const path of ["MCP\\Plan.md", "MCP/Plan.md", "mcp\\Plan.md"]) {
            const read = await call("read_note", { path });
            assert.doesNotMatch(read, /# Plan/, path);
            assert.equal(read, `Note not found: ${path}`, path);
        }
        assert.match(await call("write_note", { path: "MCP\\Plan.md", content: "x" }), /outside the folders this server can read/);
        assert.match(await call("read_note", { path: "Journal\\Monday.md" }), REFUSED);
        assert.match(await call("write_note", { path: "Journal\\Tuesday.md", content: "x" }), REFUSED);
        assert.equal(isReadable("Journal\\Monday.md", scope), true, "the matcher folds '\\' like WRITE_FOLDERS; the backend refuses the path");
        await untouched();
    });
});

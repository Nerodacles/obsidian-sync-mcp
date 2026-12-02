import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BoundedEventStore, SessionReaper, type ReapableSession } from "./session-lifecycle.js";

const msg = (id: number, text = "x") => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });

describe("BoundedEventStore", () => {
    it("caps the number of events, evicting the oldest", async () => {
        const store = new BoundedEventStore({ maxEvents: 3, maxBytes: 1 << 20 });
        const ids: string[] = [];
        for (let i = 0; i < 10; i++) ids.push(await store.storeEvent("s", msg(i)));
        assert.equal(store.size, 3);
        const sent: string[] = [];
        await store.replayEventsAfter(ids[0], { send: async (id) => { sent.push(id); } });
        assert.deepEqual(sent, ids.slice(7));
    });

    it("caps the approximate bytes, evicting the oldest", async () => {
        const store = new BoundedEventStore({ maxEvents: 1000, maxBytes: 10_000 });
        for (let i = 0; i < 50; i++) await store.storeEvent("s", msg(i, "y".repeat(1000)));
        assert.ok(store.bytes <= 10_000, `bytes ${store.bytes}`);
        assert.ok(store.size >= 9 && store.size <= 10, `size ${store.size}`);
    });

    it("never keeps a single event larger than the byte cap", async () => {
        const store = new BoundedEventStore({ maxEvents: 10, maxBytes: 100 });
        await store.storeEvent("s", msg(1));
        const big = await store.storeEvent("s", msg(2, "z".repeat(500)));
        assert.equal(store.size, 1, "the small event is not evicted by a refused big one");
        let sent = 0;
        await store.replayEventsAfter(big, { send: async () => { sent++; } });
        assert.equal(sent, 0);
    });

    it("replays only later events of the same stream", async () => {
        const store = new BoundedEventStore({ maxEvents: 100, maxBytes: 1 << 20 });
        const a1 = await store.storeEvent("a", msg(1));
        await store.storeEvent("b", msg(2));
        const a3 = await store.storeEvent("a", msg(3));
        const a4 = await store.storeEvent("a", msg(4));
        const sent: string[] = [];
        const stream = await store.replayEventsAfter(a1, { send: async (id) => { sent.push(id); } });
        assert.equal(stream, "a");
        assert.deepEqual(sent, [a3, a4]);
    });

    it("an evicted id still names its stream and replays what is left of it", async () => {
        const store = new BoundedEventStore({ maxEvents: 2, maxBytes: 1 << 20 });
        const first = await store.storeEvent("_GET_stream", msg(1));
        await store.storeEvent("_GET_stream", msg(2));
        await store.storeEvent("other", msg(3));
        const a4 = await store.storeEvent("_GET_stream", msg(4));
        assert.equal(store.size, 2);
        assert.equal(await store.getStreamIdForEventId(first), "_GET_stream");
        const sent: string[] = [];
        assert.equal(await store.replayEventsAfter(first, { send: async (id) => { sent.push(id); } }), "_GET_stream");
        assert.deepEqual(sent, [a4], "the evicted msg 2 is gone; msg 4 is replayed");
    });

    it("refuses ids it never issued", async () => {
        const store = new BoundedEventStore({ maxEvents: 10, maxBytes: 1 << 20 });
        await store.storeEvent("a", msg(1));
        let sent = 0;
        for (const bogus of ["nope", "a_", "_0000000001", "a_zzzzzzzzzz", "a_00000000001", "a_0000000000"]) {
            assert.equal(await store.getStreamIdForEventId(bogus), undefined, bogus);
            assert.equal(await store.replayEventsAfter(bogus, { send: async () => { sent++; } }), "", bogus);
        }
        assert.equal(sent, 0);
    });
});

function fakeSessions(ids: string[]) {
    const open = new Set(ids);
    const closed: string[] = [];
    const sessions = (): ReapableSession[] => [...open].map((id) => ({
        sessionId: id,
        close: async () => { open.delete(id); closed.push(id); },
    }));
    return { open, closed, sessions };
}

describe("SessionReaper", () => {
    it("closes a session idle past the timeout and keeps an active one", async () => {
        let now = 0;
        const { open, closed, sessions } = fakeSessions(["idle", "busy"]);
        const reaper = new SessionReaper({ idleMs: 1000, sessions, now: () => now });
        assert.equal(await reaper.sweep(), 0, "first sighting starts the clock");
        now = 900;
        reaper.touch("busy");
        now = 1500;
        assert.equal(await reaper.sweep(), 1);
        assert.deepEqual(closed, ["idle"]);
        assert.deepEqual([...open], ["busy"]);
        now = 2000;
        assert.equal(await reaper.sweep(), 1, "busy goes idle once its touches stop");
        assert.equal(open.size, 0);
        assert.equal(reaper.tracked, 0);
    });

    it("does not track ids it never saw as a session", async () => {
        const { sessions } = fakeSessions([]);
        const reaper = new SessionReaper({ idleMs: 1000, sessions, now: () => 0 });
        for (let i = 0; i < 100; i++) reaper.touch(`bogus-${i}`);
        reaper.touch(undefined);
        reaper.touch(["x", "y"]);
        assert.equal(reaper.tracked, 0);
    });

    it("forgets sessions that closed on their own (client DELETE)", async () => {
        let now = 0;
        const { open, sessions } = fakeSessions(["a", "b"]);
        const reaper = new SessionReaper({ idleMs: 1000, sessions, now: () => now });
        await reaper.sweep();
        assert.equal(reaper.tracked, 2);
        open.delete("a");
        now = 10;
        await reaper.sweep();
        assert.equal(reaper.tracked, 1);
    });

    it("skips sessions without an id yet and survives a failing close", async () => {
        let now = 0;
        let attempts = 0;
        const sessions = (): ReapableSession[] => [
            { sessionId: undefined, close: async () => { throw new Error("must not be closed"); } },
            { sessionId: "flaky", close: async () => { attempts++; throw new Error("close failed"); } },
        ];
        const reaper = new SessionReaper({ idleMs: 1000, sessions, now: () => now });
        await reaper.sweep();
        now = 2000;
        assert.equal(await reaper.sweep(), 1);
        assert.equal(attempts, 1);
        now = 2500;
        assert.equal(await reaper.sweep(), 0, "a failed close restarts its idle clock");
        now = 4000;
        assert.equal(await reaper.sweep(), 1);
        assert.equal(attempts, 2);
    });
});

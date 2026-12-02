// Bounds the memory an MCP streamable-HTTP session can hold.
//
// Without this, every session keeps its transport, its FastMCPSession and a
// private InMemoryEventStore (mcp-proxy's default) that stores every message
// the server sends, for as long as the session lives. Nothing ends a session
// except a client DELETE, and curl-style clients never send one: each run of
// such a client leaves a session behind holding every response it received.
// The heap grows with response bytes until the process dies.
//
// Two independent bounds:
// - BoundedEventStore: one store shared by all sessions, capped by event count
//   and approximate bytes, oldest evicted first. A long, busy session stays
//   bounded too; resumption (Last-Event-ID) still works within the window.
// - SessionReaper: closes sessions that sent no request for `idleMs`. Closing
//   runs the transport's onclose, which removes the session from mcp-proxy's
//   table and from FastMCP's list. A request on a reaped session gets 404
//   "Session not found", which the spec tells clients to answer by
//   re-initializing.

type JsonRpcMessage = Record<string, unknown>;

/** Structural copy of the SDK's EventStore (mcp-proxy bundles its own SDK). */
export interface EventStoreLike {
    storeEvent(streamId: string, message: JsonRpcMessage): Promise<string>;
    getStreamIdForEventId?(eventId: string): Promise<string | undefined>;
    replayEventsAfter(lastEventId: string, opts: { send: (eventId: string, message: JsonRpcMessage) => Promise<void> }): Promise<string>;
}

interface StoredEvent {
    streamId: string;
    message: JsonRpcMessage;
    bytes: number;
}

export interface BoundedEventStoreOptions {
    maxEvents: number;
    maxBytes: number;
}

export class BoundedEventStore implements EventStoreLike {
    // Map iteration order is insertion order: the first key is the oldest event.
    private readonly events = new Map<string, StoredEvent>();
    private totalBytes = 0;
    private seq = 0;
    private readonly maxEvents: number;
    private readonly maxBytes: number;

    constructor(options: BoundedEventStoreOptions) {
        this.maxEvents = options.maxEvents;
        this.maxBytes = options.maxBytes;
    }

    get size(): number {
        return this.events.size;
    }

    get bytes(): number {
        return this.totalBytes;
    }

    async storeEvent(streamId: string, message: JsonRpcMessage): Promise<string> {
        const eventId = `${streamId}_${(++this.seq).toString(36).padStart(10, "0")}`;
        // Approximate: the serialized size, which is what the message costs as text.
        const bytes = JSON.stringify(message).length;
        // A single event larger than the byte cap is never kept: storing it
        // would evict everything else and still exceed the cap.
        if (bytes > this.maxBytes || this.maxEvents === 0) return eventId;
        this.events.set(eventId, { streamId, message, bytes });
        this.totalBytes += bytes;
        while (this.events.size > this.maxEvents || this.totalBytes > this.maxBytes) {
            const oldest = this.events.keys().next().value as string;
            this.totalBytes -= this.events.get(oldest)!.bytes;
            this.events.delete(oldest);
        }
        return eventId;
    }

    async getStreamIdForEventId(eventId: string): Promise<string | undefined> {
        return this.events.get(eventId)?.streamId;
    }

    async replayEventsAfter(lastEventId: string, { send }: { send: (eventId: string, message: JsonRpcMessage) => Promise<void> }): Promise<string> {
        const last = this.events.get(lastEventId);
        // Unknown or evicted: nothing to replay (same answer as the SDK's example store).
        if (!last) return "";
        let after = false;
        const pending: Array<[string, JsonRpcMessage]> = [];
        for (const [id, event] of this.events) {
            if (id === lastEventId) { after = true; continue; }
            if (after && event.streamId === last.streamId) pending.push([id, event.message]);
        }
        for (const [id, message] of pending) await send(id, message);
        return last.streamId;
    }
}

export interface ReapableSession {
    readonly sessionId?: string;
    close(): Promise<void>;
}

export interface SessionReaperOptions {
    idleMs: number;
    sessions: () => readonly ReapableSession[];
    now?: () => number;
    onReap?: (count: number) => void;
}

export class SessionReaper {
    private readonly lastSeen = new Map<string, number>();
    private readonly idleMs: number;
    private readonly sessions: () => readonly ReapableSession[];
    private readonly now: () => number;
    private readonly onReap?: (count: number) => void;

    constructor(options: SessionReaperOptions) {
        this.idleMs = options.idleMs;
        this.sessions = options.sessions;
        this.now = options.now ?? Date.now;
        this.onReap = options.onReap;
    }

    /** Record activity for a session id taken from a request's mcp-session-id header. */
    touch(sessionId: string | string[] | undefined): void {
        const id = Array.isArray(sessionId) ? sessionId[0] : sessionId;
        // Only ids already tracked: an unknown id is either a session sweep()
        // has not seen yet (it stamps them) or a bogus header, which must not
        // grow this map.
        if (id && this.lastSeen.has(id)) this.lastSeen.set(id, this.now());
    }

    /** Close every session idle for longer than idleMs; returns how many were closed. */
    async sweep(): Promise<number> {
        const now = this.now();
        const live = new Set<string>();
        const idle: ReapableSession[] = [];
        for (const session of this.sessions()) {
            const id = session.sessionId;
            if (!id) continue;
            live.add(id);
            const seen = this.lastSeen.get(id);
            // First sighting: the session was just created (its initialize
            // request carried no id to touch), so its idle clock starts now.
            if (seen === undefined) this.lastSeen.set(id, now);
            else if (now - seen > this.idleMs) idle.push(session);
        }
        for (const id of this.lastSeen.keys()) if (!live.has(id)) this.lastSeen.delete(id);
        for (const session of idle) {
            this.lastSeen.delete(session.sessionId!);
            try {
                await session.close();
            } catch {
                // A failed close leaves the session listed; the next sweep sees
                // it as new and retries after another idle period.
            }
        }
        if (idle.length > 0) this.onReap?.(idle.length);
        return idle.length;
    }

    get tracked(): number {
        return this.lastSeen.size;
    }
}

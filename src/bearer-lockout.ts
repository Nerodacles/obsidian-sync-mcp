/**
 * MCP_BEARER_LOCKOUT (fork): turns the static-Bearer lockout of bearer-guard.ts
 * off for deployments where it can only hurt.
 *
 * The lockout's counter is one per process, shared by every static-token
 * client, and a correct token never resets it. With a long random
 * MCP_AUTH_TOKEN there is nothing to guess, so all it does there is let one
 * client with a stale token lock every other static-token client out.
 *
 * `on` (or unset) is upstream's behaviour, unchanged. With `off`, a wrong
 * static token is still refused (401, no Retry-After) and still logged, so a
 * stale client stays visible, but it is never counted toward a lockout and the
 * right token is never refused. OAuth-issued tokens are handled as before.
 *
 * Kept apart from bearer-guard.ts, which stays upstream's, so upstream changes
 * to the guard merge without conflicts here.
 */

import { BearerGuard } from "./bearer-guard.js";

/** MCP_BEARER_LOCKOUT: unset or empty is `on`; `on` or `off`, anything else is refused. */
export function parseBearerLockout(raw: string | undefined): boolean {
    if (raw === undefined || raw.trim() === "") return true;
    const value = raw.trim();
    if (value === "on") return true;
    if (value === "off") return false;
    throw new Error(`MCP_BEARER_LOCKOUT must be 'on' or 'off', got '${raw}'.`);
}

/** The guard with the lockout off: same counting rules and failure log, never locked. */
export class UnlockedBearerGuard extends BearerGuard {
    private failures = 0;

    override retryAfterMs(): number {
        return 0;
    }

    override fail(): void {
        this.failures++;
        console.warn(`Auth: failed Bearer attempt ${this.failures} (lockout off)`);
    }
}

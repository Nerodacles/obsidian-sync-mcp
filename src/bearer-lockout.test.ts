import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { BearerGuard, MAX_FAILED_BEFORE_LOCKOUT } from "./bearer-guard.js";
import { UnlockedBearerGuard, parseBearerLockout } from "./bearer-lockout.js";

describe("parseBearerLockout", () => {
    it("is on when unset or empty, upstream's default", () => {
        assert.equal(parseBearerLockout(undefined), true);
        assert.equal(parseBearerLockout(""), true);
        assert.equal(parseBearerLockout("  "), true);
    });

    it("reads on and off", () => {
        assert.equal(parseBearerLockout("on"), true);
        assert.equal(parseBearerLockout("off"), false);
        assert.equal(parseBearerLockout(" off "), false);
    });

    it("refuses any other value, naming the variable and the value", () => {
        for (const bad of ["OFF", "false", "0", "no", "disabled", "of"]) {
            assert.throws(() => parseBearerLockout(bad), new RegExp(`^Error: MCP_BEARER_LOCKOUT must be 'on' or 'off', got '${bad}'\\.$`));
        }
    });
});

describe("UnlockedBearerGuard (MCP_BEARER_LOCKOUT=off)", () => {
    let clock: number;
    let warnings: string[];

    beforeEach(() => {
        clock = 1_000_000;
        warnings = [];
        mock.method(console, "warn", (msg: string) => warnings.push(msg));
    });

    afterEach(() => mock.restoreAll());

    it("never locks, however many failures, and keeps logging each one", () => {
        const guard = new UnlockedBearerGuard("hunter2", () => clock);
        const n = MAX_FAILED_BEFORE_LOCKOUT * 4;
        for (let i = 0; i < n; i++) {
            guard.fail();
            assert.equal(guard.retryAfterMs(), 0, `locked after failure ${i + 1}`);
        }
        assert.equal(warnings.length, n);
        assert.equal(warnings[0], "Auth: failed Bearer attempt 1 (lockout off)");
        assert.equal(warnings[n - 1], `Auth: failed Bearer attempt ${n} (lockout off)`);
        assert.ok(!warnings.some((w) => /lockout #/.test(w)), "no lockout line");
    });

    it("still reports a wrong static token as a failure, with upstream's counting rules", () => {
        const guard = new UnlockedBearerGuard("hunter2", () => clock);
        assert.equal(guard.counts("Bearer wrong", false), true);
        assert.equal(guard.counts("Bearer hunter2", true), false, "issued token");
        assert.equal(guard.counts(`Bearer ${"ab".repeat(32)}`, false), false, "64-hex can't match a non-hex token");
        assert.equal(guard.counts(undefined, false), false);
    });

    it("is the control: upstream's guard locks after the same failures", () => {
        const guard = new BearerGuard("hunter2", () => clock);
        for (let i = 0; i < MAX_FAILED_BEFORE_LOCKOUT; i++) guard.fail();
        assert.ok(guard.retryAfterMs() > 0);
    });
});

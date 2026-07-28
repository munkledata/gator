import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRcsOperations, type RcsOperationDeps, type RcsSidecarHandle } from "../src/api/operations/rcsOperations";
import { executeOperation } from "../src/api/execute";
import type { Logger } from "../src/core/logger";

const auth = { password: "pw" };
// adminOnly ops require the trusted LOCAL channel — the dashboard presents x-bbd-local-auth.
const trustedReq = (input: unknown): { input: unknown; trusted: boolean } => ({ input, trusted: true });

interface Recorded {
    url: string;
    method: string;
    auth?: string;
    body?: unknown;
}

/** A logger that records every emitted line so tests can assert cookies are never logged. */
function recordingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const push =
        (level: string) =>
        (msg: string, ...args: unknown[]): void => {
            lines.push(`${level} ${msg} ${args.map(a => JSON.stringify(a)).join(" ")}`);
        };
    const logger = {
        trace: push("trace"),
        debug: push("debug"),
        info: push("info"),
        warn: push("warn"),
        error: push("error"),
        fatal: push("fatal"),
        child: () => logger
    } as unknown as Logger;
    return { logger, lines };
}

function setup(
    opts: {
        enabled?: boolean;
        running?: boolean;
        responders?: Record<string, { status?: number; body?: unknown }>;
        onSlowLadder?: boolean;
        lastExitReason?: string | null;
        /** Omit the stageCookies capability to exercise the legacy "just fail" path. */
        canStage?: boolean;
    } = {}
) {
    const enabled = opts.enabled ?? true;
    const running = opts.running ?? true;
    const responders = opts.responders ?? {};
    const calls: Recorded[] = [];
    const staged: string[] = [];
    const { logger, lines } = recordingLogger();

    const rcs: RcsSidecarHandle = {
        baseUrl: () => "http://127.0.0.1:8099",
        secret: "SEKRET",
        isRunning: () => running,
        onSlowLadder: opts.onSlowLadder ?? false,
        lastExitReason: opts.lastExitReason ?? null,
        ...((opts.canStage ?? true) ? { stageCookies: (c: string) => staged.push(c) } : {})
    };

    const fetchImpl = (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        const path = url.replace("http://127.0.0.1:8099", "");
        const headers = init?.headers ?? {};
        calls.push({
            url,
            method: init?.method ?? "GET",
            auth: headers["Authorization"],
            body: init?.body ? JSON.parse(init.body) : undefined
        });
        const r = responders[path] ?? { status: 200, body: {} };
        const status = r.status ?? 200;
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => (r.body === undefined ? "" : JSON.stringify(r.body))
        };
    }) as unknown as typeof fetch;

    const deps: RcsOperationDeps = { rcs, enabled: () => enabled, logger, fetchImpl };
    const list = buildRcsOperations(deps);
    return { calls, lines, staged, by: (n: string) => list.find(o => o.name === n)!, ctx: { logger } };
}

// ---- the 2026-07-23 outage guards ----

test("rcs-reauth-cookies STAGES the cookies when the sidecar is down instead of discarding them", async () => {
    // The refresh LaunchAgent fires every 15 min regardless of the child's state. Rejecting its
    // delivery threw away the exact credential that would have repaired the bridge — 388 times
    // over four days. It must be held for replay instead.
    const t = setup({ enabled: true, running: false });
    const r = await executeOperation(
        t.by("rcs-reauth-cookies"),
        trustedReq({ cookies: "SID=fresh-secret-cookie" }),
        t.ctx,
        auth
    );
    assert.equal(r.status, 200, "a staged delivery is a success, not a 5xx");
    assert.deepEqual(t.staged, ["SID=fresh-secret-cookie"], "the cookies were handed to the supervisor");
    assert.equal((r.data as { staged?: boolean })?.staged, true);
    assert.equal((r.data as { reauthed?: boolean })?.reauthed, false, "nothing was applied yet — be honest about that");
    assert.equal(t.calls.length, 0, "no sidecar call while it is down");
    assert.ok(!t.lines.some(l => l.includes("fresh-secret-cookie")), "staged cookies must never be logged");
});

test("rcs-reauth-cookies still 503s when the supervisor cannot stage (older handle)", async () => {
    const t = setup({ enabled: true, running: false, canStage: false });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=x" }), t.ctx, auth);
    assert.equal(r.status, 503);
    assert.match(r.error?.message ?? "", /not running/i);
});

test("rcs-status says 'failed' (not 'starting') once the supervisor is on the slow ladder", async () => {
    // Reporting a crash-looping sidecar as "starting" is what told the operator to keep waiting.
    const t = setup({ enabled: true, running: false, onSlowLadder: true, lastExitReason: "exited (code 1)" });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { state?: string })?.state, "failed");
    assert.equal((r.data as { error?: string })?.error, "exited (code 1)");
});

test("rcs-status still says 'starting' while the child is genuinely coming up", async () => {
    const t = setup({ enabled: true, running: false, onSlowLadder: false });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal((r.data as { state?: string })?.state, "starting");
});

test("rcs-pair-start posts cookies to the sidecar with the bearer and redacts them from logs", async () => {
    const cookies = "SID=super-secret-google-cookie; HSID=another-secret";
    const t = setup({
        responders: {
            "/pair/start": { status: 202, body: {} },
            "/pair/status": { status: 200, body: { state: "awaiting_emoji", emoji: "🍕" } }
        }
    });
    const r = await executeOperation(t.by("rcs-pair-start"), trustedReq({ cookies }), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { started: true, state: "awaiting_emoji", emoji: "🍕" });

    // POSTed to the right URL, with the bearer, carrying the cookies in the body.
    const post = t.calls.find(c => c.url.endsWith("/pair/start"))!;
    assert.equal(post.method, "POST");
    assert.equal(post.auth, "Bearer SEKRET");
    assert.deepEqual(post.body, { cookies });
    // ...and it also read back the initial pair state.
    assert.ok(t.calls.some(c => c.url.endsWith("/pair/status") && c.method === "GET"));

    // The cookies must NEVER appear in any log line.
    assert.ok(!t.lines.some(l => l.includes("super-secret-google-cookie")), "cookies leaked into logs");
    assert.ok(t.lines.some(l => l.includes("redacted")), "expected a redacted pairing log line");
});

test("rcs-reauth-cookies posts fresh cookies to /reauth-cookies with the bearer and redacts them", async () => {
    const cookies = "SID=fresh-secret-cookie; HSID=another-fresh-secret";
    const t = setup({ responders: { "/reauth-cookies": { status: 200, body: { ok: true, connected: false } } } });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies }), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { reauthed: true, ok: true, connected: false });

    const post = t.calls.find(c => c.url.endsWith("/reauth-cookies"))!;
    assert.equal(post.method, "POST");
    assert.equal(post.auth, "Bearer SEKRET");
    assert.deepEqual(post.body, { cookies });
    // Never routed through the pairing endpoint (reauth, not re-pair).
    assert.ok(!t.calls.some(c => c.url.endsWith("/pair/start")), "reauth must not hit /pair/start");
    // The cookies must NEVER appear in any log line.
    assert.ok(!t.lines.some(l => l.includes("fresh-secret-cookie")), "cookies leaked into logs");
    assert.ok(t.lines.some(l => l.includes("redacted")), "expected a redacted reauth log line");
});

test("rcs-reauth-cookies maps a sidecar 409 to a clean 'pair first' typed error (not a stack)", async () => {
    // Use a raw sidecar body that does NOT contain "pair" so the assertion can only pass via the
    // 409 → RcsNotPairedError mapping — if that branch were removed, the raw body would surface instead.
    const t = setup({ responders: { "/reauth-cookies": { status: 409, body: { error: "nope" } } } });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=x" }), t.ctx, auth);
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /pairing flow first|isn't paired yet/i);
});

test("rcs-reauth-cookies fails cleanly when the bridge is disabled (no fetch)", async () => {
    const t = setup({ enabled: false });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=x" }), t.ctx, auth);
    // 503, not 500: "this subsystem is down, retry" is a different contract from "the server
    // is broken", and the refresh LaunchAgent + the app both need to tell them apart.
    assert.equal(r.status, 503);
    assert.match(r.error?.message ?? "", /disabled/i);
    assert.equal(t.calls.length, 0);
});

test("rcs-status maps the sidecar /status response and tags enabled/running", async () => {
    const t = setup({
        responders: { "/status": { status: 200, body: { paired: true, connected: true, state: "paired", phoneID: "pixel-9" } } }
    });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { enabled: true, running: true, paired: true, connected: true, state: "paired", phoneID: "pixel-9" });
    const call = t.calls.find(c => c.url.endsWith("/status"))!;
    assert.equal(call.auth, "Bearer SEKRET");
});

test("rcs-pair-status maps lastError -> error and surfaces the emoji", async () => {
    const t = setup({ responders: { "/pair/status": { status: 200, body: { state: "failed", lastError: "cookies expired" } } } });
    const r = await executeOperation(t.by("rcs-pair-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { state: "failed", error: "cookies expired" });
});

test("rcs-status stays a non-throwing health probe and reports 'unreachable' when the sidecar errors", async () => {
    const t = setup({ responders: { "/status": { status: 500, body: { error: "boom" } } } });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    // Even though /status returned 500, the op itself must be a clean 200 with the failure surfaced.
    assert.equal(r.status, 200);
    const d = r.data as Record<string, unknown>;
    assert.equal(d.state, "unreachable");
    assert.equal(d.enabled, true);
    assert.equal(d.running, true);
    assert.equal(d.paired, false);
    assert.equal(d.connected, false);
    assert.match(String(d.error ?? ""), /boom/);
    // It did attempt the sidecar call (this is the reachable-check path, not a gated short-circuit).
    assert.ok(t.calls.some(c => c.url.endsWith("/status")));
});

test("rcs-status reports 'starting' (no sidecar call) when enabled but the child isn't running yet", async () => {
    const t = setup({ enabled: true, running: false });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { enabled: true, running: false, paired: false, connected: false, state: "starting" });
    assert.equal(t.calls.length, 0, "must not touch the sidecar before it is running");
});

test("rcs-pair-status reports 'idle' (no sidecar call) when enabled but the child isn't running yet", async () => {
    const t = setup({ enabled: true, running: false });
    const r = await executeOperation(t.by("rcs-pair-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { state: "idle" });
    assert.equal(t.calls.length, 0, "must not touch the sidecar before it is running");
});

test("rcs-status is a clean 200 with a disabled state when the bridge is off (no fetch)", async () => {
    const t = setup({ enabled: false });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { enabled: false, running: false, paired: false, connected: false, state: "disabled" });
    assert.equal(t.calls.length, 0, "no sidecar call when disabled");
});

test("mutating ops fail with a clean typed message when the bridge is disabled or down (not a stack)", async () => {
    const disabled = setup({ enabled: false });
    const r1 = await executeOperation(disabled.by("rcs-pair-start"), trustedReq({ cookies: "x" }), disabled.ctx, auth);
    assert.equal(r1.status, 503);
    assert.match(r1.error?.message ?? "", /disabled/i);
    assert.equal(disabled.calls.length, 0);

    const down = setup({ enabled: true, running: false });
    const r2 = await executeOperation(down.by("rcs-unpair"), trustedReq({}), down.ctx, auth);
    assert.equal(r2.status, 503);
    assert.match(r2.error?.message ?? "", /not running/i);
    assert.equal(down.calls.length, 0);
});

test("rcs ops are admin-only: a remote password-authed caller (no local trust) is denied 403", async () => {
    const t = setup();
    const r = await executeOperation(t.by("rcs-status"), { input: {}, credential: "pw" }, t.ctx, auth);
    assert.equal(r.status, 403);
});

// ---- control-plane timeout guard (audit item 14; missed by the Phase 1 file list) ----

/**
 * `sidecarFetch` had NO AbortSignal, and `fetch` waits forever.
 *
 * This is the CONTROL PLANE: these calls back the phone's "Reconnect" button, the dashboard
 * pairing flow, and the 15-minute cookie-refresh LaunchAgent — every route by which a wedged
 * bridge gets REPAIRED. A repair path that can hang forever inside the failure domain it repairs
 * is the exact shape of the 2026-07-23 outage, one layer up. `/reauth-cookies` in particular
 * drives a libgm `Connect()`, which the sidecar's own `rpcTimeout` does NOT cover (that wraps
 * libgm RPCs only), so nothing on the Go side bounds it either.
 *
 * The timeout must surface as 503 (RcsUnavailableError), never 500: "this subsystem is down,
 * retry" vs "the server is broken" is the distinction both the app and the LaunchAgent branch on.
 */
test("a wedged sidecar times out the control-plane call as 503 instead of hanging forever", async () => {
    // rcs-status is DELIBERATELY non-throwing (it doubles as the plain health probe), so a
    // wedged bridge must degrade it to state:"unreachable" rather than 503. Every other control
    // op must surface 503. Both must RETURN — that is the property under test.
    for (const tc of [
        { op: "rcs-status", input: {}, expectStatus: 200, expectState: "unreachable" },
        { op: "rcs-reauth-now", input: {}, expectStatus: 503, expectState: null }
    ]) {
        const { logger, lines } = recordingLogger();
        const seenSignals: Array<AbortSignal | undefined> = [];
        // A sidecar that accepted the connection and then went silent — the wedge this guards.
        const fetchImpl = (async (_url: string, init?: { signal?: AbortSignal }) => {
            seenSignals.push(init?.signal);
            return await new Promise((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                    const err = new Error("The operation was aborted due to timeout");
                    err.name = "TimeoutError";
                    reject(err);
                });
            });
        }) as unknown as typeof fetch;

        const rcs: RcsSidecarHandle = {
            baseUrl: () => "http://127.0.0.1:8099",
            secret: "SEKRET",
            isRunning: () => true,
            onSlowLadder: false,
            lastExitReason: null,
            stageCookies: () => {}
        };
        const deps: RcsOperationDeps = {
            rcs,
            enabled: () => true,
            logger,
            fetchImpl,
            // rcs-reauth-now scrapes Firefox first; hand it a usable jar so it reaches the fetch.
            controlTimeoutMs: 60,
            statusTimeoutMs: 60,
            readCookies: () => ({
                cookies: { SID: "x", HSID: "x", SSID: "x", OSID: "x", APISID: "x", SAPISID: "x" },
                missing: [],
                rotatingAgeMs: 1000,
                stale: false,
                profile: "test"
            })
        };
        const list = buildRcsOperations(deps);
        const op = list.find(o => o.name === tc.op)!;

        const started = Date.now();
        const res = await executeOperation(op, trustedReq(tc.input), { logger }, auth);
        const elapsed = Date.now() - started;

        assert.equal(res.status, tc.expectStatus, `${tc.op}: wrong status for a wedged bridge`);
        if (tc.expectState) {
            const data = (res as { data?: { state?: string; connected?: boolean } }).data ?? {};
            assert.equal(data.state, tc.expectState, `${tc.op}: must report the bridge as unreachable`);
            assert.equal(data.connected, false, `${tc.op}: a wedged bridge is never "connected"`);
        }
        assert.ok(elapsed < 5_000, `${tc.op}: took ${elapsed}ms — the call was not actually bounded`);
        assert.ok(
            seenSignals.length > 0 && seenSignals.every(s => s instanceof AbortSignal),
            `${tc.op}: every sidecar control call must carry an AbortSignal — an unsignalled fetch waits forever`
        );
        assert.ok(
            lines.some(l => l.includes("timed out")),
            `${tc.op}: the timeout must be logged so a wedged bridge is diagnosable`
        );
        // The warning names the path but must never carry cookies (rcs-reauth-now posts them).
        assert.ok(!lines.join("\n").includes("SAPISID"), `${tc.op}: cookies must never reach a log line`);
    }
});

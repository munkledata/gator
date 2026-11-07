import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settleTasks } from "node:timers/promises";
import {
    AdminDashboardOperations,
    RCS_PAIRING_FAILURE_MESSAGE,
    RCS_STATUS_LAUNCH_FAILED_MESSAGE,
    RCS_REAUTH_COOKIES_MAX_LENGTH,
    RCS_UNPAIR_SUCCESS_FIXTURE,
    RcsPairStartInputSchema,
    RcsPairStartResultSchema,
    RcsPairStatusInputSchema,
    RcsPairStatusResultSchema,
    RcsReauthCookiesInputSchema,
    RcsReauthCookiesResultSchema,
    RcsStatusInputSchema,
    RcsStatusResultSchema,
    RcsUnpairInputSchema,
    RcsUnpairResultSchema
} from "@bluebubbles/admin-contract";
import {
    buildRcsOperations,
    createRcsControlPlane,
    type RcsOperationDeps,
    type RcsSidecarHandle
} from "../src/api/operations/rcsOperations";
import { executeOperation } from "../src/api/execute";
import type { Logger } from "../src/core/logger";
import { IDENTITY_COOKIES } from "../src/rcs/firefoxCookies";

const auth = { password: "pw" };
const RCS_UNAVAILABLE_MESSAGE = "The RCS bridge is temporarily unavailable. Try again in a moment.";
// adminOnly ops require the trusted LOCAL channel — the dashboard presents x-bbd-local-auth.
const trustedReq = (input: unknown): { input: unknown; trusted: boolean } => ({ input, trusted: true });

interface Recorded {
    url: string;
    method: string;
    auth?: string;
    body?: unknown;
}

function completeFirefoxJar(stale = false) {
    return {
        cookies: {
            SID: "sid-value",
            HSID: "hsid-value",
            SSID: "ssid-value",
            OSID: "osid-value",
            APISID: "apisid-value",
            SAPISID: "sapisid-value"
        },
        missing: [],
        rotatingAgeMs: stale ? 60 * 60_000 : 1_000,
        stale,
        profile: "primary.default"
    };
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
        available?: boolean;
        enabled?: boolean;
        running?: boolean;
        startClosed?: boolean;
        admissionGeneration?: () => number;
        responders?: Record<
            string,
            { status?: number; body?: unknown; bodyText?: string; bodyError?: Error; bodyStalls?: boolean; bodyWait?: Promise<void> }
        >;
        onSlowLadder?: boolean;
        lastExitReason?: string | null;
        /** Omit the stageCookies capability to exercise the legacy "just fail" path. */
        canStage?: boolean;
        /** False models a bridge that was explicitly unpaired and must be paired before refresh. */
        stageAccepted?: boolean;
        /** Model an older/invalid staging adapter that does not confirm durable staging. */
        stageReturnsVoid?: boolean;
        quiesceResult?: boolean;
        resumeResult?: boolean;
        quiesceError?: Error;
        resumeError?: Error;
        cleanupRequirementError?: Error;
        databaseCleanupError?: Error;
        mediaCleanupError?: Error;
        databaseCleanupWait?: Promise<void>;
        onDatabaseCleanup?: () => void;
        readCookies?: RcsOperationDeps["readCookies"];
        lastMessageReceivedAt?: RcsOperationDeps["lastMessageReceivedAt"];
        controlTimeoutMs?: number;
        statusTimeoutMs?: number;
        /** Runs when the control plane restarts the sidecar, e.g. to make the new process healthy. */
        onRestart?: () => void;
        /** Replaces the fixed `running` answer, e.g. for a restarted child that reports its port late. */
        isRunning?: () => boolean;
    } = {}
) {
    const available = opts.available ?? true;
    const enabled = opts.enabled ?? true;
    const running = opts.running ?? true;
    const responders = opts.responders ?? {};
    const calls: Recorded[] = [];
    const order: string[] = [];
    const cleanupCalls: string[] = [];
    let phoneEpochGateCloses = 0;
    let reconciliationInvalidations = 0;
    const staged: string[] = [];
    let stagedClears = 0;
    let stagedAllowed = opts.stageAccepted ?? true;
    let restarts = 0;
    const { logger, lines } = recordingLogger();

    const rcs: RcsSidecarHandle = {
        baseUrl: () => "http://127.0.0.1:8099",
        secret: "SEKRET",
        isAvailable: () => available,
        isRunning: opts.isRunning ?? (() => running),
        refresh: async () => {
            restarts += 1;
            order.push("sidecar:restart");
            opts.onRestart?.();
        },
        acceptsRecoveryCookies: () => stagedAllowed,
        admissionGeneration: opts.admissionGeneration ?? (() => 1),
        allowStagedCookies: () => {
            stagedAllowed = true;
        },
        clearStagedCookies: () => {
            stagedClears += 1;
            stagedAllowed = false;
        },
        onSlowLadder: opts.onSlowLadder ?? false,
        lastExitReason: opts.lastExitReason ?? null,
        ...((opts.canStage ?? true)
            ? {
                  stageCookies: (c: string) => {
                      if (!stagedAllowed) return false;
                      staged.push(c);
                      return opts.stageReturnsVoid ? undefined : true;
                  }
              }
            : {})
    };

    const fetchImpl = (async (
        url: string,
        init?: {
            method?: string;
            headers?: Record<string, string>;
            body?: string;
            signal?: AbortSignal;
        }
    ) => {
        const path = url.replace("http://127.0.0.1:8099", "");
        order.push(`sidecar:${path}`);
        const headers = init?.headers ?? {};
        calls.push({
            url,
            method: init?.method ?? "GET",
            auth: headers["Authorization"],
            body: init?.body ? JSON.parse(init.body) : undefined
        });
        const r = responders[path] ?? {
            status: 200,
            body: path === "/pair/status" ? { state: "idle" } : {}
        };
        const status = r.status ?? 200;
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => {
                if (r.bodyWait) await r.bodyWait;
                if (r.bodyError) throw r.bodyError;
                if (r.bodyStalls) {
                    return await new Promise<string>((_resolve, reject) => {
                        const abort = (): void => {
                            const error = new Error("private body stream stalled");
                            error.name = "AbortError";
                            reject(error);
                        };
                        if (init?.signal?.aborted) abort();
                        else init?.signal?.addEventListener("abort", abort, { once: true });
                    });
                }
                return r.bodyText ?? (r.body === undefined ? "" : JSON.stringify(r.body));
            }
        };
    }) as unknown as typeof fetch;

    const deps: RcsOperationDeps = {
        rcs,
        enabled: () => enabled,
        startClosed: opts.startClosed,
        invalidateInFlightReconciliation: () => {
            reconciliationInvalidations += 1;
        },
        closePhoneEpochGate: () => {
            phoneEpochGateCloses += 1;
        },
        logger,
        fetchImpl,
        ...(opts.controlTimeoutMs !== undefined ? { controlTimeoutMs: opts.controlTimeoutMs } : {}),
        ...(opts.statusTimeoutMs !== undefined ? { statusTimeoutMs: opts.statusTimeoutMs } : {}),
        ...(opts.lastMessageReceivedAt !== undefined ? { lastMessageReceivedAt: opts.lastMessageReceivedAt } : {}),
        readCookies:
            opts.readCookies ??
            (() => {
                throw new Error("unexpected Firefox cookie read");
            }),
        localCleanup: {
            async quiesce() {
                order.push("local:quiesce");
                if (opts.quiesceError) throw opts.quiesceError;
                return opts.quiesceResult ?? true;
            },
            requirePhoneEpochCleanup() {
                order.push("cleanup:required");
                if (opts.cleanupRequirementError) throw opts.cleanupRequirementError;
            },
            resume() {
                order.push("local:resume");
                if (opts.resumeError) throw opts.resumeError;
                return opts.resumeResult ?? true;
            },
            async clearDatabase() {
                cleanupCalls.push("database");
                order.push("cleanup:database");
                opts.onDatabaseCleanup?.();
                if (opts.databaseCleanupWait) await opts.databaseCleanupWait;
                if (opts.databaseCleanupError) throw opts.databaseCleanupError;
            },
            clearMedia() {
                cleanupCalls.push("media");
                order.push("cleanup:media");
                if (opts.mediaCleanupError) throw opts.mediaCleanupError;
            }
        }
    };
    const plane = createRcsControlPlane(deps);
    const list = plane.operations;
    assert.ok(
        list.every(op => op.outputSchema),
        "every RCS control response is runtime validated"
    );
    return {
        calls,
        cleanupCalls,
        order,
        lines,
        staged,
        stagedAllowed: () => stagedAllowed,
        stagedClears: () => stagedClears,
        restarts: () => restarts,
        reconciliationInvalidations: () => reconciliationInvalidations,
        phoneEpochGateCloses: () => phoneEpochGateCloses,
        triggerFirefoxRefresh: plane.triggerFirefoxRefresh,
        service: plane.service,
        tryRunMaintenance: plane.tryRunMaintenance,
        by: (n: string) => list.find(o => o.name === n)!,
        ctx: { logger }
    };
}

function restoredStatus(connected = false, paired = true) {
    return {
        paired, connected, state: paired ? "paired" : "awaiting_cookies", phoneID: "pixel-9",
        lastPhoneResponse: "", phoneResponding: true, browserActive: connected
    };
}

test("startup recovery waits for a restored pairing and refreshes only once", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let reads = 0;
    const responders = {
        "/status": { body: restoredStatus(false, false) },
        "/reauth-cookies": { body: { ok: true, connected: true } }
    };
    const runtime = setup({ startClosed: true, responders, readCookies: () => {
        reads += 1;
        return completeFirefoxJar();
    } });
    await runtime.service.start();
    await runtime.service.start();
    t.mock.timers.tick(14_999);
    await settleTasks();
    assert.equal(runtime.calls.length, 0);
    t.mock.timers.tick(1);
    await settleTasks();
    assert.equal(reads, 0, "a running but not-yet-paired child cannot authorize a cookie read");
    responders["/status"].body = restoredStatus();
    t.mock.timers.tick(15_000);
    await settleTasks();
    assert.equal(reads, 1);
    assert.equal(runtime.calls.filter(c => c.url.endsWith("/status")).length, 2);
    assert.equal(runtime.calls.filter(c => c.url.endsWith("/reauth-cookies")).length, 1);
    assert.match(runtime.lines.join("\n"), /rcs startup recovery; result=applied/);
    assert.doesNotMatch(runtime.lines.join("\n"), /sid-value|primary\.default|SEKRET/);
    t.mock.timers.tick(60_000);
    await settleTasks();
    assert.equal(reads, 1);
    await runtime.service.stop?.();
});

test("startup recovery leaves healthy, disabled, unpaired, and invalid sessions alone", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const scenario of [
        { enabled: false }, { stageAccepted: false },
        { body: restoredStatus(true) }, { body: restoredStatus(false, false) },
        { body: { ...restoredStatus(), state: "pairing" } },
        { body: { paired: true, connected: false, privateCanary: "PRIVATE_STARTUP_STATUS" } }
    ]) {
        let reads = 0;
        const runtime = setup({ ...scenario, startClosed: true,
            responders: { "/status": { body: "body" in scenario ? scenario.body : restoredStatus() } },
            readCookies: () => { reads += 1; return completeFirefoxJar(); }
        });
        await runtime.service.start();
        for (let probe = 0; probe < 4; probe += 1) {
            t.mock.timers.tick(15_000);
            await settleTasks();
        }
        assert.equal(reads, 0);
        assert.ok(runtime.calls.length <= 3, "readiness probes are bounded");
        assert.doesNotMatch(runtime.lines.join("\n"), /PRIVATE_STARTUP_STATUS/);
        await runtime.service.stop?.();
    }
});

test("startup recovery is superseded by a manual Firefox refresh", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let reads = 0;
    const runtime = setup({ startClosed: true, readCookies: () => {
        reads += 1; return completeFirefoxJar();
    }, responders: {
        "/status": { body: restoredStatus() },
        "/reauth-cookies": { body: { ok: true, connected: true } }
    } });
    await runtime.service.start();
    assert.deepEqual(await runtime.triggerFirefoxRefresh(), { result: "applied", stale: false });
    t.mock.timers.tick(60_000);
    await settleTasks();
    assert.equal(reads, 1);
    assert.equal(runtime.calls.length, 1, "startup cannot refresh again after newer manual work");
    await runtime.service.stop?.();
});

test("startup recovery rechecks child authority inside a queued refresh", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let child = 1;
    let reads = 0;
    const runtime = setup({
        startClosed: true,
        admissionGeneration: () => child,
        readCookies: () => { reads += 1; return completeFirefoxJar(); },
        responders: { "/status": { body: restoredStatus() } }
    });
    await runtime.service.start();
    const maintenance = runtime.tryRunMaintenance(() => hold);
    await settleTasks();
    t.mock.timers.tick(15_000);
    await settleTasks();
    assert.equal(runtime.calls.length, 1, "the valid status has queued a refresh behind maintenance");
    assert.equal(reads, 0);
    child += 1;
    release();
    assert.equal(await maintenance, true);
    await settleTasks();
    assert.equal(reads, 0, "a queued refresh cannot read credentials for a replacement child");
    await runtime.service.stop?.();
});

test("startup recovery rejects stale probes after stop, child replacement, or explicit session work", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const change of ["stop", "child", "unpair", "pasted-cookies"]) {
        let release!: () => void;
        const bodyWait = new Promise<void>(resolve => { release = resolve; });
        let child = 1;
        let reads = 0;
        const runtime = setup({ startClosed: true, admissionGeneration: () => child,
            readCookies: () => { reads += 1; return completeFirefoxJar(); },
            responders: {
                "/status": { body: restoredStatus(), bodyWait },
                "/unpair": { body: { ok: true } },
                "/reauth-cookies": { body: { ok: true, connected: true } }
            }
        });
        await runtime.service.start();
        t.mock.timers.tick(15_000);
        await settleTasks();
        let stopped = false;
        let stopping: Promise<void> | void = undefined;
        if (change === "stop") {
            stopping = runtime.service.stop?.();
            void Promise.resolve(stopping).then(() => { stopped = true; });
            await settleTasks();
            assert.equal(stopped, false, "shutdown retains ownership until the admitted probe settles");
        } else if (change === "child") child += 1;
        else {
            const response = await executeOperation(runtime.by(change === "unpair" ? "rcs-unpair" : "rcs-reauth-cookies"),
                trustedReq(change === "unpair" ? {} : { cookies: "SID=manual-value" }), runtime.ctx, auth);
            assert.equal(response.status, 200);
        }
        release();
        await settleTasks();
        if (change === "stop") await stopping;
        t.mock.timers.tick(60_000);
        await settleTasks();
        assert.equal(reads, 0, change);
        await runtime.service.stop?.();
    }
});

// ---- the 2026-07-23 outage guards ----

test("rcs-status uses the exact shared admin contract and remains local-admin only", () => {
    const operation = setup().by("rcs-status");

    assert.equal(operation.name, AdminDashboardOperations.getRcsStatus.name);
    assert.equal(operation.method, AdminDashboardOperations.getRcsStatus.method);
    assert.equal(operation.path, AdminDashboardOperations.getRcsStatus.path);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.equal(operation.input, RcsStatusInputSchema);
    assert.equal(operation.outputSchema, RcsStatusResultSchema);
});

test("rcs-status rejects extra input before probing the sidecar", async () => {
    const t = setup();
    const response = await executeOperation(
        t.by("rcs-status"),
        trustedReq({ privateCanary: "PRIVATE_RCS_STATUS_INPUT_CANARY" }),
        t.ctx,
        auth
    );

    assert.equal(response.status, 400);
    assert.deepEqual(t.calls, []);
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_RCS_STATUS_INPUT_CANARY/);
});

test("RCS pair routes use the exact shared admin contracts and remain local-admin only", () => {
    const t = setup();
    for (const expected of [
        {
            operation: t.by("rcs-pair-status"),
            descriptor: AdminDashboardOperations.getRcsPairStatus,
            inputSchema: RcsPairStatusInputSchema,
            outputSchema: RcsPairStatusResultSchema
        },
        {
            operation: t.by("rcs-pair-start"),
            descriptor: AdminDashboardOperations.startRcsPairing,
            inputSchema: RcsPairStartInputSchema,
            outputSchema: RcsPairStartResultSchema
        }
    ]) {
        assert.equal(expected.operation.name, expected.descriptor.name);
        assert.equal(expected.operation.method, expected.descriptor.method);
        assert.equal(expected.operation.path, expected.descriptor.path);
        assert.equal(expected.operation.auth, true);
        assert.equal(expected.operation.adminOnly, true);
        assert.equal(expected.operation.input, expected.inputSchema);
        assert.equal(expected.operation.input, expected.descriptor.inputSchema);
        assert.equal(expected.operation.outputSchema, expected.outputSchema);
        assert.equal(expected.operation.outputSchema, expected.descriptor.outputSchema);
    }
});

test("rcs-unpair uses the exact shared admin contract and remains local-admin only", () => {
    const operation = setup().by("rcs-unpair");

    assert.equal(operation.name, AdminDashboardOperations.unpairRcs.name);
    assert.equal(operation.method, AdminDashboardOperations.unpairRcs.method);
    assert.equal(operation.path, AdminDashboardOperations.unpairRcs.path);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.equal(operation.input, RcsUnpairInputSchema);
    assert.equal(operation.input, AdminDashboardOperations.unpairRcs.inputSchema);
    assert.equal(operation.outputSchema, RcsUnpairResultSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.unpairRcs.outputSchema);
});

test("rcs-unpair rejects extra input before queue, sidecar, or local cleanup effects", async () => {
    const t = setup();
    const privateCanary = "PRIVATE_RCS_UNPAIR_INPUT_CANARY";
    const response = await executeOperation(t.by("rcs-unpair"), trustedReq({ privateCanary }), t.ctx, auth);

    assert.equal(response.status, 400);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.cleanupCalls, []);
    assert.deepEqual(t.order, []);
    assert.equal(t.stagedClears(), 0);
    assert.doesNotMatch(JSON.stringify(response), new RegExp(privateCanary));
});

test("RCS pair routes reject invalid input before cookie or sidecar effects", async () => {
    const pairStatus = setup();
    const statusResponse = await executeOperation(
        pairStatus.by("rcs-pair-status"),
        trustedReq({ privateCanary: "PRIVATE_RCS_PAIR_STATUS_INPUT_CANARY" }),
        pairStatus.ctx,
        auth
    );
    assert.equal(statusResponse.status, 400);
    assert.deepEqual(pairStatus.calls, []);

    const maximumCookies = "x".repeat(RCS_REAUTH_COOKIES_MAX_LENGTH);
    for (const input of [
        { cookies: "   " },
        { cookies: `${maximumCookies}x` },
        { cookies: "SID=private-cookie", privateCanary: "PRIVATE_RCS_PAIR_START_INPUT_CANARY" }
    ]) {
        const pairStart = setup({ stageAccepted: false });
        const startResponse = await executeOperation(
            pairStart.by("rcs-pair-start"),
            trustedReq(input),
            pairStart.ctx,
            auth
        );
        assert.equal(startResponse.status, 400);
        assert.deepEqual(pairStart.calls, []);
        assert.equal(pairStart.stagedAllowed(), false);
        assert.doesNotMatch(JSON.stringify(startResponse), /PRIVATE_RCS_PAIR/);
    }
});

test("rcs-reauth-cookies uses the exact shared admin contract and remains local-admin only", () => {
    const t = setup();
    const operation = t.by("rcs-reauth-cookies");

    assert.equal(operation.name, AdminDashboardOperations.reauthRcsCookies.name);
    assert.equal(operation.method, AdminDashboardOperations.reauthRcsCookies.method);
    assert.equal(operation.path, AdminDashboardOperations.reauthRcsCookies.path);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.equal(operation.input, RcsReauthCookiesInputSchema);
    assert.equal(operation.outputSchema, RcsReauthCookiesResultSchema);
    assert.equal(RCS_REAUTH_COOKIES_MAX_LENGTH, 128 * 1024);
    assert.notEqual(
        t.by("rcs-reauth-now").outputSchema,
        RcsReauthCookiesResultSchema,
        "credential-free server refresh keeps its separate result contract"
    );
});

test("rcs-reauth-cookies rejects extra and oversized secret input before any effect", async () => {
    const privateCookies = "  SID=PRIVATE_RCS_INPUT_1f9a  ";
    const maximumCookies = "x".repeat(128 * 1024);
    const accepted = setup({ running: false });
    const acceptedResponse = await executeOperation(
        accepted.by("rcs-reauth-cookies"),
        trustedReq({ cookies: maximumCookies }),
        accepted.ctx,
        auth
    );
    assert.equal(acceptedResponse.status, 200);
    assert.deepEqual(accepted.staged, [maximumCookies]);

    for (const input of [
        { cookies: privateCookies, privatePath: "PRIVATE_RCS_EXTRA_INPUT_CANARY" },
        { cookies: `${maximumCookies}x` }
    ]) {
        const t = setup({ running: false });
        const response = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq(input), t.ctx, auth);

        assert.equal(response.status, 400);
        assert.deepEqual(t.staged, []);
        assert.deepEqual(t.calls, []);
        assert.doesNotMatch(JSON.stringify(response), /PRIVATE_RCS_(?:INPUT|EXTRA_INPUT)_CANARY/);
    }
});

test("rcs-reauth-cookies requires an exact true staging acknowledgement", async () => {
    const privateCookies = "SID=PRIVATE_RCS_VOID_STAGE_95c1";
    const t = setup({ running: false, stageReturnsVoid: true });
    const response = await executeOperation(
        t.by("rcs-reauth-cookies"),
        trustedReq({ cookies: privateCookies }),
        t.ctx,
        auth
    );

    assert.equal(response.status, 503);
    assert.equal(response.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.deepEqual(t.calls, []);
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_RCS_VOID_STAGE_95c1/);
    assert.ok(!t.lines.join("\n").includes(privateCookies));
});

test("rcs-reauth-cookies STAGES the cookies when the sidecar is down instead of discarding them", async () => {
    // The refresh LaunchAgent once posted its cookies here every 15 minutes, whatever the child's
    // state (it now runs every 5 minutes through the refresh socket instead). Rejecting its delivery
    // threw away the exact credential that would have repaired the bridge — 388 times over four
    // days. Cookies that arrive while the child is down must be held for replay instead.
    const t = setup({ enabled: true, running: false });
    const r = await executeOperation(
        t.by("rcs-reauth-cookies"),
        trustedReq({ cookies: "SID=fresh-secret-cookie" }),
        t.ctx,
        auth
    );
    assert.equal(r.status, 200, "a staged delivery is a success, not a 5xx");
    assert.deepEqual(RcsReauthCookiesResultSchema.parse(r.data), r.data);
    assert.deepEqual(t.staged, ["SID=fresh-secret-cookie"], "the cookies were handed to the supervisor");
    assert.equal((r.data as { staged?: boolean })?.staged, true);
    assert.equal((r.data as { reauthed?: boolean })?.reauthed, false, "nothing was applied yet — be honest about that");
    assert.equal(t.calls.length, 0, "no sidecar call while it is down");
    assert.ok(!t.lines.some(l => l.includes("fresh-secret-cookie")), "staged cookies must never be logged");
});

test("rcs-reauth-cookies rejects malformed live sidecar acknowledgements with one fixed safe error", async () => {
    const privateCookies = "SID=PRIVATE_RCS_MALFORMED_COOKIE_b4ef";
    for (const body of [
        { ok: false, connected: false },
        { ok: true },
        { ok: true, connected: "yes" },
        { ok: true, connected: false, privatePath: "PRIVATE_RCS_SIDECAR_RESULT_CANARY" }
    ]) {
        const t = setup({ responders: { "/reauth-cookies": { body } } });
        const response = await executeOperation(
            t.by("rcs-reauth-cookies"),
            trustedReq({ cookies: privateCookies }),
            t.ctx,
            auth
        );

        assert.equal(response.status, 503);
        assert.equal(response.error?.message, RCS_UNAVAILABLE_MESSAGE);
        assert.equal(response.error?.type, "rcs_unavailable");
        assert.doesNotMatch(
            `${JSON.stringify(response)}\n${t.lines.join("\n")}`,
            /PRIVATE_RCS_(?:MALFORMED_COOKIE|SIDECAR_RESULT)_CANARY|yes/
        );
    }
});

test("rcs-reauth-cookies contains malformed HTTP 200 JSON as the existing fixed 503", async () => {
    const privateCookies = "SID=PRIVATE_RCS_MALFORMED_JSON_COOKIE_381f";
    const privateBody = '{"ok":true,"connected":false,"private":"PRIVATE_RCS_MALFORMED_JSON_BODY_8a2c"';
    const t = setup({ responders: { "/reauth-cookies": { bodyText: privateBody } } });
    const response = await executeOperation(
        t.by("rcs-reauth-cookies"),
        trustedReq({ cookies: privateCookies }),
        t.ctx,
        auth
    );

    assert.equal(response.status, 503);
    assert.equal(response.error?.type, "rcs_unavailable");
    assert.equal(response.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.doesNotMatch(
        `${JSON.stringify(response)}\n${t.lines.join("\n")}`,
        /PRIVATE_RCS_MALFORMED_JSON_(?:COOKIE|BODY)_/
    );
});

test("a cookie refresh cannot re-stage credentials after explicit unpair", async () => {
    const privateCookies = "SID=must-not-return-after-unpair; Path=/Users/alice/private";
    const t = setup({ enabled: true, running: false, stageAccepted: false });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: privateCookies }), t.ctx, auth);

    assert.equal(r.status, 503);
    assert.equal(r.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.deepEqual(t.staged, [], "an explicit unpair remains a credential boundary while the child is down");
    assert.equal(t.calls.length, 0);
    assert.ok(!t.lines.join("\n").includes(privateCookies), "refused cookies must not reach logs");
});

test("server-side Firefox refresh cannot re-stage credentials after explicit unpair", async () => {
    const privateCanary = "PRIVATE_COOKIE_7f1e /Users/alice/Profiles/secret.default Bearer query-token";
    let cookieReads = 0;
    const t = setup({
        enabled: true,
        running: false,
        stageAccepted: false,
        readCookies: () => {
            cookieReads += 1;
            throw new Error(privateCanary);
        }
    });
    const r = await executeOperation(t.by("rcs-reauth-now"), trustedReq({}), t.ctx, auth);

    assert.equal(r.status, 503);
    assert.equal(r.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.equal(cookieReads, 0, "explicit unpair must block the credential read itself, not only staging");
    assert.deepEqual(t.staged, []);
    assert.equal(t.calls.length, 0);
    assert.ok(!t.lines.join("\n").includes(privateCanary));
});

test("the credential-free refresh publishes only the strict applied-or-staged contract", async () => {
    const t = setup({
        readCookies: () => completeFirefoxJar(),
        responders: { "/reauth-cookies": { body: { ok: true, connected: true } } }
    });
    const response = await executeOperation(t.by("rcs-reauth-now"), { input: {}, credential: "pw" }, t.ctx, auth);

    assert.equal(response.status, 200);
    assert.deepEqual(t.by("rcs-reauth-now").outputSchema.parse(response.data), response.data);
    assert.deepEqual(response.data, {
        reauthed: true,
        ok: true,
        connected: true,
        stale: false,
        message: "Re-authenticated."
    });
    assert.equal(t.calls.filter(call => call.url.endsWith("/reauth-cookies")).length, 1);

    const staged = setup({ running: false, readCookies: () => completeFirefoxJar(true) });
    const stagedResponse = await executeOperation(
        staged.by("rcs-reauth-now"),
        { input: {}, credential: "pw" },
        staged.ctx,
        auth
    );
    assert.equal(stagedResponse.status, 200);
    assert.deepEqual(staged.by("rcs-reauth-now").outputSchema.parse(stagedResponse.data), stagedResponse.data);
    assert.deepEqual(stagedResponse.data, {
        reauthed: false,
        staged: true,
        connected: false,
        stale: true,
        message:
            "The RCS bridge isn't running yet; fresh cookies are staged and will be applied as soon as it comes back. (Firefox's cookies look stale — its Google tab may be stuck; reload it if this keeps happening)"
    });

    for (const invalid of [
        { reauthed: true, ok: true, staged: true, connected: true, stale: false, message: "invalid" },
        { reauthed: false, staged: true, ok: true, connected: false, stale: false, message: "invalid" },
        { reauthed: false, staged: true, connected: true, stale: false, message: "invalid" },
        { reauthed: true, ok: true, connected: true, stale: false },
        { reauthed: true, ok: true, connected: true, stale: false, message: "invalid", extra: true }
    ]) {
        assert.equal(t.by("rcs-reauth-now").outputSchema.safeParse(invalid).success, false);
    }
});

test("server-owned Firefox refresh rejects malformed sidecar acknowledgements without granting applied or response authority", async () => {
    const privateCanary = "PRIVATE_REAUTH_ACK_CANARY /Users/alice/Firefox/cookies.sqlite";
    const malformedAcknowledgements: unknown[] = [
        null,
        [],
        {},
        { ok: true },
        { ok: false, connected: true },
        { ok: true, connected: "true" },
        {
            ok: true,
            connected: true,
            staged: true,
            stale: false,
            message: privateCanary,
            private: privateCanary
        }
    ];

    for (const body of malformedAcknowledgements) {
        const responders: Record<string, { body?: unknown }> = { "/reauth-cookies": { body } };
        const local = setup({
            readCookies: () => completeFirefoxJar(true),
            responders
        });

        assert.deepEqual(
            await local.triggerFirefoxRefresh(),
            { result: "unavailable", stale: true },
            "an invalid acknowledgement cannot claim applied or override Firefox staleness"
        );
        assert.equal(local.calls.filter(call => call.url.endsWith("/reauth-cookies")).length, 1);
        assert.doesNotMatch(local.lines.join("\n"), /PRIVATE_REAUTH_ACK_CANARY|cookies\.sqlite/);

        responders["/reauth-cookies"] = { body: { ok: true, connected: false } };
        assert.deepEqual(await local.triggerFirefoxRefresh(), { result: "applied", stale: true });
        assert.equal(local.calls.filter(call => call.url.endsWith("/reauth-cookies")).length, 2);
    }

    const remote = setup({
        readCookies: () => completeFirefoxJar(true),
        responders: {
            "/reauth-cookies": {
                body: { ok: true, connected: true, staged: true, stale: false, message: privateCanary }
            }
        }
    });
    const response = await executeOperation(
        remote.by("rcs-reauth-now"),
        { input: {}, credential: "pw" },
        remote.ctx,
        auth
    );
    assert.equal(response.status, 503);
    assert.equal(response.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_REAUTH_ACK_CANARY|cookies\.sqlite/);
    assert.doesNotMatch(remote.lines.join("\n"), /PRIVATE_REAUTH_ACK_CANARY|cookies\.sqlite/);
    assert.equal(remote.calls.filter(call => call.url.endsWith("/reauth-cookies")).length, 1);
});

test("the local refresh trigger returns only fixed outcomes and preserves the stale signal", async () => {
    const applied = setup({
        readCookies: () => completeFirefoxJar(true),
        responders: { "/reauth-cookies": { body: { ok: true, connected: true } } }
    });
    assert.deepEqual(await applied.triggerFirefoxRefresh(), { result: "applied", stale: true });

    const staged = setup({ running: false, readCookies: () => completeFirefoxJar() });
    assert.deepEqual(await staged.triggerFirefoxRefresh(), { result: "staged", stale: false });

    let forbiddenReads = 0;
    const disabled = setup({
        enabled: false,
        readCookies: () => {
            forbiddenReads += 1;
            return completeFirefoxJar();
        }
    });
    assert.deepEqual(await disabled.triggerFirefoxRefresh(), { result: "disabled", stale: false });

    const unpaired = setup({
        stageAccepted: false,
        readCookies: () => {
            forbiddenReads += 1;
            return completeFirefoxJar();
        }
    });
    assert.deepEqual(await unpaired.triggerFirefoxRefresh(), { result: "unpaired", stale: false });
    assert.equal(forbiddenReads, 0, "disabled and explicitly-unpaired refreshes must not read Firefox");

    const missing = setup({
        readCookies: () => ({
            cookies: {},
            missing: ["SID"],
            rotatingAgeMs: 60 * 60_000,
            stale: true,
            profile: "primary.default"
        })
    });
    assert.deepEqual(await missing.triggerFirefoxRefresh(), { result: "missing-cookies", stale: true });

    const unavailable = setup({ running: false, canStage: false, readCookies: () => completeFirefoxJar(true) });
    assert.deepEqual(await unavailable.triggerFirefoxRefresh(), { result: "unavailable", stale: true });

    const notPaired = setup({
        readCookies: () => completeFirefoxJar(true),
        responders: { "/reauth-cookies": { status: 409, body: { error: "PRIVATE_SIDECAR_PROSE" } } }
    });
    assert.deepEqual(await notPaired.triggerFirefoxRefresh(), { result: "unpaired", stale: true });
    assert.equal(notPaired.reconciliationInvalidations(), 1);
    assert.equal(notPaired.phoneEpochGateCloses(), 1);
    assert.doesNotMatch(notPaired.lines.join("\n"), /PRIVATE_SIDECAR_PROSE|sid-value/);
});

test("concurrent local and HTTP refresh requests coalesce into one credential read and apply", async () => {
    let cookieReads = 0;
    const t = setup({
        readCookies: () => {
            cookieReads += 1;
            return completeFirefoxJar();
        },
        responders: { "/reauth-cookies": { body: { ok: true, connected: true } } }
    });

    const localOne = t.triggerFirefoxRefresh();
    const localTwo = t.triggerFirefoxRefresh();
    const remote = executeOperation(t.by("rcs-reauth-now"), { input: {}, credential: "pw" }, t.ctx, auth);
    const [firstResult, secondResult, remoteResult] = await Promise.all([localOne, localTwo, remote]);

    assert.deepEqual(firstResult, { result: "applied", stale: false });
    assert.deepEqual(secondResult, firstResult);
    assert.equal(remoteResult.status, 200);
    assert.equal(cookieReads, 1);
    assert.equal(t.calls.filter(call => call.url.endsWith("/reauth-cookies")).length, 1);
});

test("the phone's reauth-now is accepted once a minute; the daemon's own trigger is not limited", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 6, 12) });
    let cookieReads = 0;
    const runtime = setup({
        readCookies: () => {
            cookieReads += 1;
            return completeFirefoxJar();
        },
        responders: { "/reauth-cookies": { body: { ok: true, connected: true } } }
    });
    const reauthNow = () =>
        executeOperation(runtime.by("rcs-reauth-now"), { input: {}, credential: "pw" }, runtime.ctx, auth);

    assert.equal((await reauthNow()).status, 200);
    assert.equal(cookieReads, 1);

    t.mock.timers.tick(59_999);
    const refused = await reauthNow();
    assert.equal(refused.status, 503);
    assert.equal(refused.error?.type, "rcs_unavailable");
    assert.equal(refused.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.equal(cookieReads, 1, "a refused call does not read Firefox");

    assert.deepEqual(await runtime.triggerFirefoxRefresh(), { result: "applied", stale: false });
    assert.equal(cookieReads, 2, "the scheduled refresh is not held back by the phone's limit");

    t.mock.timers.tick(1);
    assert.equal((await reauthNow()).status, 200, "a minute after the accepted call the phone may ask again");
    assert.equal(cookieReads, 3);
    assert.equal((await reauthNow()).status, 503, "the accepted call starts a new minute");
    assert.equal(runtime.calls.filter(call => call.url.endsWith("/reauth-cookies")).length, 3);
});

test("the local refresh trigger shares the FIFO and waits behind explicit unpair", async () => {
    let releaseDatabase!: () => void;
    const databaseHold = new Promise<void>(resolve => {
        releaseDatabase = resolve;
    });
    let databaseStarted!: () => void;
    const firstDatabaseStarted = new Promise<void>(resolve => {
        databaseStarted = resolve;
    });
    let cookieReads = 0;
    const t = setup({
        databaseCleanupWait: databaseHold,
        onDatabaseCleanup: databaseStarted,
        readCookies: () => {
            cookieReads += 1;
            return completeFirefoxJar();
        }
    });

    const unpair = executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);
    await firstDatabaseStarted;
    const refresh = t.triggerFirefoxRefresh();
    await Promise.resolve();
    await Promise.resolve();
    try {
        assert.equal(cookieReads, 0, "the queued refresh must not read credentials during local erasure");
        assert.deepEqual(
            t.calls.map(call => new URL(call.url).pathname),
            ["/unpair"]
        );
    } finally {
        releaseDatabase();
    }

    assert.equal((await unpair).status, 200);
    assert.deepEqual(await refresh, { result: "unpaired", stale: false });
    assert.equal(cookieReads, 0, "the completed unpair must remain a pre-read credential boundary");
});

// ---- Firefox sign-in change warning ----
//
// The sidecar treats a change in any of its identity cookies (cookies.go materialCookies) as a
// different Google session. A refresh never refuses such a change: the old cookies would go stale
// within minutes and the new sign-in would get applied anyway. It logs one warning instead.

/** Cookies tied to one Google sign-in: the sidecar's identity cookies, plus OSID. */
const SIGN_IN_COOKIE_NAMES = ["SID", "HSID", "SSID", "OSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-3PSID"];
/** Cookies Google renews by itself every few minutes while a Google tab is open. */
const RENEWED_COOKIE_NAMES = ["__Secure-1PSIDTS", "__Secure-3PSIDTS", "SIDCC"];
const ACCEPTED_REAUTH = { body: { ok: true, connected: true } };

/** A complete Firefox jar for one Google sign-in. Every value is fake and built here at run time. */
function firefoxSignInJar(account: string, renewal = "first") {
    const cookies: Record<string, string> = {};
    for (const name of SIGN_IN_COOKIE_NAMES) cookies[name] = `fake-${name}-${account}`;
    for (const name of RENEWED_COOKIE_NAMES) cookies[name] = `fake-${name}-${renewal}`;
    return { cookies, missing: [] as string[], rotatingAgeMs: 1_000, stale: false, profile: "primary.default" };
}

/** The sign-in warnings logged so far. */
const signInWarnings = (lines: readonly string[]): string[] =>
    lines.filter(line => line.startsWith("warn ") && line.includes("Firefox's Google sign-in changed"));

test("a Firefox refresh warns once when Firefox's Google sign-in changes, and never on the first refresh", async () => {
    let jar = firefoxSignInJar("account-a");
    const t = setup({ readCookies: () => jar, responders: { "/reauth-cookies": ACCEPTED_REAUTH } });

    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    assert.deepEqual(signInWarnings(t.lines), [], "the first refresh after start only learns the sign-in");

    // The warning never blocks the hand-over, and the public result keeps its exact shape and words.
    jar = firefoxSignInJar("account-b");
    const changed = await executeOperation(t.by("rcs-reauth-now"), { input: {}, credential: "pw" }, t.ctx, auth);
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.data, {
        reauthed: true,
        ok: true,
        connected: true,
        stale: false,
        message: "Re-authenticated."
    });
    assert.equal(signInWarnings(t.lines).length, 1);

    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    assert.equal(signInWarnings(t.lines).length, 1, "the same new sign-in does not warn again");
    const handOvers = t.calls.filter(call => call.url.endsWith("/reauth-cookies")).length;
    assert.equal(handOvers, 3, "every refresh was still handed over");
});

test("Google's routine cookie renewals never count as a sign-in change", async () => {
    let jar = firefoxSignInJar("account-a", "first");
    const t = setup({ readCookies: () => jar, responders: { "/reauth-cookies": ACCEPTED_REAUTH } });

    for (const renewal of ["first", "second", "third"]) {
        jar = firefoxSignInJar("account-a", renewal);
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    }
    assert.deepEqual(signInWarnings(t.lines), []);
});

test("a change in any one identity cookie is a sign-in change, and a change in OSID alone is not", async () => {
    // Exactly what makes the sidecar reconnect: any of its identity cookies, and nothing else.
    for (const name of [...IDENTITY_COOKIES, "OSID"]) {
        let jar = firefoxSignInJar("account-a");
        const t = setup({ readCookies: () => jar, responders: { "/reauth-cookies": ACCEPTED_REAUTH } });
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });

        jar = firefoxSignInJar("account-a");
        jar.cookies[name] = `fake-${name}-changed`;
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
        assert.equal(signInWarnings(t.lines).length, name === "OSID" ? 0 : 1, `only ${name} changed`);
    }
});

test("after pairing, unpairing, or pasted cookies the next refresh learns the sign-in again without a warning", async () => {
    for (const ownerActions of [["rcs-reauth-cookies"], ["rcs-pair-start"], ["rcs-unpair", "rcs-pair-start"]]) {
        let jar = firefoxSignInJar("account-a");
        const t = setup({ readCookies: () => jar, responders: { "/reauth-cookies": ACCEPTED_REAUTH } });
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });

        for (const action of ownerActions) {
            const input = action === "rcs-unpair" ? {} : { cookies: "SID=owner-pasted" };
            const response = await executeOperation(t.by(action), trustedReq(input), t.ctx, auth);
            assert.equal(response.status, 200, action);
        }

        jar = firefoxSignInJar("account-b");
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
        assert.deepEqual(signInWarnings(t.lines), [], `${ownerActions.join(" then ")} must not cause a warning`);
    }
});

test("a pair forgets the remembered sign-in when its turn in the queue comes, not when it arrives", async () => {
    let releaseHandOver!: () => void;
    const handOverHeld = new Promise<void>(resolve => {
        releaseHandOver = resolve;
    });
    const responders: Record<string, { body?: unknown; bodyWait?: Promise<void> }> = {
        "/reauth-cookies": ACCEPTED_REAUTH
    };
    let jar = firefoxSignInJar("account-a");
    const t = setup({ readCookies: () => jar, responders });
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    const handOvers = (): number => t.calls.filter(call => call.url.endsWith("/reauth-cookies")).length;

    // Hold the next hand-over of account A inside the shared FIFO, and queue a pair behind it.
    responders["/reauth-cookies"] = { ...ACCEPTED_REAUTH, bodyWait: handOverHeld };
    const heldRefresh = t.triggerFirefoxRefresh();
    await settleTasks();
    assert.equal(handOvers(), 2, "the second refresh is waiting for the sidecar's answer");
    const pair = executeOperation(t.by("rcs-pair-start"), trustedReq({ cookies: "SID=owner-pasted" }), t.ctx, auth);
    await settleTasks();
    assert.ok(!t.calls.some(call => call.url.endsWith("/pair/start")), "the pair waits behind the held refresh");

    releaseHandOver();
    assert.deepEqual(await heldRefresh, { result: "applied", stale: false });
    assert.equal((await pair).status, 200);

    // The pair forgot the sign-in only when its turn came, after the held refresh had stored account A
    // again. Forgetting it on arrival instead would let that refresh put A back, and B would then warn.
    jar = firefoxSignInJar("account-b");
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    assert.deepEqual(signInWarnings(t.lines), []);
});

test("only a hand-over the sidecar accepted changes the remembered sign-in", async () => {
    let jar = firefoxSignInJar("account-a");
    let running = true;
    const responders: Record<string, { status?: number; body?: unknown }> = { "/reauth-cookies": ACCEPTED_REAUTH };
    const t = setup({ readCookies: () => jar, isRunning: () => running, responders });
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });

    // Firefox now holds another sign-in, but none of these refreshes gets it accepted.
    jar = firefoxSignInJar("account-b");
    running = false;
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "staged", stale: false });
    running = true;
    for (const [failure, result] of [
        [{ status: 500 }, "unavailable"],
        [{ status: 409 }, "unpaired"],
        [{ body: { ok: true } }, "unavailable"]
    ] as const) {
        responders["/reauth-cookies"] = failure;
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result, stale: false });
    }
    const incomplete = firefoxSignInJar("account-b");
    delete incomplete.cookies.OSID;
    jar = { ...incomplete, missing: ["OSID"] };
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "missing-cookies", stale: false });
    assert.deepEqual(signInWarnings(t.lines), []);

    // So the first ACCEPTED hand-over of the new sign-in is still compared with account A's.
    jar = firefoxSignInJar("account-b");
    responders["/reauth-cookies"] = ACCEPTED_REAUTH;
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    assert.equal(signInWarnings(t.lines).length, 1);
});

test("the sign-in warning names no cookie and carries no cookie value or fingerprint", async () => {
    const before = firefoxSignInJar("account-a");
    const after = firefoxSignInJar("account-b");
    let jar = before;
    const t = setup({ readCookies: () => jar, responders: { "/reauth-cookies": ACCEPTED_REAUTH } });
    await t.triggerFirefoxRefresh();
    jar = after;
    await t.triggerFirefoxRefresh();

    const [warning, ...others] = signInWarnings(t.lines);
    assert.ok(warning, "expected the sign-in warning");
    assert.deepEqual(others, []);
    // The whole line, word for word: nothing may be added to it (not even a short fingerprint prefix or
    // a profile name), and the words the runbook quotes for searching bbd.log stay as they are. The
    // recording logger ends a line that has no extra arguments with a space, hence trimEnd.
    assert.equal(
        warning.trimEnd(),
        "warn rcs-reauth-now: Firefox's Google sign-in changed since the last refresh (a new sign-in or a " +
            "different account); if you did not sign in again yourself, open messages.google.com in the " +
            "server's normal Firefox window, sign the other account out, and sign in to the Google account " +
            "RCS is paired with; the next refresh applies it; re-pair only if RCS still fails after that"
    );
    for (const name of Object.keys(after.cookies)) {
        assert.ok(!warning.includes(name), `the warning names the ${name} cookie`);
    }
    const allLines = t.lines.join("\n");
    for (const value of [...Object.values(before.cookies), ...Object.values(after.cookies)]) {
        assert.ok(!allLines.includes(value), "a cookie value reached a log line");
    }
    // Even a one-way fingerprint identifies a live sign-in, so no line may carry a long hex or base64 run.
    assert.doesNotMatch(allLines, /[A-Za-z0-9+/=_-]{32,}/);
});

test("rcs-reauth-cookies still 503s when the supervisor cannot stage (older handle)", async () => {
    const t = setup({ enabled: true, running: false, canStage: false });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=x" }), t.ctx, auth);
    assert.equal(r.status, 503);
    assert.equal(r.error?.message, RCS_UNAVAILABLE_MESSAGE);
});

test("rcs-status says 'failed' (not 'starting') once the supervisor is on the slow ladder", async () => {
    // Reporting a crash-looping sidecar as "starting" is what told the operator to keep waiting.
    const privateCanary = "/Users/alice/private/rcs.log?token=RCS_EXIT_CANARY";
    const t = setup({ enabled: true, running: false, onSlowLadder: true, lastExitReason: privateCanary });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { state?: string })?.state, "failed");
    assert.equal((r.data as { error?: string })?.error, RCS_STATUS_LAUNCH_FAILED_MESSAGE);
    assert.equal(JSON.stringify(r).includes(privateCanary), false);
});

test("rcs-status still says 'starting' while the child is genuinely coming up", async () => {
    const t = setup({ enabled: true, running: false, onSlowLadder: false });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal((r.data as { state?: string })?.state, "starting");
});

test("rcs-pair-start posts cookies to the sidecar with the bearer and redacts them from logs", async () => {
    const cookies = "SID=super-secret-google-cookie; HSID=another-secret";
    const t = setup({
        stageAccepted: false,
        responders: {
            "/pair/start": { status: 202, body: {} },
            "/pair/status": { status: 200, body: { state: "awaiting_emoji", emoji: "🍕" } }
        }
    });
    const r = await executeOperation(t.by("rcs-pair-start"), trustedReq({ cookies }), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { started: true, state: "awaiting_emoji", emoji: "🍕" });
    assert.equal(t.phoneEpochGateCloses(), 1, "pairing closes cached RCS access before sidecar mutation");
    assert.deepEqual(t.order, ["local:quiesce", "sidecar:/pair/start", "sidecar:/pair/status", "local:resume"]);
    assert.equal(t.stagedAllowed(), true, "an accepted user pairing re-enables later outage recovery");

    // POSTed to the right URL, with the bearer, carrying the cookies in the body.
    const post = t.calls.find(c => c.url.endsWith("/pair/start"))!;
    assert.equal(post.method, "POST");
    assert.equal(post.auth, "Bearer SEKRET");
    assert.deepEqual(post.body, { cookies });
    // ...and it also read back the initial pair state.
    assert.ok(t.calls.some(c => c.url.endsWith("/pair/status") && c.method === "GET"));

    // The cookies must NEVER appear in any log line.
    assert.ok(!t.lines.some(l => l.includes("super-secret-google-cookie")), "cookies leaked into logs");
    assert.ok(
        t.lines.some(l => l.includes("redacted")),
        "expected a redacted pairing log line"
    );
});

test("rcs-pair-start leaves the sidecar untouched when local writers cannot drain", async () => {
    const t = setup({ quiesceResult: false });
    const result = await executeOperation(
        t.by("rcs-pair-start"),
        trustedReq({ cookies: "SID=must-not-be-sent" }),
        t.ctx,
        auth
    );

    assert.equal(result.status, 503);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.order, ["local:quiesce", "local:resume"]);
    assert.equal(t.phoneEpochGateCloses(), 1);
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
    assert.ok(
        t.lines.some(l => l.includes("redacted")),
        "expected a redacted reauth log line"
    );
});

test("rcs-reauth-cookies maps a sidecar 409 to a clean 'pair first' typed error (not a stack)", async () => {
    // Use a raw sidecar body that does NOT contain "pair" so the assertion can only pass via the
    // 409 → RcsNotPairedError mapping — if that branch were removed, the raw body would surface instead.
    const t = setup({ responders: { "/reauth-cookies": { status: 409, body: { error: "nope" } } } });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=x" }), t.ctx, auth);
    assert.equal(r.status, 409);
    assert.equal(r.error?.type, "rcs_not_paired");
    assert.equal(r.error?.retryable, false);
    assert.match(r.error?.message ?? "", /pairing flow first|isn't paired yet/i);
    assert.equal(JSON.stringify(r).includes("nope"), false, "the sidecar error body must stay private");
    assert.equal(t.reconciliationInvalidations(), 1);
    assert.equal(t.phoneEpochGateCloses(), 1);
});

test("rcs-reauth-cookies fails cleanly when the bridge is disabled (no fetch)", async () => {
    const t = setup({ enabled: false });
    const r = await executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=x" }), t.ctx, auth);
    // 503, not 500: "this subsystem is down, retry" is a different contract from "the server
    // is broken", and the refresh LaunchAgent + the app both need to tell them apart.
    assert.equal(r.status, 503);
    assert.equal(r.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.equal(t.calls.length, 0);
});

test("rcs-status maps the sidecar /status response and tags availability/enabled/running", async () => {
    for (const lastPhoneResponse of ["2028-02-29T12:34:56Z", "2028-02-29T12:34:56+03:15"]) {
        const t = setup({
            responders: {
                "/status": {
                    status: 200,
                    body: {
                        paired: true,
                        connected: true,
                        state: "paired",
                        phoneID: "pixel-9",
                        lastPhoneResponse,
                        phoneResponding: true,
                        browserActive: true
                    }
                }
            }
        });
        const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
        assert.equal(r.status, 200, lastPhoneResponse);
        assert.deepEqual(r.data, {
            available: true,
            enabled: true,
            running: true,
            paired: true,
            connected: true,
            state: "paired",
            phoneID: "pixel-9",
            lastPhoneResponse,
            phoneResponding: true,
            browserActive: true,
            lastMessageReceivedAt: null,
            lastScheduledRefresh: null,
            firefoxCookie: null
        });
        const call = t.calls.find(c => c.url.endsWith("/status"))!;
        assert.equal(call.auth, "Bearer SEKRET");
    }
});

/** The daemon's own part of a running status, as rcs-status answers it. */
async function statusHealth(t: ReturnType<typeof setup>): Promise<Record<string, unknown>> {
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    const data = r.data as Record<string, unknown>;
    assert.equal(data.state, "paired", "a valid running status, not the unreachable fallback");
    return {
        lastMessageReceivedAt: data.lastMessageReceivedAt,
        lastScheduledRefresh: data.lastScheduledRefresh,
        firefoxCookie: data.firefoxCookie
    };
}

/** Assert a time the daemon stamped with Date.now() between `before` and now. */
function assertStampedSince(value: unknown, before: number, name: string): void {
    assert.ok(typeof value === "number" && value >= before && value <= Date.now(), `${name} = ${String(value)}`);
}

test("rcs-status reports the last incoming message, the scheduled refresh and the Firefox cookie age", async () => {
    let lastMessageReceivedAt: number | null = null;
    let jar: ReturnType<RcsOperationDeps["readCookies"]> = completeFirefoxJar();
    const t = setup({
        responders: {
            "/status": { body: restoredStatus(true) },
            "/reauth-cookies": { body: { ok: true, connected: true } }
        },
        readCookies: () => jar,
        lastMessageReceivedAt: () => lastMessageReceivedAt
    });
    assert.deepEqual(await statusHealth(t), {
        lastMessageReceivedAt: null,
        lastScheduledRefresh: null,
        firefoxCookie: null
    });

    lastMessageReceivedAt = 1_785_933_190_000;
    const before = Date.now();
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
    let health = await statusHealth(t);
    assert.equal(health.lastMessageReceivedAt, 1_785_933_190_000);
    const refresh = health.lastScheduledRefresh as { result: string; at: unknown };
    assert.equal(refresh.result, "applied");
    assertStampedSince(refresh.at, before, "lastScheduledRefresh.at");
    const cookie = health.firefoxCookie as { checkedAt: unknown; ageMs: unknown; stale: unknown };
    assert.deepEqual({ ageMs: cookie.ageMs, stale: cookie.stale }, { ageMs: 1_000, stale: false });
    assertStampedSince(cookie.checkedAt, before, "firefoxCookie.checkedAt");

    // A failed refresh still read Firefox, so it reports that read's age and staleness.
    jar = { ...completeFirefoxJar(true), missing: ["SID"] };
    assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "missing-cookies", stale: true });
    health = await statusHealth(t);
    assert.equal((health.lastScheduledRefresh as { result: string }).result, "missing-cookies");
    assert.deepEqual(
        { ...(health.firefoxCookie as Record<string, unknown>), checkedAt: 0 },
        { checkedAt: 0, ageMs: 60 * 60_000, stale: true }
    );

    // The phone's refresh reads Firefox too, but it is not the scheduled refresh.
    jar = completeFirefoxJar();
    const scheduled = health.lastScheduledRefresh;
    const phone = await executeOperation(t.by("rcs-reauth-now"), trustedReq({}), t.ctx, auth);
    assert.equal(phone.status, 200);
    health = await statusHealth(t);
    assert.deepEqual(health.lastScheduledRefresh, scheduled);
    assert.deepEqual((health.firefoxCookie as { ageMs: unknown }).ageMs, 1_000);

    // Times, an age and fixed words only: no cookie value, profile name or bearer.
    assert.doesNotMatch(JSON.stringify(health), /sid-value|primary\.default|SEKRET/);
});

test("a sidecar /status document cannot supply the daemon's own health fields", async () => {
    const t = setup({
        responders: {
            "/status": {
                body: {
                    ...restoredStatus(true),
                    lastMessageReceivedAt: 1,
                    lastScheduledRefresh: { result: "applied", at: 1 },
                    firefoxCookie: { checkedAt: 1, ageMs: 1, stale: false }
                }
            }
        },
        lastMessageReceivedAt: () => null
    });
    assert.deepEqual(await statusHealth(t), {
        lastMessageReceivedAt: null,
        lastScheduledRefresh: null,
        firefoxCookie: null
    });
});

test("a refresh that never reads Firefox reports no cookie age, and an odd age reads as unknown", async () => {
    let reads = 0;
    const unpaired = setup({
        stageAccepted: false,
        responders: { "/status": { body: restoredStatus(true) } },
        readCookies: () => {
            reads += 1;
            return completeFirefoxJar();
        }
    });
    assert.deepEqual(await unpaired.triggerFirefoxRefresh(), { result: "unpaired", stale: false });
    assert.equal(reads, 0);
    const health = await statusHealth(unpaired);
    assert.equal((health.lastScheduledRefresh as { result: string }).result, "unpaired");
    assert.equal(health.firefoxCookie, null);

    for (const rotatingAgeMs of [-1, 1.5, Number.NaN, null]) {
        const t = setup({
            responders: {
                "/status": { body: restoredStatus(true) },
                "/reauth-cookies": { body: { ok: true, connected: true } }
            },
            readCookies: () => ({ ...completeFirefoxJar(), rotatingAgeMs })
        });
        assert.deepEqual(await t.triggerFirefoxRefresh(), { result: "applied", stale: false });
        const cookie = (await statusHealth(t)).firefoxCookie as { ageMs: unknown } | null;
        assert.ok(cookie !== null, `the read is still reported: ${String(rotatingAgeMs)}`);
        assert.equal(cookie.ageMs, null, String(rotatingAgeMs));
    }
});

test("pair status responses replace successful sidecar error prose with fixed guidance", async () => {
    const privateCanary = "/Users/alice/private/rcs-session.json?token=pair-secret Bearer pair-token";
    for (const errorField of ["error", "lastError"] as const) {
        for (const operationName of ["rcs-pair-status", "rcs-pair-start"] as const) {
            const t = setup({
                responders: {
                    "/pair/start": { status: 202, body: {} },
                    "/pair/status": {
                        status: 200,
                        body: { state: "failed", emoji: "🚧", [errorField]: privateCanary }
                    }
                }
            });
            const input = operationName === "rcs-pair-start" ? { cookies: "SID=private-cookie" } : {};
            const response = await executeOperation(t.by(operationName), trustedReq(input), t.ctx, auth);
            assert.equal(response.status, 200);
            assert.deepEqual(response.data, {
                ...(operationName === "rcs-pair-start" ? { started: true } : {}),
                state: "failed",
                error: RCS_PAIRING_FAILURE_MESSAGE
            });
            assert.doesNotMatch(JSON.stringify(response), /alice|pair-secret|pair-token|rcs-session/);
            assert.doesNotMatch(t.lines.join("\n"), /alice|pair-secret|pair-token|rcs-session/);
        }
    }
});

test("pair status accepts relational real sidecar states and normal single/composite emoji", async () => {
    for (const emoji of ["🍕", "❤", "❤️", "😮‍💨", "🍋‍🟩", "🇺🇸", "👨‍👩‍👧‍👦"]) {
        const t = setup({ responders: { "/pair/status": { body: { state: "awaiting_emoji", emoji } } } });
        const response = await executeOperation(t.by("rcs-pair-status"), trustedReq({}), t.ctx, auth);
        assert.equal(response.status, 200, emoji);
        assert.deepEqual(response.data, { state: "awaiting_emoji", emoji });
    }

    for (const state of ["idle", "awaiting_cookies", "pairing", "paired"]) {
        const t = setup({ responders: { "/pair/status": { body: { state } } } });
        const response = await executeOperation(t.by("rcs-pair-status"), trustedReq({}), t.ctx, auth);
        assert.deepEqual(response.data, { state });
    }

    const failed = setup({
        responders: { "/pair/status": { body: { state: "failed", lastError: "private sidecar detail" } } }
    });
    const failedResponse = await executeOperation(failed.by("rcs-pair-status"), trustedReq({}), failed.ctx, auth);
    assert.deepEqual(failedResponse.data, {
        state: "failed",
        error: RCS_PAIRING_FAILURE_MESSAGE
    });
});

test("pair status rejects sidecar states missing their required relational field", async () => {
    for (const body of [{ state: "awaiting_emoji" }, { state: "failed" }]) {
        const status = setup({ responders: { "/pair/status": { status: 200, body } } });
        const statusResponse = await executeOperation(status.by("rcs-pair-status"), trustedReq({}), status.ctx, auth);
        assert.equal(statusResponse.status, 200);
        assert.deepEqual(statusResponse.data, {
            state: "unreachable",
            error: "The RCS bridge is temporarily unavailable."
        });

        const start = setup({
            responders: {
                "/pair/start": { status: 202, body: {} },
                "/pair/status": { status: 200, body }
            }
        });
        const startResponse = await executeOperation(
            start.by("rcs-pair-start"),
            trustedReq({ cookies: "SID=private-cookie" }),
            start.ctx,
            auth
        );
        assert.equal(startResponse.status, 503);
        assert.equal(startResponse.error?.message, RCS_UNAVAILABLE_MESSAGE);
    }
});

test("malformed, private, and oversized pair status bodies fail closed on both operations", async () => {
    const privateCanary = "/Users/alice/private/session.json?token=PAIR_STATUS_SECRET Bearer pair-status-token";
    const cases: Array<{
        name: string;
        response: { body?: unknown; bodyText?: string; bodyError?: Error; bodyStalls?: boolean };
    }> = [
        { name: "private state", response: { body: { state: privateCanary } } },
        { name: "private emoji", response: { body: { state: "awaiting_emoji", emoji: privateCanary } } },
        { name: "ASCII emoji prose", response: { body: { state: "awaiting_emoji", emoji: `OK ${privateCanary}` } } },
        {
            name: "oversized error field",
            response: { body: { state: "failed", lastError: privateCanary.repeat(20) } }
        },
        { name: "unknown private field", response: { body: { state: "idle", privateCanary } } },
        { name: "wrong shape", response: { body: ["idle", privateCanary] } },
        { name: "malformed JSON", response: { bodyText: `{"state":"failed","lastError":"${privateCanary}"` } },
        { name: "body read failure", response: { bodyError: new Error(privateCanary) } },
        { name: "body read timeout", response: { bodyStalls: true } },
        {
            name: "oversized JSON",
            response: {
                bodyText: JSON.stringify({
                    state: "failed",
                    lastError: privateCanary,
                    padding: "x".repeat(70 * 1024)
                })
            }
        }
    ];

    for (const testCase of cases) {
        for (const operationName of ["rcs-pair-status", "rcs-pair-start"] as const) {
            const t = setup({
                controlTimeoutMs: 40,
                statusTimeoutMs: 40,
                responders: {
                    "/pair/start": { status: 202, body: {} },
                    "/pair/status": { status: 200, ...testCase.response }
                }
            });
            const input = operationName === "rcs-pair-start" ? { cookies: "SID=private-cookie" } : {};
            const response = await executeOperation(t.by(operationName), trustedReq(input), t.ctx, auth);

            if (operationName === "rcs-pair-status") {
                assert.equal(response.status, 200, testCase.name);
                assert.deepEqual(response.data, {
                    state: "unreachable",
                    error: "The RCS bridge is temporarily unavailable."
                });
            } else {
                assert.equal(response.status, 503, testCase.name);
                assert.equal(response.error?.message, RCS_UNAVAILABLE_MESSAGE);
            }
            assert.ok(!JSON.stringify(response).includes(privateCanary), `${testCase.name}: response leaked canary`);
            assert.ok(!t.lines.join("\n").includes(privateCanary), `${testCase.name}: logs leaked canary`);
            assert.ok(
                !t.lines.join("\n").includes("private body stream stalled"),
                `${testCase.name}: logs leaked body prose`
            );
        }
    }
});

test("malformed, private, and oversized sidecar status bodies use the fixed unreachable response", async () => {
    const privateCanary = "/Users/alice/private/messages.db?token=RCS_STATUS_SECRET Bearer status-token";
    const valid = {
        paired: true,
        connected: true,
        state: "paired",
        phoneID: "pixel-9",
        lastPhoneResponse: "2026-08-05T12:34:56Z",
        phoneResponding: true,
        browserActive: true
    };
    const cases: Array<{
        name: string;
        response: { body?: unknown; bodyText?: string; bodyError?: Error; bodyStalls?: boolean };
    }> = [
        { name: "private state", response: { body: { ...valid, state: privateCanary } } },
        { name: "private phone ID", response: { body: { ...valid, phoneID: privateCanary } } },
        { name: "private timestamp", response: { body: { ...valid, lastPhoneResponse: privateCanary } } },
        {
            name: "offset timestamp without the shared colon",
            response: { body: { ...valid, lastPhoneResponse: "2026-08-05T12:34:56+0315" } }
        },
        {
            name: "impossible calendar date",
            response: { body: { ...valid, lastPhoneResponse: "2026-02-31T12:34:56Z" } }
        },
        { name: "wrong boolean", response: { body: { ...valid, connected: privateCanary } } },
        { name: "connected without pairing", response: { body: { ...valid, paired: false } } },
        { name: "connected without a phone identifier", response: { body: { ...valid, phoneID: "" } } },
        { name: "unknown private field", response: { body: { ...valid, privateCanary } } },
        { name: "malformed JSON", response: { bodyText: `{"state":"paired","private":"${privateCanary}"` } },
        { name: "body read failure", response: { bodyError: new Error(privateCanary) } },
        { name: "body read timeout", response: { bodyStalls: true } },
        {
            name: "oversized JSON",
            response: { bodyText: JSON.stringify({ ...valid, privateCanary, padding: "x".repeat(70 * 1024) }) }
        }
    ];

    for (const testCase of cases) {
        const t = setup({
            statusTimeoutMs: 40,
            responders: { "/status": { status: 200, ...testCase.response } }
        });
        const response = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
        assert.equal(response.status, 200, testCase.name);
        assert.deepEqual(response.data, {
            available: true,
            enabled: true,
            running: true,
            paired: false,
            connected: false,
            state: "unreachable",
            error: "The RCS bridge is temporarily unavailable."
        });
        assert.ok(!JSON.stringify(response).includes(privateCanary), `${testCase.name}: response leaked canary`);
        assert.ok(!t.lines.join("\n").includes(privateCanary), `${testCase.name}: logs leaked canary`);
        assert.ok(
            !t.lines.join("\n").includes("private body stream stalled"),
            `${testCase.name}: logs leaked body prose`
        );
    }
});

test("rcs-status stays a non-throwing health probe and reports 'unreachable' when the sidecar errors", async () => {
    const privateCanary = "/Users/alice/private/messages.db?token=status-secret Bearer status-token";
    const t = setup({ responders: { "/status": { status: 500, body: { error: privateCanary } } } });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    // Even though /status returned 500, the op itself must be a clean 200 with the failure surfaced.
    assert.equal(r.status, 200);
    const d = r.data as Record<string, unknown>;
    assert.equal(d.state, "unreachable");
    assert.equal(d.available, true);
    assert.equal(d.enabled, true);
    assert.equal(d.running, true);
    assert.equal(d.paired, false);
    assert.equal(d.connected, false);
    assert.equal(d.error, "The RCS bridge is temporarily unavailable.");
    assert.equal(String(d.error).includes(privateCanary), false, "sidecar error prose must not reach the response");
    assert.ok(!t.lines.join("\n").includes(privateCanary), "sidecar error prose must not reach logs");
    // It did attempt the sidecar call (this is the reachable-check path, not a gated short-circuit).
    assert.ok(t.calls.some(c => c.url.endsWith("/status")));
});

test("rcs-status reports 'starting' (no sidecar call) when enabled but the child isn't running yet", async () => {
    const t = setup({ enabled: true, running: false });
    const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, {
        available: true,
        enabled: true,
        running: false,
        paired: false,
        connected: false,
        state: "starting"
    });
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
    assert.deepEqual(r.data, {
        available: true,
        enabled: false,
        running: false,
        paired: false,
        connected: false,
        state: "disabled"
    });
    assert.equal(t.calls.length, 0, "no sidecar call when disabled");
});

test("rcs-status reports an unavailable build before setup, including with a stale enabled setting", async () => {
    for (const enabled of [false, true]) {
        const t = setup({ available: false, enabled, running: false });
        const r = await executeOperation(t.by("rcs-status"), trustedReq({}), t.ctx, auth);
        assert.equal(r.status, 200);
        assert.deepEqual(r.data, {
            available: false,
            enabled,
            running: false,
            paired: false,
            connected: false,
            state: "unavailable"
        });
        assert.equal(t.calls.length, 0, "an unavailable build must not probe a sidecar that cannot launch");
    }
});

test("mutating ops fail with a clean typed message when the bridge is disabled or down (not a stack)", async () => {
    const disabled = setup({ enabled: false });
    const r1 = await executeOperation(disabled.by("rcs-pair-start"), trustedReq({ cookies: "x" }), disabled.ctx, auth);
    assert.equal(r1.status, 503);
    assert.equal(r1.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.equal(disabled.calls.length, 0);

    const down = setup({ enabled: true, running: false });
    const r2 = await executeOperation(down.by("rcs-unpair"), trustedReq({}), down.ctx, auth);
    assert.equal(r2.status, 503);
    assert.equal(r2.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.equal(down.calls.length, 0);
});

test("rcs-unpair deletes the sidecar session before clearing both local RCS stores", async () => {
    const t = setup();
    const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

    assert.equal(result.status, 200);
    assert.deepEqual(result.data, RCS_UNPAIR_SUCCESS_FIXTURE);
    assert.equal(t.phoneEpochGateCloses(), 1, "unpair closes cached RCS access before sidecar mutation");
    assert.deepEqual(t.order, [
        "local:quiesce",
        "cleanup:required",
        "sidecar:/unpair",
        "cleanup:database",
        "cleanup:media",
        "local:resume"
    ]);
    assert.equal(t.stagedClears(), 1, "confirmed unpair clears memory-only staged cookies once");
});

test("concurrent unpairs serialize the entire pause-delete-clear-resume lifecycle", async () => {
    let releaseDatabase!: () => void;
    const databaseHold = new Promise<void>(resolve => {
        releaseDatabase = resolve;
    });
    let databaseStarted!: () => void;
    const firstDatabaseStarted = new Promise<void>(resolve => {
        databaseStarted = resolve;
    });
    const t = setup({ databaseCleanupWait: databaseHold, onDatabaseCleanup: databaseStarted });

    const first = executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);
    await firstDatabaseStarted;
    const second = executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);
    await Promise.resolve();
    await Promise.resolve();
    try {
        assert.deepEqual(
            t.order,
            ["local:quiesce", "cleanup:required", "sidecar:/unpair", "cleanup:database"],
            "the second request must not pause while the first still owns the lifecycle"
        );
    } finally {
        releaseDatabase();
    }

    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.status, 200);
    assert.equal(secondResult.status, 200);
    assert.deepEqual(t.order, [
        "local:quiesce",
        "cleanup:required",
        "sidecar:/unpair",
        "cleanup:database",
        "cleanup:media",
        "local:resume",
        "local:quiesce",
        "cleanup:required",
        "sidecar:/unpair",
        "cleanup:database",
        "cleanup:media",
        "local:resume"
    ]);
    assert.equal(
        t.order.filter(step => step === "local:resume").length,
        2,
        "each accepted pause must resume exactly once"
    );
});

test("automatic RCS maintenance never deadlocks with the serialized control lifecycle", async () => {
    let releaseDatabase!: () => void;
    const databaseHold = new Promise<void>(resolve => {
        releaseDatabase = resolve;
    });
    let databaseStarted!: () => void;
    const firstDatabaseStarted = new Promise<void>(resolve => {
        databaseStarted = resolve;
    });
    const busy = setup({ databaseCleanupWait: databaseHold, onDatabaseCleanup: databaseStarted });

    const unpair = executeOperation(busy.by("rcs-unpair"), trustedReq({}), busy.ctx, auth);
    await firstDatabaseStarted;
    let refusedWorkRan = false;
    try {
        assert.equal(
            await busy.tryRunMaintenance(async () => {
                refusedWorkRan = true;
            }),
            false,
            "maintenance must refuse instead of queueing behind an unpair that may be draining its caller"
        );
        assert.equal(refusedWorkRan, false);
    } finally {
        releaseDatabase();
    }
    assert.equal((await unpair).status, 200);

    let releaseMaintenance!: () => void;
    const maintenanceHold = new Promise<void>(resolve => {
        releaseMaintenance = resolve;
    });
    let maintenanceStarted!: () => void;
    const firstMaintenanceStarted = new Promise<void>(resolve => {
        maintenanceStarted = resolve;
    });
    const owned = setup();
    const maintenance = owned.tryRunMaintenance(async () => {
        maintenanceStarted();
        await maintenanceHold;
    });
    await firstMaintenanceStarted;
    const pair = executeOperation(owned.by("rcs-pair-start"), trustedReq({ cookies: "SID=pair" }), owned.ctx, auth);
    await Promise.resolve();
    await Promise.resolve();
    try {
        assert.equal(owned.calls.length, 0, "pairing waits until acquired maintenance releases the gate");
    } finally {
        releaseMaintenance();
    }
    assert.equal(await maintenance, true);
    assert.equal((await pair).status, 200);
});

test("pair and cookie-reauth control calls wait until an in-flight unpair has resumed", async () => {
    let releaseDatabase!: () => void;
    const databaseHold = new Promise<void>(resolve => {
        releaseDatabase = resolve;
    });
    let databaseStarted!: () => void;
    const firstDatabaseStarted = new Promise<void>(resolve => {
        databaseStarted = resolve;
    });
    const t = setup({
        databaseCleanupWait: databaseHold,
        onDatabaseCleanup: databaseStarted,
        responders: { "/reauth-cookies": { body: { ok: true, connected: false } } }
    });

    const unpair = executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);
    await firstDatabaseStarted;
    const pair = executeOperation(t.by("rcs-pair-start"), trustedReq({ cookies: "SID=pair" }), t.ctx, auth);
    const reauth = executeOperation(t.by("rcs-reauth-cookies"), trustedReq({ cookies: "SID=refresh" }), t.ctx, auth);
    await Promise.resolve();
    await Promise.resolve();
    try {
        assert.deepEqual(
            t.calls.map(call => call.url.replace("http://127.0.0.1:8099", "")),
            ["/unpair"],
            "no later session mutation may reach the sidecar during local erasure"
        );
    } finally {
        releaseDatabase();
    }

    const [unpairResult, pairResult, reauthResult] = await Promise.all([unpair, pair, reauth]);
    assert.equal(unpairResult.status, 200);
    assert.equal(pairResult.status, 200);
    assert.equal(reauthResult.status, 200);
    assert.deepEqual(t.order, [
        "local:quiesce",
        "cleanup:required",
        "sidecar:/unpair",
        "cleanup:database",
        "cleanup:media",
        "local:resume",
        "local:quiesce",
        "sidecar:/pair/start",
        "sidecar:/pair/status",
        "local:resume",
        "sidecar:/reauth-cookies"
    ]);
});

test("rcs-unpair persists cleanup intent but never erases local stores when sidecar session deletion fails", async () => {
    const t = setup({ responders: { "/unpair": { status: 500, body: { error: "session delete failed" } } } });
    const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

    assert.equal(result.status, 500);
    assert.deepEqual(t.cleanupCalls, []);
    assert.deepEqual(t.order, ["local:quiesce", "cleanup:required", "sidecar:/unpair", "local:resume"]);
    assert.equal(t.stagedClears(), 0, "failed sidecar unpair must not discard repair cookies");
});

// ---- a Google call that never returns (lost or wiped phone) ----
//
// The sidecar's /unpair and /pair/start first wait for every Google call it already accepted. Such
// a call can wait forever, so the sidecar gives up after 30 s and answers 503. Only a new sidecar
// process ends the stuck call, so the control plane restarts the sidecar and tries once more while
// local writers stay paused. Before this, every attempt failed the same way until a manual restart,
// and the admin saw an opaque, non-retryable 500.

test("rcs-unpair restarts a sidecar stuck on a Google call and retries once while writers stay paused", async () => {
    const responders: Record<string, { status?: number; body?: unknown }> = { "/unpair": { status: 503 } };
    const t = setup({
        responders,
        onRestart: () => {
            responders["/unpair"] = { status: 200, body: { ok: true } };
        }
    });
    const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

    assert.equal(result.status, 200);
    assert.deepEqual(result.data, RCS_UNPAIR_SUCCESS_FIXTURE);
    assert.equal(t.restarts(), 1);
    assert.deepEqual(t.order, [
        "local:quiesce",
        "cleanup:required",
        "sidecar:/unpair",
        "sidecar:restart",
        "sidecar:/status",
        "sidecar:/unpair",
        "cleanup:database",
        "cleanup:media",
        "local:resume"
    ]);
    assert.ok(t.lines.some(line => line.startsWith("warn") && line.includes("operation=unpair")));
});

test("rcs-pair-start restarts a sidecar stuck on a Google call and retries once while writers stay paused", async () => {
    const responders: Record<string, { status?: number; body?: unknown }> = {
        "/pair/start": { status: 503 },
        "/pair/status": { body: { state: "awaiting_emoji", emoji: "🍕" } }
    };
    const t = setup({
        responders,
        onRestart: () => {
            responders["/pair/start"] = { status: 202, body: {} };
        }
    });
    const cookies = "SID=retried-canary";
    const result = await executeOperation(t.by("rcs-pair-start"), trustedReq({ cookies }), t.ctx, auth);

    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { started: true, state: "awaiting_emoji", emoji: "🍕" });
    assert.equal(t.restarts(), 1);
    assert.deepEqual(t.order, [
        "local:quiesce",
        "sidecar:/pair/start",
        "sidecar:restart",
        "sidecar:/status",
        "sidecar:/pair/start",
        "sidecar:/pair/status",
        "local:resume"
    ]);
    assert.ok(!t.lines.join("\n").includes("retried-canary"), "cookies leaked into logs");
});

test("a restarted sidecar is waited for until it reports its port", async () => {
    // bbd counts a new child as running only once it has reported, on its own stdout, that it holds
    // its port. Right after the restart it has not, and that must mean "wait", not "fail now".
    const responders: Record<string, { status?: number; body?: unknown }> = { "/unpair": { status: 503 } };
    let runningAnswers: boolean[] = [];
    const t = setup({
        responders,
        isRunning: () => runningAnswers.shift() ?? true,
        onRestart: () => {
            responders["/unpair"] = { status: 200, body: { ok: true } };
            runningAnswers = [false];
        }
    });
    const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

    assert.equal(result.status, 200);
    assert.deepEqual(result.data, RCS_UNPAIR_SUCCESS_FIXTURE);
    assert.deepEqual(runningAnswers, [], "the restarted child was asked about while it had not reported yet");
    assert.deepEqual(t.order, [
        "local:quiesce",
        "cleanup:required",
        "sidecar:/unpair",
        "sidecar:restart",
        "sidecar:/status",
        "sidecar:/unpair",
        "cleanup:database",
        "cleanup:media",
        "local:resume"
    ]);
});

test("unpair and re-pair answer a retryable 503 when the sidecar is still stuck after one restart", async () => {
    for (const tc of [
        { op: "rcs-unpair", path: "/unpair", input: {} },
        { op: "rcs-pair-start", path: "/pair/start", input: { cookies: "SID=pair" } }
    ]) {
        const t = setup({ responders: { [tc.path]: { status: 503 } } });
        const result = await executeOperation(t.by(tc.op), trustedReq(tc.input), t.ctx, auth);

        assert.equal(result.status, 503, `${tc.op}: a stuck sidecar is a temporary outage, not a server error`);
        assert.equal(result.error?.type, "rcs_unavailable");
        assert.equal(result.error?.retryable, true);
        assert.equal(result.error?.message, RCS_UNAVAILABLE_MESSAGE);
        assert.equal(t.restarts(), 1, `${tc.op}: restart at most once per request`);
        assert.equal(t.calls.filter(call => call.url.endsWith(tc.path)).length, 2);
        assert.deepEqual(t.cleanupCalls, [], `${tc.op}: nothing local is erased when the sidecar did not unpair`);
        assert.equal(t.order.at(-1), "local:resume");
    }
});

test("a restarted sidecar that never answers ends unpair with a retryable 503 instead of waiting forever", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const runtime = setup({ responders: { "/unpair": { status: 503 }, "/status": { status: 500 } } });
    let settled = false;
    const pending = executeOperation(runtime.by("rcs-unpair"), trustedReq({}), runtime.ctx, auth).finally(() => {
        settled = true;
    });
    for (let step = 0; step < 100 && !settled; step += 1) {
        await settleTasks();
        t.mock.timers.tick(250);
    }
    const result = await pending;

    assert.equal(result.status, 503);
    assert.equal(result.error?.retryable, true);
    assert.equal(runtime.restarts(), 1);
    assert.ok(runtime.calls.filter(call => call.url.endsWith("/status")).length > 1, "kept asking until the deadline");
    assert.equal(runtime.calls.filter(call => call.url.endsWith("/unpair")).length, 1, "no retry before it answers");
    assert.deepEqual(runtime.cleanupCalls, []);
    assert.equal(runtime.order.at(-1), "local:resume");
});

test("rcs-unpair leaves the sidecar untouched when cleanup intent is not durably recorded", async () => {
    const privateCanary = "/Users/alice/private/rcs.db Bearer cleanup-intent-secret";
    const t = setup({ cleanupRequirementError: new Error(privateCanary) });

    const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

    assert.equal(result.status, 503);
    assert.equal(result.error?.message, RCS_UNAVAILABLE_MESSAGE);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.cleanupCalls, []);
    assert.deepEqual(t.order, ["local:quiesce", "cleanup:required", "local:resume"]);
    assert.ok(!t.lines.join("\n").includes(privateCanary));
});

test("rcs-unpair leaves the sidecar untouched when local writers cannot be drained", async () => {
    const privateCanary = "/Users/alice/private/messages.db Bearer secret-message-token";
    for (const options of [{ quiesceResult: false }, { quiesceError: new Error(privateCanary) }]) {
        const t = setup(options);
        const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

        assert.equal(result.status, 503);
        assert.equal(result.error?.message, RCS_UNAVAILABLE_MESSAGE);
        assert.deepEqual(t.calls, [], "an uncertain drain must fail before sidecar session deletion");
        assert.deepEqual(t.cleanupCalls, []);
        assert.deepEqual(t.order, ["local:quiesce", "local:resume"]);
        assert.ok(!t.lines.join("\n").includes(privateCanary), "drain failures must not leak private error prose");
    }
});

test("rcs-unpair reports either local cleanup failure honestly and still attempts the other store", async () => {
    const privateCanary = "/Users/alice/private/cleanup.db Bearer cleanup-secret-token";
    for (const testCase of [
        {
            options: { databaseCleanupError: new Error(privateCanary) },
            expected: { databaseCleared: false, mediaCleared: true }
        },
        {
            options: { mediaCleanupError: new Error(privateCanary) },
            expected: { databaseCleared: true, mediaCleared: false }
        }
    ]) {
        const t = setup(testCase.options);
        const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

        assert.equal(result.status, 200);
        assert.deepEqual(result.data, {
            unpaired: true,
            quiesced: true,
            resumed: true,
            localDataCleared: false,
            ...testCase.expected
        });
        assert.deepEqual(t.cleanupCalls, ["database", "media"]);
        assert.ok(t.lines.some(line => line.includes("cleanup failed")));
        assert.ok(!t.lines.join("\n").includes(privateCanary), "cleanup errors must not leak private error prose");
    }
});

test("rcs-unpair reports a post-cleanup resume failure without misreporting erased data", async () => {
    const privateCanary = "/Users/alice/private/resume.db Bearer resume-secret-token";
    for (const options of [{ resumeResult: false }, { resumeError: new Error(privateCanary) }]) {
        const t = setup(options);
        const result = await executeOperation(t.by("rcs-unpair"), trustedReq({}), t.ctx, auth);

        assert.equal(result.status, 200);
        assert.deepEqual(result.data, {
            unpaired: true,
            quiesced: true,
            resumed: false,
            localDataCleared: true,
            databaseCleared: true,
            mediaCleared: true
        });
        assert.ok(t.lines.some(line => line.includes("did not resume") || line.includes("resume failed")));
        assert.ok(!t.lines.join("\n").includes(privateCanary), "resume errors must not leak private error prose");
    }
});

test("rcs ops are admin-only: a remote password-authed caller (no local trust) is denied 403", async () => {
    const t = setup();
    const r = await executeOperation(t.by("rcs-status"), { input: {}, credential: "pw" }, t.ctx, auth);
    assert.equal(r.status, 403);
});

test("rcs-unpair denies password-only callers before every destructive effect", async () => {
    const t = setup();
    const response = await executeOperation(t.by("rcs-unpair"), { input: {}, credential: "pw" }, t.ctx, auth);

    assert.equal(response.status, 403);
    assert.equal(response.error?.type, "admin_only");
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.cleanupCalls, []);
    assert.deepEqual(t.order, []);
    assert.equal(t.stagedClears(), 0);
});

// ---- control-plane timeout guard (audit item 14; missed by the Phase 1 file list) ----

/**
 * `sidecarFetch` had NO AbortSignal, and `fetch` waits forever.
 *
 * This is the CONTROL PLANE: these calls back the phone's "Reconnect" button, the dashboard
 * pairing flow, and the 5-minute cookie-refresh LaunchAgent — every route by which a wedged
 * bridge gets REPAIRED. A repair path that can hang forever inside the failure domain it repairs
 * is the exact shape of the 2026-07-23 outage, one layer up. `/reauth-cookies` in particular
 * drives a libgm `Connect()`, which the sidecar's own `rpcTimeout` does NOT cover (that wraps
 * libgm RPCs only), so nothing on the Go side bounds it either.
 *
 * The timeout must surface as 503 (RcsUnavailableError), never 500: "this subsystem is down,
 * retry" vs "the server is broken" is the distinction both the app and the LaunchAgent branch on.
 */
test("a wedged sidecar times out the control-plane call as 503 instead of hanging forever", async () => {
    const privateCookie = "PRIVATE_TIMEOUT_COOKIE_3cd1";
    const privateProfile = "/Users/alice/Profiles/private.default?token=profile-secret";
    // The two polling/status operations are deliberately non-throwing, so a wedged bridge must
    // degrade them to state:"unreachable" rather than 503. Mutating control operations surface
    // 503. Every operation must RETURN — that is the property under test.
    for (const tc of [
        { op: "rcs-status", input: {}, expectStatus: 200, expectState: "unreachable", expectConnected: false },
        { op: "rcs-pair-status", input: {}, expectStatus: 200, expectState: "unreachable", expectConnected: null },
        { op: "rcs-reauth-now", input: {}, expectStatus: 503, expectState: null, expectConnected: null }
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
            isAvailable: () => true,
            isRunning: () => true,
            refresh: async () => {},
            onSlowLadder: false,
            lastExitReason: null,
            stageCookies: () => {},
            allowStagedCookies: () => {},
            clearStagedCookies: () => {},
            acceptsRecoveryCookies: () => true
        };
        const deps: RcsOperationDeps = {
            rcs,
            enabled: () => true,
            invalidateInFlightReconciliation: () => {},
            closePhoneEpochGate: () => {},
            logger,
            fetchImpl,
            localCleanup: {
                async quiesce() {
                    return true;
                },
                requirePhoneEpochCleanup() {},
                resume() {
                    return true;
                },
                clearDatabase() {},
                clearMedia() {}
            },
            // rcs-reauth-now scrapes Firefox first; hand it a usable jar so it reaches the fetch.
            controlTimeoutMs: 60,
            statusTimeoutMs: 60,
            readCookies: () => ({
                cookies: {
                    SID: privateCookie,
                    HSID: "x",
                    SSID: "x",
                    OSID: "x",
                    APISID: "x",
                    SAPISID: "x"
                },
                missing: [],
                rotatingAgeMs: 1000,
                stale: false,
                profile: privateProfile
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
            if (tc.expectConnected !== null) {
                assert.equal(data.connected, tc.expectConnected, `${tc.op}: a wedged bridge is never "connected"`);
            }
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
        assert.ok(!lines.join("\n").includes(privateCookie), `${tc.op}: cookie values must never reach a log line`);
        assert.ok(!lines.join("\n").includes(privateProfile), `${tc.op}: Firefox profile data must not be logged`);
    }
});

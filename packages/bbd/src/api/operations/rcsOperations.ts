import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";
import { z } from "zod";
import {
    AdminDashboardOperations,
    isRcsPairingEmoji,
    RCS_PAIR_STATUS_UNREACHABLE_FIXTURE,
    RCS_PAIRING_FAILURE_MESSAGE,
    RCS_STATUS_UNAVAILABLE_FIXTURE,
    RCS_UNPAIR_SUCCESS_FIXTURE,
    RCS_REFRESH_RESULTS,
    RCS_SIDECAR_STATES,
    RCS_STATUS_LAUNCH_FAILED_MESSAGE,
    RCS_STATUS_UNREACHABLE_MESSAGE,
    RcsPairStartInputSchema,
    RcsPairStartResultSchema,
    RcsPairStatusInputSchema,
    RcsPairStatusResultSchema,
    RcsUnpairInputSchema,
    RcsUnpairResultSchema,
    RcsReauthCookiesInputSchema,
    RcsReauthCookiesResultSchema,
    RcsStatusInputSchema,
    RcsStatusResultSchema,
    type RcsFirefoxCookie,
    type RcsPairStartResult,
    type RcsPairStatusResult,
    type RcsScheduledRefresh,
    type RcsStatusResult,
    type RcsUnpairResult
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import type { Logger } from "../../core/logger";
import type { Service } from "../../core/lifecycle";
import { formatSafeErrorMetadata } from "../../core/safeError";
import { readBoundedResponseText } from "../../networking/outboundRequest";
import { buildCookieHeader, IDENTITY_COOKIES, type CookieJar } from "../../rcs/firefoxCookies";

/**
 * The fixed result words of the server-owned Firefox refresh. Logs and callers see only these, and
 * the RCS status reports the scheduled refresh's last one, so the list lives in the shared contract.
 */
export type RcsRefreshActionResult = (typeof RCS_REFRESH_RESULTS)[number];

/** What one Firefox refresh did, and whether Firefox's cookies looked stale. */
export interface RcsRefreshOutcome {
    result: RcsRefreshActionResult;
    stale: boolean;
}

const SidecarStateSchema = z.enum(RCS_SIDECAR_STATES);
const SidecarErrorSchema = z.string().min(1).max(1_024);
const SidecarEmojiSchema = z.string().refine(isRcsPairingEmoji, "emoji must be one short emoji-shaped grapheme");
const SidecarPairStatusSchema = z
    .object({
        state: SidecarStateSchema,
        emoji: SidecarEmojiSchema.optional(),
        error: SidecarErrorSchema.optional(),
        lastError: SidecarErrorSchema.optional()
    })
    .strict()
    .superRefine((status, context) => {
        if (status.state === "awaiting_emoji" && status.emoji === undefined) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["emoji"],
                message: "awaiting_emoji requires an emoji"
            });
        }
        if (status.state === "failed" && status.error === undefined && status.lastError === undefined) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["lastError"],
                message: "failed requires sidecar error detail"
            });
        }
    });
const SidecarReauthResultSchema = z.object({ ok: z.literal(true), connected: z.boolean() }).strict();
const ReauthNowAppliedResultSchema = z
    .object({
        reauthed: z.literal(true),
        ok: z.literal(true),
        staged: z.undefined().optional(),
        connected: z.boolean(),
        stale: z.boolean(),
        message: z.string()
    })
    .strict();
const ReauthNowStagedResultSchema = z
    .object({
        reauthed: z.literal(false),
        staged: z.literal(true),
        ok: z.undefined().optional(),
        connected: z.literal(false),
        stale: z.boolean(),
        message: z.string()
    })
    .strict();
const ReauthNowResultSchema = z.discriminatedUnion("reauthed", [
    ReauthNowAppliedResultSchema,
    ReauthNowStagedResultSchema
]);
/**
 * The slice of {@link RcsSidecarService} these ops need to reach the loopback sidecar HTTP API.
 * A narrow interface (not the concrete class) so the operations are trivially fakeable in tests;
 * `RcsSidecarService` satisfies it structurally (`baseUrl()`, `secret`, `isAvailable()`,
 * `isRunning()`).
 */
export interface RcsSidecarHandle {
    baseUrl(): string;
    readonly secret: string;
    /** True when this installation can resolve a command that launches the sidecar. */
    isAvailable(): boolean;
    isRunning(): boolean;
    /**
     * Restart the child: stop it, then start a fresh one if RCS is still enabled (see
     * RcsSidecarService.refresh). Unpair and re-pair use this to end a Google call that never
     * returns, which nothing inside the old process can stop.
     */
    refresh(): Promise<void>;
    /** Hold fresh cookies until the child revives (see RcsSidecarService.stageCookies). */
    stageCookies?(cookies: string): boolean | void;
    /** Permit recovery-cookie staging after an explicit pairing request is accepted. */
    allowStagedCookies(): void;
    /** Clear memory-only cookies after the sidecar confirms destructive unpair. */
    clearStagedCookies(): void;
    /** Whether a paired durable session still permits recovery-cookie reads and staging. */
    acceptsRecoveryCookies(): boolean;
    /** Bind a delayed startup status check to the same supervised child. */
    admissionGeneration?(): number;
    /** True when the supervisor has abandoned fast restarts and is on the slow ladder. */
    readonly onSlowLadder?: boolean;
    /** Why the child last exited. Diagnostics stay local; the public status uses fixed prose. */
    readonly lastExitReason?: string | null;
}

export interface RcsOperationDeps {
    rcs: RcsSidecarHandle;
    /** Live config gate (`rcsEnabled`) — read fresh each call, like ZrokTunnel's settings. */
    enabled: () => boolean;
    logger: Logger;
    /** Production starts control admission only after every borrowed RCS dependency is supervised. */
    startClosed?: boolean;
    /** Revoke any accepted reconciliation pass before an observed session loss can be reused. */
    invalidateInFlightReconciliation(): void;
    /** Close RCS data access synchronously before a pairing namespace can change. */
    closePhoneEpochGate(): void;
    /** Explicit local RCS lifecycle barrier and erasure around sidecar session deletion. */
    localCleanup: {
        /** Stop accepting cache writes and finitely drain work already accepted. */
        quiesce(): Promise<boolean>;
        /** Persist cleanup intent before the remote session can be deleted. */
        requirePhoneEpochCleanup(): void | Promise<void>;
        /** Resume both local ingestion paths; false means at least one could not resume. */
        resume(): boolean | Promise<boolean>;
        clearDatabase(): void | Promise<void>;
        clearMedia(): void | Promise<void>;
    };
    /** Injectable for tests; defaults to the global `fetch`. */
    fetchImpl?: typeof fetch;
    /** Process-owned reader for the server's Firefox profile. */
    readCookies: () => CookieJar;
    /** When the listener last stored a new incoming message (Unix ms), or null; the status reports it. */
    lastMessageReceivedAt?: () => number | null;
    /** Per-call sidecar timeouts. Default {@link SIDECAR_CONTROL_TIMEOUT_MS} /
     * {@link SIDECAR_STATUS_TIMEOUT_MS}; tests shorten them so the wedged-bridge guard runs in
     * milliseconds instead of a real minute. */
    controlTimeoutMs?: number;
    statusTimeoutMs?: number;
}

function publicPairStatus(
    body: z.infer<typeof SidecarPairStatusSchema>
): Exclude<RcsPairStatusResult, { state: "disabled" | "unreachable" }> {
    if (body.state === "awaiting_emoji") return { state: body.state, emoji: body.emoji! };
    if (body.state === "failed") {
        // Sidecar prose may contain local paths or credential-adjacent details. Publish only the
        // fixed cause-free message; operator diagnostics remain local.
        return { state: body.state, error: RCS_PAIRING_FAILURE_MESSAGE };
    }
    return { state: body.state };
}

/**
 * Thrown when the RCS bridge is disabled (`rcsEnabled=false`) or the sidecar process isn't up.
 * We pre-check for it so a call never falls through to a raw `fetch` that would blow up with a
 * cryptic `ECONNREFUSED`/"fetch failed" — the caller gets a clean, actionable message instead.
 * {@link executeOperation} still maps a bare throw to a 500 envelope with only `error.message`
 * (never a stack), so this surfaces as a tidy typed error, not a 500 stack.
 */
export class RcsUnavailableError extends Error {
    /**
     * 503, not 500. `executeOperation` honors a numeric `status` on a thrown Error, and the
     * distinction is the difference between "the server is broken" and "this subsystem is
     * temporarily down, retry" — the scheduled refresh and the app both need to tell those
     * apart, and for four days the only signal either got was an opaque 500.
     */
    readonly status = 503;
    readonly type = "rcs_unavailable";
    readonly reason: Exclude<RcsRefreshActionResult, "applied" | "staged">;
    readonly stale: boolean;

    constructor(
        message: string,
        reason: Exclude<RcsRefreshActionResult, "applied" | "staged"> = "unavailable",
        stale = false
    ) {
        super(message);
        this.name = "RcsUnavailableError";
        this.reason = reason;
        this.stale = stale;
    }
}

const RCS_UNAVAILABLE_ERROR = {
    status: 503,
    type: "rcs_unavailable",
    retryable: true,
    description: "The RCS bridge is disabled, starting, unavailable, or cannot be paused safely.",
    exampleMessage: "The RCS bridge is temporarily unavailable. Try again in a moment.",
    fallbackMessage: "The RCS bridge is temporarily unavailable. Try again in a moment."
} as const;

/**
 * Thrown by `rcs-reauth-cookies` when the sidecar answers `409 "not paired"` — refreshing cookies
 * only makes sense on a live (paired) session. The UI surfaces this as "pair first", and
 * {@link executeOperation} maps the bare throw to a clean typed message (never a stack).
 */
export class RcsNotPairedError extends Error {
    readonly status = 409;
    readonly type = "rcs_not_paired";
    readonly stale: boolean;

    constructor(message: string, stale = false) {
        super(message);
        this.name = "RcsNotPairedError";
        this.stale = stale;
    }
}

/** Guard the mutating pairing ops: they require the bridge enabled AND the sidecar running. */
function ensureUp(deps: RcsOperationDeps): void {
    if (!deps.enabled()) {
        throw new RcsUnavailableError("The RCS bridge is disabled. Enable it on the Google Messages (RCS) page first.");
    }
    if (!deps.rcs.isRunning()) {
        throw new RcsUnavailableError(
            "The RCS sidecar is not running yet. Give it a moment after enabling, then retry."
        );
    }
}

/**
 * Hard cap on a sidecar CONTROL call (`/pair/start`, `/unpair`, `/reauth-cookies`).
 *
 * THIS IS THE CONTROL PLANE, so an unbounded wait here is the worst kind. `/reauth-cookies` is
 * the slowest legitimate call — it drives a libgm `Connect()` (a real network round-trip to
 * Google) plus a long-poll settle wait — and `Connect()` is NOT covered by the sidecar's own
 * `rpcTimeout`, which only wraps libgm RPCs. So nothing on the Go side bounds it; this does.
 *
 * Why it matters more than the paging guards shipped alongside it: these calls back the phone's
 * "Reconnect" button, the dashboard pairing flow, and the 5-minute scheduled cookie refresh —
 * i.e. every route by which a wedged bridge gets REPAIRED. A repair path that can hang forever
 * inside the failure domain it repairs is exactly the shape of the 2026-07-23 outage, one layer
 * up. Generous, because cutting a real reconnect short would be its own kind of failure.
 */
const SIDECAR_CONTROL_TIMEOUT_MS = 60_000;

/**
 * `GET /status` is a lock-guarded read of in-memory state — it returns in microseconds or the
 * child is wedged. It is also the most-called route (app health poll + watchdog), so it gets a
 * much tighter bound: a status probe that hangs for a minute is indistinguishable from a dead
 * server to everything polling it.
 */
const SIDECAR_STATUS_TIMEOUT_MS = 10_000;
const STARTUP_RECOVERY_DELAY_MS = 15_000;
const STARTUP_RECOVERY_MAX_PROBES = 3;
/**
 * The phone may start a Firefox refresh (`rcs-reauth-now`) at most this often. Each one copies
 * Firefox's cookie database and can make the sidecar reconnect to Google. The daemon's own
 * 5-minute timer and the startup recovery are not counted.
 */
const REAUTH_NOW_MIN_INTERVAL_MS = 60_000;
/** Small control/status documents only; never buffer an unbounded sidecar response in Electron. */
const SIDECAR_RESPONSE_MAX_BYTES = 64 * 1024;

class SidecarControlHttpError extends Error {
    readonly status: number;

    constructor(status: number) {
        super(`RCS sidecar request failed with status ${status}.`);
        this.name = "SidecarControlHttpError";
        this.status = status;
    }
}

function isSidecarControlHttpError(error: unknown): error is SidecarControlHttpError {
    try {
        return error instanceof SidecarControlHttpError;
    } catch {
        return false;
    }
}

function isSidecarControlHttpStatus(error: unknown, status: number): boolean {
    return isSidecarControlHttpError(error) && error.status === status;
}

function cancelSidecarResponseBody(body: ReadableStream<Uint8Array> | null | undefined): void {
    try {
        void body?.cancel().catch(() => undefined);
    } catch {
        // Cancellation is best-effort; the request deadline remains authoritative.
    }
}

function readErrorName(error: unknown): string | undefined {
    try {
        if ((typeof error !== "object" && typeof error !== "function") || error === null) return undefined;
        const name: unknown = Reflect.get(error, "name");
        return typeof name === "string" ? name : undefined;
    } catch {
        return undefined;
    }
}

/** Reproduce object-spread semantics without invoking untrusted status accessors. */
function detachSidecarStatusRecord(value: unknown): Record<string, unknown> | null {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return null;
        }
        const prototype: unknown = Reflect.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return null;

        const detached: Record<string, unknown> = {};
        for (const key of Reflect.ownKeys(value)) {
            const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !descriptor.enumerable) continue;
            if (typeof key !== "string" || !Object.hasOwn(descriptor, "value")) return null;
            // Internal pairing identity is exposed through authenticated server-info, not the
            // frozen admin-status contract consumed by older dashboards.
            if (key === "providerEpoch") continue;
            Object.defineProperty(detached, key, {
                value: descriptor.value,
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
        return detached;
    } catch {
        return null;
    }
}

function sidecarOperationName(path: string): string {
    return path === "/status"
        ? "status"
        : path === "/pair/status"
          ? "pair-status"
          : path === "/pair/start"
            ? "pair-start"
            : path === "/reauth-cookies"
              ? "reauth-cookies"
              : path === "/unpair"
                ? "unpair"
                : "unknown";
}

/**
 * Proxy a request to the loopback sidecar with the current child's bearer. NEVER logs the body (it may
 * carry Google session cookies) or the secret. A non-2xx body is canceled without being read and
 * never promoted into an Error or public response; only its validated numeric status crosses this
 * boundary.
 *
 * A timeout surfaces as {@link RcsUnavailableError} (503, "retry later") rather than a 500: a
 * sidecar that stopped answering is a temporarily-down subsystem, not a broken server, and the
 * scheduled refresh and the app both branch on exactly that distinction.
 */
async function sidecarFetch(
    deps: RcsOperationDeps,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs?: number
): Promise<unknown> {
    const bound = timeoutMs ?? deps.controlTimeoutMs ?? SIDECAR_CONTROL_TIMEOUT_MS;
    const f = deps.fetchImpl ?? globalThis.fetch;
    const hasBody = body !== undefined;
    const signal = AbortSignal.timeout(bound);
    const operation = sidecarOperationName(path);
    let res: Response | undefined;
    let text: string;
    try {
        res = await f(`${deps.rcs.baseUrl()}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${deps.rcs.secret}`,
                ...(hasBody ? { "Content-Type": "application/json" } : {})
            },
            ...(hasBody ? { body: JSON.stringify(body) } : {}),
            redirect: "manual",
            signal
        });
        if (!res.ok) {
            const status = res.status;
            cancelSidecarResponseBody(res.body);
            if (!Number.isSafeInteger(status) || status < 100 || status > 599) {
                throw new Error("The RCS bridge returned an invalid HTTP status.");
            }
            // Preserve only the numeric status needed for reviewed mappings such as 409. Sidecar
            // body prose may contain paths or credential-adjacent details and is never read.
            throw new SidecarControlHttpError(status);
        }
        // The body read is INSIDE the try deliberately: the signal aborts the response STREAM as
        // well as the request, so a reply whose headers arrive and whose body then stalls rejects
        // here rather than from fetch(). The shared reader caps both declared and streamed bytes.
        text = await readBoundedResponseText(res, SIDECAR_RESPONSE_MAX_BYTES);
    } catch (e) {
        if (isSidecarControlHttpError(e)) throw e;
        const name = readErrorName(e);
        if (signal.aborted || name === "TimeoutError" || name === "AbortError") {
            deps.logger.warn(`rcs sidecar request timed out; method=${method} operation=${operation}`);
            throw new RcsUnavailableError(
                "The RCS bridge stopped responding. It will be restarted automatically — try again in a moment."
            );
        }
        if (res !== undefined) {
            // `readBoundedResponseText` reduces oversized/stalled/broken bodies to reviewed local
            // error codes. Do not log its message or any body bytes: either can be sidecar prose.
            deps.logger.warn(`rcs sidecar response rejected; method=${method} operation=${operation}`);
            throw new RcsUnavailableError("The RCS bridge returned an unreadable response. Try again in a moment.");
        }
        throw e;
    }
    // 202 (pair/start) / 200 with an empty body → treat as `{}`.
    if (!text) return {};
    try {
        const parsed: unknown = JSON.parse(text);
        return parsed;
    } catch {
        throw new Error("The RCS bridge returned an invalid response document.");
    }
}

async function readSidecarPairStatus(
    deps: RcsOperationDeps,
    timeoutMs?: number
): Promise<z.infer<typeof SidecarPairStatusSchema>> {
    try {
        const raw = await sidecarFetch(deps, "GET", "/pair/status", undefined, timeoutMs);
        const parsed = SidecarPairStatusSchema.safeParse(raw);
        if (!parsed.success) {
            throw new RcsUnavailableError("The RCS bridge returned an invalid pairing status.");
        }
        return parsed.data;
    } catch (error) {
        if (error instanceof RcsUnavailableError) throw error;
        // Includes malformed JSON and non-2xx bodies. Never preserve the body-derived message.
        throw new RcsUnavailableError("The RCS bridge did not return a valid pairing status.");
    }
}

/** How long unpair and re-pair wait for a restarted sidecar to answer before trying once more. */
const SIDECAR_RESTART_READY_TIMEOUT_MS = 15_000;
/** Pause between "are you up yet?" probes of a restarted sidecar. */
const SIDECAR_RESTART_PROBE_INTERVAL_MS = 250;

/**
 * POST /unpair or /pair/start. Both first wait, for at most the sidecar's 30-second drain, for the
 * Google calls it already accepted. Phone requests end at their own deadline, but a stalled media
 * upload or download has none, so the drain can still run out; the sidecar then leaves the session
 * as it was and answers 503. A new process ends that stalled call: restart the sidecar, wait until
 * it answers, and try once more. The caller keeps local RCS writers paused throughout. A 503 that
 * outlives the restart becomes the usual retryable RcsUnavailableError instead of an opaque 500.
 */
async function postSessionChange(
    deps: RcsOperationDeps,
    path: "/unpair" | "/pair/start",
    body: unknown
): Promise<void> {
    try {
        await sidecarFetch(deps, "POST", path, body);
        return;
    } catch (error) {
        if (!isSidecarControlHttpStatus(error, 503)) throw error;
    }
    deps.logger.warn(
        `rcs sidecar gave up waiting for a stuck Google call; restarting it and retrying once; operation=${sidecarOperationName(
            path
        )}`
    );
    await deps.rcs.refresh();
    await waitForRestartedSidecar(deps);
    try {
        await sidecarFetch(deps, "POST", path, body);
    } catch (error) {
        if (isSidecarControlHttpStatus(error, 503)) {
            throw new RcsUnavailableError(RCS_UNAVAILABLE_ERROR.fallbackMessage);
        }
        throw error;
    }
}

/**
 * Wait until a freshly restarted sidecar answers GET /status, or fail with a retryable 503.
 *
 * A restarted child is not "running" until it reports, on its own stdout, that it holds its port
 * (see RcsSidecarService), so not running yet means "keep waiting". Without this, unpair and
 * re-pair after a stuck Google call would fail at once with 503. A disabled bridge still fails at
 * once with the usual message.
 */
async function waitForRestartedSidecar(deps: RcsOperationDeps): Promise<void> {
    const deadline = Date.now() + SIDECAR_RESTART_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (!deps.enabled()) ensureUp(deps);
        if (deps.rcs.isRunning()) {
            try {
                await sidecarFetch(
                    deps,
                    "GET",
                    "/status",
                    undefined,
                    deps.statusTimeoutMs ?? SIDECAR_STATUS_TIMEOUT_MS
                );
                return;
            } catch {
                // The new process cannot answer yet; ask again shortly.
            }
        }
        await new Promise(resolve => setTimeout(resolve, SIDECAR_RESTART_PROBE_INTERVAL_MS));
    }
    throw new RcsUnavailableError(RCS_UNAVAILABLE_ERROR.fallbackMessage);
}

interface ExclusiveRunResult<T> {
    acquired: true;
    value: T;
}

interface ExclusiveRunner {
    run<T>(work: () => Promise<T>): Promise<T>;
    /** Refuse immediately while control work owns or is already waiting for the gate. */
    tryRun<T>(work: () => Promise<T>): Promise<ExclusiveRunResult<T> | { acquired: false }>;
}

/** FIFO, rejection-safe serialization for session-mutating RCS control operations. */
function createExclusiveRunner(): ExclusiveRunner {
    let tail = Promise.resolve();
    let pending = 0;

    const enqueue = async <T>(work: () => Promise<T>): Promise<T> => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>(resolve => {
            release = resolve;
        });
        await previous;
        try {
            return await work();
        } finally {
            release();
        }
    };

    return {
        run<T>(work: () => Promise<T>): Promise<T> {
            pending += 1;
            return enqueue(work).finally(() => {
                pending -= 1;
            });
        },
        tryRun<T>(work: () => Promise<T>): Promise<ExclusiveRunResult<T> | { acquired: false }> {
            // The check and reservation are synchronous. Automatic maintenance never queues behind
            // pair or unpair work, which may change the session it was meant for; the reconciler
            // retries on a later tick instead.
            if (pending !== 0) return Promise.resolve({ acquired: false });
            pending += 1;
            return enqueue(work)
                .then(value => ({ acquired: true as const, value }))
                .finally(() => {
                    pending -= 1;
                });
        }
    };
}

type ReauthNowResult = z.infer<typeof ReauthNowResultSchema>;

/**
 * What the control plane remembers between Firefox refreshes, in memory only: a SHA-256
 * fingerprint of the identity cookies ({@link IDENTITY_COOKIES}) the sidecar last accepted from
 * Firefox. It is null after start and after any explicit pair, unpair, or pasted-cookie reauth.
 * Never log, persist, return, or expose it: even a one-way hash identifies a live Google sign-in.
 */
interface FirefoxSignInMemory {
    fingerprint: string | null;
}

/**
 * What the RCS status reports about the daemon's own Firefox refreshes, in memory only: the
 * scheduled refresh's last result word and time, and the last cookie-jar read's time, rotating
 * cookie age and staleness. Times and fixed words only: never a cookie name or value.
 */
interface RcsRefreshHealth {
    lastScheduledRefresh: RcsScheduledRefresh | null;
    firefoxCookie: RcsFirefoxCookie | null;
}

/** Hash only the identity cookies, so Google's routine cookie renewals never change the result. */
function identityFingerprint(cookies: Record<string, string>): string {
    return createHash("sha256")
        .update(JSON.stringify(IDENTITY_COOKIES.map(name => [name, cookies[name] ?? null])))
        .digest("hex");
}

/**
 * Remember the sign-in the sidecar just accepted, and log one warning when it differs from the
 * one it accepted last time.
 *
 * WHY ONLY A WARNING. Firefox's sign-in can change for a good reason (the owner signed in again)
 * or a bad one (a different Google account is now signed in on the server). Refusing the cookies
 * would not help: the old ones go stale within 10 to 15 minutes, the bridge drops, and the new
 * sign-in gets applied anyway. So the refresh goes ahead, and the log says what happened and what
 * to do. Telling WHICH account the cookies belong to needs the Go sidecar; that is separate work.
 *
 * WHY THE ADVICE IS TO FIX FIREFOX, NOT TO RE-PAIR. Every refresh reads the server's normal Firefox
 * window, but pairing uses cookies pasted from a private window. So re-pairing cannot change what
 * the next refresh hands over: within minutes the other account would be back, and this time with
 * no warning, because pairing makes the control plane forget the sign-in it last saw.
 */
function rememberAcceptedSignIn(deps: RcsOperationDeps, memory: FirefoxSignInMemory, jar: CookieJar): void {
    const fingerprint = identityFingerprint(jar.cookies);
    const changed = memory.fingerprint !== null && memory.fingerprint !== fingerprint;
    memory.fingerprint = fingerprint;
    if (changed) {
        // Fixed words only: no cookie names, values, or fingerprint. The runbook quotes the words up
        // to "since the last refresh", so the owner can search bbd.log for them; keep those as they are.
        deps.logger.warn(
            "rcs-reauth-now: Firefox's Google sign-in changed since the last refresh (a new sign-in or a different " +
                "account); if you did not sign in again yourself, open messages.google.com in the server's normal " +
                "Firefox window, sign the other account out, and sign in to the Google account RCS is paired with; " +
                "the next refresh applies it; re-pair only if RCS still fails after that"
        );
    }
}

/**
 * Perform the server-owned Firefox refresh. This is deliberately transport-free: the
 * password-authenticated phone operation and the daemon's own 5-minute timer call this exact
 * action, and neither caller ever handles a cookie.
 * The caller must hold the shared RCS control FIFO while this runs. `signIn` is the control
 * plane's memory of the last sign-in the sidecar accepted (see {@link FirefoxSignInMemory}), and
 * `health` is where each cookie-jar read leaves its time and cookie age for the status.
 */
async function refreshFromFirefox(
    deps: RcsOperationDeps,
    signIn: FirefoxSignInMemory,
    health: RcsRefreshHealth
): Promise<ReauthNowResult> {
    if (!deps.enabled()) {
        throw new RcsUnavailableError(
            "The RCS bridge is disabled. Enable it on the Google Messages (RCS) page first.",
            "disabled"
        );
    }
    // Check the explicit-unpair boundary BEFORE reading the Firefox credential store. A timer or
    // phone request must not even read account cookies after the user disconnected.
    if (!deps.rcs.acceptsRecoveryCookies()) {
        throw new RcsUnavailableError(
            "The RCS bridge was explicitly unpaired. Run pairing first before refreshing cookies.",
            "unpaired"
        );
    }

    const jar = deps.readCookies();
    const ageMs = jar.rotatingAgeMs;
    health.firefoxCookie = {
        checkedAt: Date.now(),
        // Checked here, so an odd Firefox timestamp can never make the whole status invalid.
        ageMs: ageMs !== null && Number.isSafeInteger(ageMs) && ageMs >= 0 ? ageMs : null,
        stale: jar.stale
    };
    // Keep diagnostics aggregate-only: even Firefox profile names and raw cookie metadata are local
    // account data and do not belong in a log sink.
    deps.logger.info(
        `rcs-reauth-now: Firefox cookie scan complete; cookie_count=${Math.min(
            Object.keys(jar.cookies).length,
            100
        )} missing_count=${Math.min(jar.missing.length, 100)} profile_selected=${jar.profile != null} stale=${jar.stale}`
    );
    if (jar.missing.length > 0) {
        throw new RcsUnavailableError(
            `Firefox on the server isn't fully signed in to Google (missing ${jar.missing.join(", ")}). ` +
                "Open a normal Firefox window on the server and sign in to messages.google.com.",
            "missing-cookies",
            jar.stale
        );
    }

    const header = buildCookieHeader(jar.cookies);
    // Staleness is reported, NOT fatal: a wedged tab's cookies are often still valid, and refusing
    // to try would turn a maybe into a definite failure. The scheduled refresh uses only this
    // boolean, to decide on its rate-limited Firefox nudge.
    const staleNote = jar.stale
        ? " (Firefox's cookies look stale — its Google tab may be stuck; reload it if this keeps happening)"
        : "";

    if (!deps.rcs.isRunning()) {
        if (deps.rcs.stageCookies) {
            const staged = deps.rcs.stageCookies(header);
            if (staged === false) {
                throw new RcsUnavailableError(
                    "The RCS bridge was explicitly unpaired. Run pairing first before refreshing cookies.",
                    "unpaired",
                    jar.stale
                );
            }
            return {
                reauthed: false,
                staged: true,
                connected: false,
                stale: jar.stale,
                message: `The RCS bridge isn't running yet; fresh cookies are staged and will be applied as soon as it comes back.${staleNote}`
            };
        }
        throw new RcsUnavailableError(
            "The RCS sidecar is not running yet. Give it a moment, then retry.",
            "unavailable",
            jar.stale
        );
    }

    let connected: boolean;
    try {
        const rawResult = await sidecarFetch(deps, "POST", "/reauth-cookies", { cookies: header });
        const result = SidecarReauthResultSchema.safeParse(rawResult);
        if (!result.success) throw new Error("invalid sidecar re-authentication acknowledgement");
        connected = result.data.connected;
    } catch (error) {
        if (isSidecarControlHttpStatus(error, 409)) {
            deps.invalidateInFlightReconciliation();
            deps.closePhoneEpochGate();
            throw new RcsNotPairedError(
                "The RCS bridge isn't paired yet — pair Google Messages on the server dashboard first.",
                jar.stale
            );
        }
        if (error instanceof RcsUnavailableError && jar.stale && !error.stale) {
            throw new RcsUnavailableError(error.message, error.reason, true);
        }
        throw new RcsUnavailableError(
            "The RCS bridge could not apply the refreshed session. Try again in a moment.",
            "unavailable",
            jar.stale
        );
    }
    // Only an accepted hand-over is remembered. The missing-cookie, staged, and failed paths above
    // all leave the remembered sign-in as it was.
    rememberAcceptedSignIn(deps, signIn, jar);
    return {
        reauthed: true,
        ok: true,
        connected,
        stale: jar.stale,
        message: `Re-authenticated.${staleNote}`
    };
}

export interface RcsControlPlane {
    operations: Operation[];
    /**
     * Fixed-result trigger used by the daemon's scheduled refresh. Never throws. The RCS status
     * reports its last result and when it finished.
     */
    triggerFirefoxRefresh(): Promise<RcsRefreshOutcome>;
    /** Run automatic local maintenance only when no pair, unpair, or reauth work owns the gate. */
    tryRunMaintenance(work: () => Promise<void>): Promise<boolean>;
    /** Owns admission and exact draining for every control-plane entry point. */
    service: Service;
}

interface RcsControlGeneration {
    readonly pending: Set<Promise<unknown>>;
    readonly startupMutationRevision: number;
    startupTimer: ReturnType<typeof setTimeout> | null;
    startupProbes: number;
    startupRefreshAttempted: boolean;
}

/**
 * The RCS bridge control operations — pairing + status — each a thin admin-gated proxy onto the
 * `gator-rcs` sidecar's loopback HTTP API (see `packages/rcs-sidecar/README.md`). Kept OUT of the
 * other API operations because the sidecar-proxy concern (bearer auth, cookie
 * redaction, disabled/down handling) is meaningfully different from that file's IPC-channel
 * routing, and this way each op is independently unit-testable via `executeOperation`.
 *
 * `adminOnly: true` gates every op to Electron main's closed privileged proxy. Pairing remains a
 * local admin action; password and ordinary renderer-session clients are denied (403) (audit F15
 * posture).
 */
export function createRcsControlPlane(deps: RcsOperationDeps): RcsControlPlane {
    const runExclusive = createExclusiveRunner();
    // The last sign-in a Firefox refresh handed over successfully. Memory only; never exposed.
    const firefoxSignIn: FirefoxSignInMemory = { fingerprint: null };
    // What the status reports about the Firefox refreshes. Memory only; times and fixed words.
    const refreshHealth: RcsRefreshHealth = { lastScheduledRefresh: null, firefoxCookie: null };
    let controlMutationRevision = 0;
    const newGeneration = (): RcsControlGeneration => ({
        pending: new Set(),
        startupMutationRevision: controlMutationRevision,
        startupTimer: null,
        startupProbes: 0,
        startupRefreshAttempted: false
    });
    let generation = newGeneration();
    let phase: "open" | "stopping" | "stopped" = deps.startClosed === true ? "stopped" : "open";
    let lifecycleIntent = 0;
    let stopPromise: Promise<void> | null = null;

    const owns = (candidate: RcsControlGeneration): boolean => phase === "open" && generation === candidate;
    const unavailable = (): RcsUnavailableError => new RcsUnavailableError(RCS_UNAVAILABLE_ERROR.fallbackMessage);
    const rejectedUnavailable = <T>(): Promise<T> => {
        const rejected = Promise.reject<T>(unavailable());
        void rejected.catch(() => undefined);
        return rejected;
    };
    const admitGeneration = (): RcsControlGeneration | null => (owns(generation) ? generation : null);
    const trackOwned = <T>(owned: RcsControlGeneration, operation: Promise<T>): Promise<T> => {
        owned.pending.add(operation);
        void operation.then(
            () => owned.pending.delete(operation),
            () => owned.pending.delete(operation)
        );
        return operation;
    };
    const runOwned = <T>(work: (owned: RcsControlGeneration) => Promise<T>): Promise<T> => {
        const owned = admitGeneration();
        if (!owned) return rejectedUnavailable();
        return trackOwned(
            owned,
            Promise.resolve().then(() => work(owned))
        );
    };
    const runOwnedOr = <T>(closed: () => T, work: () => Promise<T>): Promise<T> => {
        const owned = admitGeneration();
        if (!owned) return Promise.resolve(closed());
        return trackOwned(owned, Promise.resolve().then(work));
    };
    const assertOwned = (owned: RcsControlGeneration): void => {
        if (!owns(owned)) throw unavailable();
    };
    const clearStartupTimer = (owned: RcsControlGeneration): void => {
        if (owned.startupTimer) clearTimeout(owned.startupTimer);
        owned.startupTimer = null;
    };
    const runControlOperation = <T>(work: () => Promise<T>): Promise<T> =>
        runOwned(owned => {
            assertOwned(owned);
            // An explicit pair, unpair, or pasted-cookie reauth supersedes automatic recovery,
            // even if it is still waiting for the FIFO or keeps the same child process.
            controlMutationRevision += 1;
            clearStartupTimer(owned);
            return runExclusive.run(async () => {
                // Work admitted before stop but still queued has not begun a side effect. Do not
                // let it extend teardown or run against a later generation's dependencies.
                assertOwned(owned);
                // The owner is changing the session on purpose, so the next Firefox refresh learns
                // the sign-in afresh instead of warning that it changed. Forgetting it inside the
                // FIFO means a refresh queued ahead of this cannot bring the old sign-in back.
                firefoxSignIn.fingerprint = null;
                return await work();
            });
        });
    const tryRunMaintenance = (work: () => Promise<void>): Promise<boolean> => {
        const owned = admitGeneration();
        if (!owned) return Promise.resolve(false);
        const attempt = runExclusive.tryRun(async () => {
            assertOwned(owned);
            await work();
            assertOwned(owned);
        });
        return trackOwned(owned, attempt).then(result => result.acquired);
    };
    const startIfCurrent = (intent: number): void => {
        if (lifecycleIntent !== intent || phase !== "stopped") return;
        generation = newGeneration();
        phase = "open";
        stopPromise = null;
        if (deps.startClosed === true) scheduleStartupRecovery(generation);
    };
    const finishStop = (stoppingGeneration: RcsControlGeneration): void => {
        if (generation === stoppingGeneration && phase === "stopping") phase = "stopped";
    };
    const service: Service = {
        name: "rcs-control-plane",
        start() {
            const intent = ++lifecycleIntent;
            if (phase === "open") return Promise.resolve();
            if (phase === "stopping" && stopPromise) {
                return stopPromise.then(
                    () => startIfCurrent(intent),
                    () => startIfCurrent(intent)
                );
            }
            startIfCurrent(intent);
            return Promise.resolve();
        },
        stop() {
            deps.closePhoneEpochGate();
            lifecycleIntent += 1;
            if (stopPromise) return stopPromise;
            if (phase === "stopped") return Promise.resolve();

            const stoppingGeneration = generation;
            clearStartupTimer(stoppingGeneration);
            // Close admission synchronously. Exact drain is deliberate: once pair/unpair/reauth
            // begins, force-forgetting it could let remote and local mutations escape ownership.
            phase = "stopping";
            const stopping = Promise.resolve().then(async () => {
                await Promise.allSettled([...stoppingGeneration.pending]);
            });
            stopPromise = stopping;
            void stopping.then(
                () => finishStop(stoppingGeneration),
                () => finishStop(stoppingGeneration)
            );
            return stopping;
        }
    };
    const statusContract = AdminDashboardOperations.getRcsStatus;
    const pairStatusContract = AdminDashboardOperations.getRcsPairStatus;
    const pairStartContract = AdminDashboardOperations.startRcsPairing;
    const unpairContract = AdminDashboardOperations.unpairRcs;
    const reauthCookiesContract = AdminDashboardOperations.reauthRcsCookies;
    let lastReauthNowAcceptedAt: number | null = null;
    let refreshInFlight: {
        readonly generation: RcsControlGeneration;
        readonly operation: Promise<ReauthNowResult>;
    } | null = null;
    const refreshForHttp = (beforeRefresh?: () => void): Promise<ReauthNowResult> => {
        const owned = admitGeneration();
        if (!owned) return rejectedUnavailable();
        // Coalesce both remote and local requests while one refresh is queued/running. The FIFO
        // preserves ordering against pair/unpair; coalescing prevents an authenticated caller from
        // building an unbounded backlog of identical Firefox reads and sidecar reconnects.
        if (refreshInFlight?.generation === owned) return refreshInFlight.operation;
        controlMutationRevision += 1;
        const refresh = trackOwned(
            owned,
            Promise.resolve().then(() =>
                runExclusive.run(async () => {
                    assertOwned(owned);
                    beforeRefresh?.();
                    return await refreshFromFirefox(deps, firefoxSignIn, refreshHealth);
                })
            )
        );
        const inFlight = { generation: owned, operation: refresh };
        refreshInFlight = inFlight;
        void refresh.then(
            () => {
                if (refreshInFlight === inFlight) refreshInFlight = null;
            },
            () => {
                if (refreshInFlight === inFlight) refreshInFlight = null;
            }
        );
        return refresh;
    };
    /**
     * Check a running sidecar's /status fields as the public status. The daemon's own health
     * fields come last, so the sidecar's document can never supply them.
     */
    const runningStatus = (sidecarFields: Record<string, unknown>) =>
        RcsStatusResultSchema.safeParse({
            ...sidecarFields,
            available: true,
            enabled: true,
            running: true,
            lastMessageReceivedAt: deps.lastMessageReceivedAt?.() ?? null,
            lastScheduledRefresh: refreshHealth.lastScheduledRefresh,
            firefoxCookie: refreshHealth.firefoxCookie
        });
    const logStartupRecovery = (result: "applied" | "staged" | "unavailable" | "scheduling-unavailable"): void => {
        try {
            deps.logger.info(`rcs startup recovery; result=${result}`);
        } catch {
            // Fixed diagnostics must not alter recovery, scheduling, or shutdown ownership.
        }
    };
    const scheduleStartupRecovery = (owned: RcsControlGeneration): void => {
        if (
            !owns(owned) ||
            owned.startupTimer ||
            owned.startupRefreshAttempted ||
            owned.startupProbes >= STARTUP_RECOVERY_MAX_PROBES ||
            controlMutationRevision !== owned.startupMutationRevision ||
            !deps.enabled() ||
            !deps.rcs.isAvailable() ||
            !deps.rcs.acceptsRecoveryCookies()
        ) {
            return;
        }
        try {
            owned.startupTimer = setTimeout(() => {
                owned.startupTimer = null;
                const probe = trackOwned(owned, Promise.resolve().then(async () => {
                    if (
                        !owns(owned) ||
                        controlMutationRevision !== owned.startupMutationRevision ||
                        !deps.enabled() ||
                        !deps.rcs.acceptsRecoveryCookies()
                    ) return;
                    owned.startupProbes += 1;
                    if (!deps.rcs.isRunning()) {
                        scheduleStartupRecovery(owned);
                        return;
                    }
                    const childGeneration = deps.rcs.admissionGeneration?.();
                    const raw = await sidecarFetch(
                        deps, "GET", "/status", undefined, deps.statusTimeoutMs ?? SIDECAR_STATUS_TIMEOUT_MS
                    );
                    assertOwned(owned);
                    if (
                        controlMutationRevision !== owned.startupMutationRevision ||
                        deps.rcs.admissionGeneration?.() !== childGeneration ||
                        !deps.enabled() ||
                        !deps.rcs.acceptsRecoveryCookies()
                    ) return;
                    const fields = detachSidecarStatusRecord(raw);
                    const status = runningStatus(fields ?? {});
                    if (!fields || !status.success || !("phoneID" in status.data)) {
                        throw unavailable();
                    }
                    if (!status.data.paired) {
                        // HTTP can answer before the child finishes loading its saved session.
                        scheduleStartupRecovery(owned);
                        return;
                    }
                    if (status.data.connected || !["paired", "failed"].includes(status.data.state)) return;
                    owned.startupRefreshAttempted = true;
                    const result = await refreshForHttp(() => {
                        // Recheck inside the mutation FIFO: status alone cannot authorize a later
                        // cookie read after child replacement, explicit session work, or shutdown.
                        assertOwned(owned);
                        if (
                            controlMutationRevision !== owned.startupMutationRevision + 1 ||
                            deps.rcs.admissionGeneration?.() !== childGeneration ||
                            !deps.enabled() ||
                            !deps.rcs.isRunning() ||
                            !deps.rcs.acceptsRecoveryCookies()
                        ) {
                            throw unavailable();
                        }
                    });
                    if (owns(owned)) logStartupRecovery(result.staged === true ? "staged" : "applied");
                }));
                void probe.catch(() => {
                    if (!owns(owned)) return;
                    logStartupRecovery("unavailable");
                    // Retry readiness only, never an already-attempted credential refresh.
                    scheduleStartupRecovery(owned);
                });
            }, STARTUP_RECOVERY_DELAY_MS);
            owned.startupTimer.unref?.();
        } catch {
            logStartupRecovery("scheduling-unavailable");
        }
    };
    const stoppedStatus = (): RcsStatusResult => ({ ...RCS_STATUS_UNAVAILABLE_FIXTURE });
    const stoppedPairStatus = (): RcsPairStatusResult => ({ ...RCS_PAIR_STATUS_UNREACHABLE_FIXTURE });
    const operations: Operation[] = [
        defineContractOperation({
            ...statusContract,
            auth: true,
            adminOnly: true,
            input: RcsStatusInputSchema,
            outputSchema: RcsStatusResultSchema,
            summary:
                "RCS bridge capability and liveness (available / enabled / running / paired / connected / phoneID)",
            examples: [
                {
                    name: "disabled-bridge",
                    input: {},
                    output: {
                        available: true,
                        enabled: false,
                        running: false,
                        paired: false,
                        connected: false,
                        state: "disabled"
                    }
                }
            ],
            handler: (): Promise<RcsStatusResult> =>
                runOwnedOr(stoppedStatus, async () => {
                    // Never throws — this is also the plain health probe. Report capability first,
                    // then the local gate/process state; only a running sidecar is proxied via `/status`.
                    if (!deps.rcs.isAvailable()) {
                        return {
                            available: false,
                            enabled: deps.enabled(),
                            running: false,
                            paired: false,
                            connected: false,
                            state: "unavailable"
                        };
                    }
                    if (!deps.enabled()) {
                        return {
                            available: true,
                            enabled: false,
                            running: false,
                            paired: false,
                            connected: false,
                            state: "disabled"
                        };
                    }
                    if (!deps.rcs.isRunning()) {
                        // "starting" is only honest while the child is genuinely coming up. A
                        // crash-looping sidecar reported as "starting" is what kept the operator
                        // waiting for four days, so once the supervisor is on the slow ladder we
                        // say "failed" with fixed public guidance. Exit details stay in local logs.
                        if (deps.rcs.onSlowLadder === true) {
                            return {
                                available: true,
                                enabled: true,
                                running: false,
                                paired: false,
                                connected: false,
                                state: "failed",
                                error: RCS_STATUS_LAUNCH_FAILED_MESSAGE
                            };
                        }
                        return {
                            available: true,
                            enabled: true,
                            running: false,
                            paired: false,
                            connected: false,
                            state: "starting"
                        };
                    }
                    try {
                        const rawStatus = await sidecarFetch(
                            deps,
                            "GET",
                            "/status",
                            undefined,
                            deps.statusTimeoutMs ?? SIDECAR_STATUS_TIMEOUT_MS
                        );
                        const statusFields = detachSidecarStatusRecord(rawStatus);
                        if (!statusFields) {
                            throw new RcsUnavailableError("The RCS bridge returned an invalid status document.");
                        }
                        const status = runningStatus(statusFields);
                        if (!status.success || !("phoneID" in status.data)) {
                            throw new RcsUnavailableError("The RCS bridge returned an invalid status document.");
                        }
                        return status.data;
                    } catch (e) {
                        deps.logger.debug(`rcs-status: sidecar status unreachable; ${formatSafeErrorMetadata(e)}`);
                        return {
                            available: true,
                            enabled: true,
                            running: true,
                            paired: false,
                            connected: false,
                            state: "unreachable",
                            error: RCS_STATUS_UNREACHABLE_MESSAGE
                        };
                    }
                })
        }),
        defineContractOperation({
            ...pairStatusContract,
            auth: true,
            adminOnly: true,
            input: RcsPairStatusInputSchema,
            outputSchema: RcsPairStatusResultSchema,
            summary: "Current Gaia pairing state (+ confirmation emoji while awaiting the tap)",
            examples: [{ name: "idle-pairing", input: {}, output: { state: "idle" } }],
            handler: (): Promise<RcsPairStatusResult> =>
                runOwnedOr(stoppedPairStatus, async () => {
                    // Non-throwing like rcs-status so the page can poll it freely.
                    if (!deps.enabled()) return { state: "disabled" };
                    if (!deps.rcs.isRunning()) return { state: "idle" };
                    try {
                        const body = await readSidecarPairStatus(
                            deps,
                            deps.statusTimeoutMs ?? SIDECAR_STATUS_TIMEOUT_MS
                        );
                        return publicPairStatus(body);
                    } catch (error) {
                        deps.logger.debug(
                            `rcs-pair-status: sidecar status unreachable; ${formatSafeErrorMetadata(error)}`
                        );
                        return {
                            state: "unreachable",
                            error: RCS_STATUS_UNREACHABLE_MESSAGE
                        };
                    }
                })
        }),
        defineContractOperation({
            ...pairStartContract,
            auth: true,
            adminOnly: true,
            input: RcsPairStartInputSchema,
            outputSchema: RcsPairStartResultSchema,
            errors: [RCS_UNAVAILABLE_ERROR],
            summary: "Begin Gaia pairing with pasted Google cookies / copy-as-cURL",
            examples: [
                {
                    name: "pairing-started",
                    input: { cookies: "SID=example; HSID=example" },
                    output: { started: true, state: "pairing" }
                }
            ],
            handler: async (_ctx, input) =>
                await runControlOperation(async () => {
                    ensureUp(deps);
                    deps.closePhoneEpochGate();
                    let outcome: { ok: true; value: RcsPairStartResult } | { ok: false; error: unknown };
                    try {
                        let quiesced = false;
                        try {
                            quiesced = await deps.localCleanup.quiesce();
                        } catch (error) {
                            deps.logger.error(
                                `rcs-pair-start: local RCS writer drain failed; ${formatSafeErrorMetadata(error)}`
                            );
                        }
                        if (!quiesced) {
                            throw new RcsUnavailableError(
                                "Local RCS sync could not be paused and drained safely. Pairing was not started; retry."
                            );
                        }

                        // CRITICAL: never log `input.cookies` — they are live Google session credentials.
                        deps.logger.info("rcs-pair-start: kicking off Gaia pairing (cookies redacted)");
                        await postSessionChange(deps, "/pair/start", { cookies: input.cookies });
                        deps.rcs.allowStagedCookies();
                        // Return the initial pair state so the UI can render it immediately, then poll.
                        const status = await readSidecarPairStatus(deps);
                        outcome = { ok: true, value: { started: true as const, ...publicPairStatus(status) } };
                    } catch (error) {
                        outcome = { ok: false, error };
                    }

                    let resumed = false;
                    try {
                        resumed = await deps.localCleanup.resume();
                    } catch (error) {
                        deps.logger.error(
                            `rcs-pair-start: local RCS writer resume failed; ${formatSafeErrorMetadata(error)}`
                        );
                    }
                    if (!resumed) {
                        throw new RcsUnavailableError(
                            "Local RCS sync did not resume safely after pairing. Try again in a moment."
                        );
                    }
                    if (!outcome.ok) throw outcome.error;
                    return outcome.value;
                })
        }),
        defineContractOperation({
            ...reauthCookiesContract,
            auth: true,
            adminOnly: true,
            input: RcsReauthCookiesInputSchema,
            outputSchema: RcsReauthCookiesResultSchema,
            errors: [
                RCS_UNAVAILABLE_ERROR,
                {
                    status: 409,
                    type: "rcs_not_paired",
                    retryable: false,
                    description: "The RCS bridge must be paired before its cookies can be refreshed.",
                    exampleMessage: "The RCS bridge isn't paired yet — run the pairing flow first.",
                    fallbackMessage: "The RCS bridge isn't paired yet — run the pairing flow first."
                }
            ],
            summary: "Refresh an EXPIRED session's Google cookies WITHOUT re-pairing (libgm v0.6.0+)",
            examples: [
                {
                    name: "cookies-staged",
                    input: { cookies: "SID=example; HSID=example" },
                    output: {
                        reauthed: false,
                        staged: true,
                        connected: false,
                        message: "The RCS sidecar is restarting; cookies were staged for retry."
                    }
                }
            ],
            handler: async (_ctx, input) =>
                await runControlOperation(async () => {
                    if (!deps.enabled()) {
                        throw new RcsUnavailableError(
                            "The RCS bridge is disabled. Enable it on the Google Messages (RCS) page first."
                        );
                    }
                    // STAGE, don't discard. Cookies can arrive while the child is down. The old refresh
                    // LaunchAgent once posted its cookies here every 15 minutes, whatever the child's
                    // state (the daemon now refreshes from Firefox itself every 5 minutes), and
                    // rejecting them threw away the exact credential that would have repaired the
                    // bridge (388 times over four days). Hold them and apply them the moment the
                    // child answers /status again.
                    if (!deps.rcs.isRunning()) {
                        if (deps.rcs.stageCookies) {
                            const staged = deps.rcs.stageCookies(input.cookies);
                            if (staged !== true) {
                                throw new RcsUnavailableError(
                                    "The RCS bridge was explicitly unpaired. Run pairing first before refreshing cookies."
                                );
                            }
                            return {
                                reauthed: false,
                                staged: true,
                                connected: false,
                                message:
                                    "The RCS sidecar is not running; these cookies are staged and will be applied as soon as it comes back."
                            } as const;
                        }
                        throw new RcsUnavailableError(
                            "The RCS sidecar is not running yet. Give it a moment after enabling, then retry."
                        );
                    }
                    // CRITICAL: never log `input.cookies` — they are live Google session credentials.
                    deps.logger.info(
                        "rcs-reauth-cookies: applying fresh cookies to the live session (cookies redacted)"
                    );
                    try {
                        // The sidecar applies the cookies + reconnects asynchronously; the UI re-polls
                        // `rcs-status` for the settled connection state (reconnect is not instantaneous).
                        const rawResult = await sidecarFetch(deps, "POST", "/reauth-cookies", {
                            cookies: input.cookies
                        });
                        const result = SidecarReauthResultSchema.safeParse(rawResult);
                        if (!result.success) {
                            throw new RcsUnavailableError(
                                "The RCS bridge did not confirm that refreshed cookies were applied."
                            );
                        }
                        return {
                            reauthed: true,
                            ok: true,
                            connected: result.data.connected
                        } as const;
                    } catch (e) {
                        // 409 = the bridge isn't paired; refreshing cookies is meaningless there.
                        if (isSidecarControlHttpStatus(e, 409)) {
                            deps.invalidateInFlightReconciliation();
                            deps.closePhoneEpochGate();
                            throw new RcsNotPairedError(
                                "The RCS bridge isn't paired yet — run the pairing flow first, then refresh cookies."
                            );
                        }
                        if (e instanceof RcsUnavailableError) throw e;
                        throw new RcsUnavailableError(
                            "The RCS bridge did not return a valid re-authentication result."
                        );
                    }
                })
        }),
        defineContractOperation({
            name: "rcs-reauth-now",
            method: "POST",
            path: "/api/v1/rcs/reauth-now",
            auth: true,
            // DELIBERATELY NOT adminOnly. Every other mutating RCS op is dashboard-only because it
            // takes Google COOKIES as input, and those must never leave the Mac. This one takes NO
            // credentials at all — it tells the server to read its OWN Firefox jar and apply it —
            // so a password-authed phone can safely trigger it. That is the whole point: the app's
            // "RCS disconnected, re-authenticate on the server dashboard" notice was previously
            // impossible to act on from the phone.
            adminOnly: false,
            input: z.object({}).passthrough(),
            outputSchema: ReauthNowResultSchema,
            errors: [
                RCS_UNAVAILABLE_ERROR,
                {
                    status: 409,
                    type: "rcs_not_paired",
                    retryable: false,
                    description: "The RCS bridge must be paired before its cookies can be refreshed.",
                    exampleMessage: "The RCS bridge isn't paired yet — pair Google Messages first.",
                    fallbackMessage: "The RCS bridge isn't paired yet — pair Google Messages first."
                }
            ],
            summary:
                "Re-authenticate the RCS bridge using the server's own Firefox cookies (no credentials from the caller)",
            examples: [
                {
                    name: "server-reauthenticated",
                    input: {},
                    output: {
                        reauthed: true,
                        stale: false,
                        ok: true,
                        connected: true,
                        message: "Re-authenticated."
                    }
                }
            ],
            handler: async () => {
                // One accepted call a minute. A refused call gets the usual retryable 503: the frozen
                // v1 status list has no 429 (error-report ingestion answers its limit the same way).
                // A clock that moved backwards accepts the call rather than refusing it for long.
                const now = Date.now();
                const sinceLast = lastReauthNowAcceptedAt === null ? null : now - lastReauthNowAcceptedAt;
                if (sinceLast !== null && sinceLast >= 0 && sinceLast < REAUTH_NOW_MIN_INTERVAL_MS) {
                    throw unavailable();
                }
                lastReauthNowAcceptedAt = now;
                return await refreshForHttp();
            }
        }),
        defineContractOperation({
            ...unpairContract,
            auth: true,
            adminOnly: true,
            input: RcsUnpairInputSchema,
            outputSchema: RcsUnpairResultSchema,
            errors: [RCS_UNAVAILABLE_ERROR],
            summary: "Disconnect, delete the session, and clear local RCS metadata and decrypted media",
            examples: [
                {
                    name: "unpaired-and-cleared",
                    input: {},
                    output: RCS_UNPAIR_SUCCESS_FIXTURE
                },
                {
                    name: "unpaired-with-incomplete-local-cleanup",
                    input: {},
                    output: {
                        unpaired: true,
                        quiesced: true,
                        resumed: true,
                        localDataCleared: false,
                        databaseCleared: true,
                        mediaCleared: false
                    }
                }
            ],
            handler: async (): Promise<RcsUnpairResult> =>
                await runControlOperation(async () => {
                    deps.closePhoneEpochGate();
                    ensureUp(deps);
                    let quiesced = false;
                    let resumed = false;
                    let databaseCleared = false;
                    let mediaCleared = false;
                    try {
                        try {
                            quiesced = await deps.localCleanup.quiesce();
                        } catch (error) {
                            deps.logger.error(
                                `rcs-unpair: local RCS writer drain failed; ${formatSafeErrorMetadata(error)}`
                            );
                        }
                        if (!quiesced) {
                            deps.logger.warn(
                                "rcs-unpair: local RCS writer drain was not assured; sidecar left untouched"
                            );
                            throw new RcsUnavailableError(
                                "Local RCS sync could not be paused and drained safely. Nothing was unpaired or cleared; retry."
                            );
                        }

                        try {
                            await deps.localCleanup.requirePhoneEpochCleanup();
                        } catch (error) {
                            deps.logger.error(
                                `rcs-unpair: cleanup requirement could not be persisted; ${formatSafeErrorMetadata(error)}`
                            );
                            throw new RcsUnavailableError(
                                "Local RCS cleanup could not be made durable. Nothing was unpaired or cleared; retry."
                            );
                        }

                        deps.logger.info("rcs-unpair: local writers drained; deleting the session and local RCS cache");
                        await postSessionChange(deps, "/unpair", {});
                        deps.rcs.clearStagedCookies();

                        try {
                            await deps.localCleanup.clearDatabase();
                            databaseCleared = true;
                        } catch (error) {
                            deps.logger.error(
                                `rcs-unpair: local database cleanup failed after session deletion; ${formatSafeErrorMetadata(
                                    error
                                )}`
                            );
                        }
                        try {
                            await deps.localCleanup.clearMedia();
                            mediaCleared = true;
                        } catch (error) {
                            deps.logger.error(
                                `rcs-unpair: decrypted-media cleanup failed after session deletion; ${formatSafeErrorMetadata(
                                    error
                                )}`
                            );
                        }
                    } finally {
                        try {
                            resumed = await deps.localCleanup.resume();
                            if (!resumed) deps.logger.error("rcs-unpair: one or more local RCS writers did not resume");
                        } catch (error) {
                            deps.logger.error(
                                `rcs-unpair: local RCS writer resume failed; ${formatSafeErrorMetadata(error)}`
                            );
                        }
                    }
                    return {
                        unpaired: true as const,
                        quiesced: true as const,
                        resumed,
                        localDataCleared: databaseCleared && mediaCleared,
                        databaseCleared,
                        mediaCleared
                    };
                })
        })
    ];

    const triggerFirefoxRefresh = async (): Promise<RcsRefreshOutcome> => {
        let outcome: RcsRefreshOutcome;
        try {
            const result = await refreshForHttp();
            outcome = {
                result: result.staged === true ? "staged" : "applied",
                stale: result.stale
            };
        } catch (error) {
            if (error instanceof RcsUnavailableError) {
                outcome = { result: error.reason, stale: error.stale };
            } else if (error instanceof RcsNotPairedError) {
                outcome = { result: "unpaired", stale: error.stale };
            } else {
                deps.logger.warn(`rcs local refresh failed; ${formatSafeErrorMetadata(error)}`);
                outcome = { result: "unavailable", stale: false };
            }
        }
        // Only the daemon's 5-minute timer calls this, so this is the timer's last run.
        refreshHealth.lastScheduledRefresh = { result: outcome.result, at: Date.now() };
        return outcome;
    };

    return { operations, triggerFirefoxRefresh, tryRunMaintenance, service };
}

/**
 * Backward-compatible operation-list facade for callers that do not supervise the local trigger.
 * Its default-open control plane preserves the historical standalone operation behavior.
 */
export function buildRcsOperations(deps: RcsOperationDeps): Operation[] {
    return createRcsControlPlane(deps).operations;
}

import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import type { Logger } from "../../core/logger";
import { buildCookieHeader, readFirefoxGoogleCookies, type CookieJar } from "../../rcs/firefoxCookies";

/**
 * The slice of {@link RcsSidecarService} these ops need to reach the loopback sidecar HTTP API.
 * A narrow interface (not the concrete class) so the operations are trivially fakeable in tests;
 * `RcsSidecarService` satisfies it structurally (`baseUrl()`, `secret`, `isRunning()`).
 */
export interface RcsSidecarHandle {
    baseUrl(): string;
    readonly secret: string;
    isRunning(): boolean;
    /** Hold fresh cookies until the child revives (see RcsSidecarService.stageCookies). */
    stageCookies?(cookies: string): void;
    /** True when the supervisor has abandoned fast restarts and is on the slow ladder. */
    readonly onSlowLadder?: boolean;
    /** Why the child last exited — surfaced so the UI never says "starting" for a dead one. */
    readonly lastExitReason?: string | null;
}

export interface RcsOperationDeps {
    rcs: RcsSidecarHandle;
    /** Live config gate (`rcsEnabled`) — read fresh each call, like ZrokTunnel's settings. */
    enabled: () => boolean;
    logger: Logger;
    /** Injectable for tests; defaults to the global `fetch`. */
    fetchImpl?: typeof fetch;
    /** Injectable for tests; defaults to reading the server's own Firefox profile. */
    readCookies?: () => CookieJar;
    /** Per-call sidecar timeouts. Default {@link SIDECAR_CONTROL_TIMEOUT_MS} /
     * {@link SIDECAR_STATUS_TIMEOUT_MS}; tests shorten them so the wedged-bridge guard runs in
     * milliseconds instead of a real minute. */
    controlTimeoutMs?: number;
    statusTimeoutMs?: number;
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
     * temporarily down, retry" — the refresh LaunchAgent and the app both need to tell those
     * apart, and for four days the only signal either got was an opaque 500.
     */
    readonly status = 503;

    constructor(message: string) {
        super(message);
        this.name = "RcsUnavailableError";
    }
}

/**
 * Thrown by `rcs-reauth-cookies` when the sidecar answers `409 "not paired"` — refreshing cookies
 * only makes sense on a live (paired) session. The UI surfaces this as "pair first", and
 * {@link executeOperation} maps the bare throw to a clean typed message (never a stack).
 */
export class RcsNotPairedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RcsNotPairedError";
    }
}

/** Guard the mutating pairing ops: they require the bridge enabled AND the sidecar running. */
function ensureUp(deps: RcsOperationDeps): void {
    if (!deps.enabled()) {
        throw new RcsUnavailableError("The RCS bridge is disabled. Enable it on the Google Messages (RCS) page first.");
    }
    if (!deps.rcs.isRunning()) {
        throw new RcsUnavailableError("The RCS sidecar is not running yet. Give it a moment after enabling, then retry.");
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
 * "Reconnect" button, the dashboard pairing flow, and the 15-minute cookie-refresh LaunchAgent —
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

/**
 * Proxy a request to the loopback sidecar with the per-boot bearer. NEVER logs the body (it may
 * carry Google session cookies) or the secret. On a non-2xx the sidecar answers `{"error":"..."}`,
 * which we surface as a clean message.
 *
 * A timeout surfaces as {@link RcsUnavailableError} (503, "retry later") rather than a 500: a
 * sidecar that stopped answering is a temporarily-down subsystem, not a broken server, and the
 * refresh LaunchAgent and the app both branch on exactly that distinction.
 */
async function sidecarFetch<T = Record<string, unknown>>(
    deps: RcsOperationDeps,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutMs?: number
): Promise<T> {
    const bound = timeoutMs ?? deps.controlTimeoutMs ?? SIDECAR_CONTROL_TIMEOUT_MS;
    const f = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
    const hasBody = body !== undefined;
    let res: Response;
    let text: string;
    try {
        res = await f(`${deps.rcs.baseUrl()}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${deps.rcs.secret}`,
                ...(hasBody ? { "Content-Type": "application/json" } : {})
            },
            ...(hasBody ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(bound)
        });
        // The body read is INSIDE the try deliberately: the signal aborts the response STREAM as
        // well as the request, so a reply whose headers arrive and whose body then stalls rejects
        // out of text(), not fetch(). Left outside, that escapes as a bare AbortError and becomes
        // a 500 — the one status the callers must not see for a merely-unresponsive bridge.
        text = await res.text();
    } catch (e) {
        const name = (e as { name?: unknown } | null)?.name;
        if (name === "TimeoutError" || name === "AbortError") {
            // Path only — NEVER the body (it may carry Google session cookies).
            deps.logger.warn(`rcs sidecar ${method} ${path} timed out after ${bound}ms — the bridge is wedged`);
            throw new RcsUnavailableError(
                "The RCS bridge stopped responding. It will be restarted automatically — try again in a moment."
            );
        }
        throw e;
    }
    if (!res.ok) {
        let detail = `RCS sidecar responded ${res.status}`;
        try {
            const parsed = text ? (JSON.parse(text) as { error?: unknown }) : null;
            if (parsed && typeof parsed.error === "string") detail = parsed.error;
        } catch {
            /* non-JSON error body — keep the status-code message */
        }
        // Attach the HTTP status so callers can map specific codes (e.g. 409 → not-paired) without
        // re-parsing the body. Additive: existing callers that only read `.message` are unaffected.
        const err = new Error(detail) as Error & { status?: number };
        err.status = res.status;
        throw err;
    }
    // 202 (pair/start) / 200 with an empty body → treat as `{}`.
    return (text ? JSON.parse(text) : {}) as T;
}

/**
 * The RCS bridge control operations — pairing + status — each a thin admin-gated proxy onto the
 * `gator-rcs` sidecar's loopback HTTP API (see `packages/rcs-sidecar/README.md`). Kept OUT of the
 * legacy admin-command dispatcher because the sidecar-proxy concern (bearer auth, cookie
 * redaction, disabled/down handling) is meaningfully different from that file's IPC-channel
 * routing, and this way each op is independently unit-testable via `executeOperation`.
 *
 * `adminOnly: true` gates every op to the trusted LOCAL admin UI (`x-bbd-local-auth`) — pairing
 * is a local admin action driven from the loopback dashboard, never the mobile app. A remote
 * password-authed client is denied (403) even with the correct password (audit F15 posture).
 */
export function buildRcsOperations(deps: RcsOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "rcs-status",
            method: "GET",
            path: "/api/v1/rcs/status",
            auth: true,
            adminOnly: true,
            input: z.object({}).passthrough(),
            summary: "RCS bridge liveness (enabled / running / paired / connected / phoneID)",
            handler: async () => {
                // Never throws — this is also the plain health probe. Report the local gate state
                // when the bridge is disabled or the child hasn't come up, else proxy `/status`.
                if (!deps.enabled()) {
                    return { enabled: false, running: false, paired: false, connected: false, state: "disabled" };
                }
                if (!deps.rcs.isRunning()) {
                    // "starting" is only honest while the child is genuinely coming up. A
                    // crash-looping sidecar reported as "starting" is what kept the operator
                    // waiting for four days, so once the supervisor is on the slow ladder we
                    // say "failed" and hand over the exit reason.
                    const failed = deps.rcs.onSlowLadder === true;
                    return {
                        enabled: true,
                        running: false,
                        paired: false,
                        connected: false,
                        state: failed ? "failed" : "starting",
                        ...(deps.rcs.lastExitReason ? { error: deps.rcs.lastExitReason } : {})
                    };
                }
                try {
                    const status = await sidecarFetch(deps, "GET", "/status", undefined, deps.statusTimeoutMs ?? SIDECAR_STATUS_TIMEOUT_MS);
                    return { enabled: true, running: true, ...status };
                } catch (e) {
                    deps.logger.debug(`rcs-status: sidecar /status unreachable: ${(e as Error)?.message ?? e}`);
                    return {
                        enabled: true,
                        running: true,
                        paired: false,
                        connected: false,
                        state: "unreachable",
                        error: (e as Error)?.message ?? String(e)
                    };
                }
            }
        }),
        defineOperation({
            name: "rcs-pair-status",
            method: "GET",
            path: "/api/v1/rcs/pair/status",
            auth: true,
            adminOnly: true,
            input: z.object({}).passthrough(),
            summary: "Current Gaia pairing state (+ confirmation emoji while awaiting the tap)",
            handler: async () => {
                // Non-throwing like rcs-status so the page can poll it freely.
                if (!deps.enabled()) return { state: "disabled" };
                if (!deps.rcs.isRunning()) return { state: "idle" };
                const body = await sidecarFetch<{ state?: string; emoji?: string; error?: string; lastError?: string }>(
                    deps,
                    "GET",
                    "/pair/status"
                );
                return {
                    state: body.state ?? "idle",
                    ...(body.emoji ? { emoji: body.emoji } : {}),
                    // The sidecar names the failure `lastError`; expose it as `error` for the UI.
                    ...(body.error || body.lastError ? { error: body.error ?? body.lastError } : {})
                };
            }
        }),
        defineOperation({
            name: "rcs-pair-start",
            method: "POST",
            path: "/api/v1/rcs/pair/start",
            auth: true,
            adminOnly: true,
            input: z.object({ cookies: z.string().min(1) }),
            summary: "Begin Gaia pairing with pasted Google cookies / copy-as-cURL",
            handler: async (_ctx, input) => {
                ensureUp(deps);
                // CRITICAL: never log `input.cookies` — they are live Google session credentials.
                deps.logger.info("rcs-pair-start: kicking off Gaia pairing (cookies redacted)");
                await sidecarFetch(deps, "POST", "/pair/start", { cookies: input.cookies });
                // Return the initial pair state so the UI can render it immediately, then poll.
                const status = await sidecarFetch<{ state?: string; emoji?: string; error?: string; lastError?: string }>(
                    deps,
                    "GET",
                    "/pair/status"
                );
                return {
                    started: true,
                    state: status.state ?? "pairing",
                    ...(status.emoji ? { emoji: status.emoji } : {}),
                    ...(status.error || status.lastError ? { error: status.error ?? status.lastError } : {})
                };
            }
        }),
        defineOperation({
            name: "rcs-reauth-cookies",
            method: "POST",
            path: "/api/v1/rcs/reauth-cookies",
            auth: true,
            adminOnly: true,
            input: z.object({ cookies: z.string().min(1) }),
            summary: "Refresh an EXPIRED session's Google cookies WITHOUT re-pairing (libgm v0.6.0+)",
            handler: async (_ctx, input) => {
                if (!deps.enabled()) {
                    throw new RcsUnavailableError(
                        "The RCS bridge is disabled. Enable it on the Google Messages (RCS) page first."
                    );
                }
                // STAGE, don't discard. The refresh LaunchAgent fires every 15 min regardless of
                // the child's state; rejecting its delivery threw away the exact credential that
                // would have repaired the bridge (388 times over four days). Hold it and apply it
                // the moment the child answers /status again.
                if (!deps.rcs.isRunning()) {
                    if (deps.rcs.stageCookies) {
                        deps.rcs.stageCookies(input.cookies);
                        return {
                            reauthed: false,
                            staged: true,
                            connected: false,
                            message: "The RCS sidecar is not running; these cookies are staged and will be applied as soon as it comes back."
                        };
                    }
                    throw new RcsUnavailableError(
                        "The RCS sidecar is not running yet. Give it a moment after enabling, then retry."
                    );
                }
                // CRITICAL: never log `input.cookies` — they are live Google session credentials.
                deps.logger.info("rcs-reauth-cookies: applying fresh cookies to the live session (cookies redacted)");
                try {
                    // The sidecar applies the cookies + reconnects asynchronously; the UI re-polls
                    // `rcs-status` for the settled connection state (reconnect is not instantaneous).
                    const result = await sidecarFetch<{ ok?: boolean; connected?: boolean }>(
                        deps,
                        "POST",
                        "/reauth-cookies",
                        { cookies: input.cookies }
                    );
                    return { reauthed: true, ...result };
                } catch (e) {
                    // 409 = the bridge isn't paired; refreshing cookies is meaningless there.
                    if ((e as { status?: number })?.status === 409) {
                        throw new RcsNotPairedError(
                            "The RCS bridge isn't paired yet — run the pairing flow first, then refresh cookies."
                        );
                    }
                    throw e;
                }
            }
        }),
        defineOperation({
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
            summary: "Re-authenticate the RCS bridge using the server's own Firefox cookies (no credentials from the caller)",
            handler: async () => {
                if (!deps.enabled()) {
                    throw new RcsUnavailableError(
                        "The RCS bridge is disabled. Enable it on the Google Messages (RCS) page first."
                    );
                }
                const jar = deps.readCookies ? deps.readCookies() : readFirefoxGoogleCookies();
                // Log names and freshness ONLY — never a value.
                deps.logger.info(
                    `rcs-reauth-now: read ${Object.keys(jar.cookies).length} google cookies from Firefox` +
                        ` (profile ${jar.profile ?? "none"}, missing [${jar.missing.join(",")}],` +
                        ` rotating cookie age ${jar.rotatingAgeMs == null ? "n/a" : Math.round(jar.rotatingAgeMs / 60_000) + "min"})`
                );
                if (jar.missing.length > 0) {
                    throw new RcsUnavailableError(
                        `Firefox on the server isn't fully signed in to Google (missing ${jar.missing.join(", ")}). ` +
                            "Open a normal Firefox window on the server and sign in to messages.google.com."
                    );
                }
                const header = buildCookieHeader(jar.cookies);
                // Staleness is reported, NOT fatal: a wedged tab's cookies are often still valid,
                // and refusing to try would turn a maybe into a definite failure.
                const staleNote = jar.stale
                    ? " (Firefox's cookies look stale — its Google tab may be stuck; reload it if this keeps happening)"
                    : "";

                if (!deps.rcs.isRunning()) {
                    if (deps.rcs.stageCookies) {
                        deps.rcs.stageCookies(header);
                        return {
                            reauthed: false,
                            staged: true,
                            connected: false,
                            stale: jar.stale,
                            message: `The RCS bridge isn't running yet; fresh cookies are staged and will be applied as soon as it comes back.${staleNote}`
                        };
                    }
                    throw new RcsUnavailableError("The RCS sidecar is not running yet. Give it a moment, then retry.");
                }

                try {
                    const result = await sidecarFetch<{ ok?: boolean; connected?: boolean }>(
                        deps,
                        "POST",
                        "/reauth-cookies",
                        { cookies: header }
                    );
                    return { reauthed: true, stale: jar.stale, ...result, message: `Re-authenticated.${staleNote}` };
                } catch (e) {
                    if ((e as { status?: number })?.status === 409) {
                        throw new RcsNotPairedError(
                            "The RCS bridge isn't paired yet — pair Google Messages on the server dashboard first."
                        );
                    }
                    throw e;
                }
            }
        }),
        defineOperation({
            name: "rcs-unpair",
            method: "POST",
            path: "/api/v1/rcs/unpair",
            auth: true,
            adminOnly: true,
            input: z.object({}).passthrough(),
            summary: "Disconnect + delete the session (reset the bridge to unpaired)",
            handler: async () => {
                ensureUp(deps);
                deps.logger.info("rcs-unpair: disconnecting and clearing the RCS session");
                await sidecarFetch(deps, "POST", "/unpair", {});
                return { unpaired: true };
            }
        })
    ];
}

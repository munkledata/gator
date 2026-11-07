import fs from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import { types as utilTypes } from "node:util";
import { minimalChildProcessEnv, type ChildProcessEnvSource } from "../core/childProcessEnv";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { HealthStatus, Service } from "../core/lifecycle";
import { discardOutboundResponse, readBoundedResponseText } from "../networking/outboundRequest";
import { isRcsProviderEpoch } from "./rcsProviderIdentity";

/**
 * The default loopback port the sidecar binds when none is configured. It stays fixed on purpose.
 * After a bbd crash, an orphaned sidecar keeps holding this port while it finishes saving
 * rcs-session.json, so a replacement cannot bind and open the same file until it is done (see
 * packages/rcs-sidecar/README.md). An OS-chosen port would silently remove that fence.
 */
const DEFAULT_PORT = 8099;
/** How often we poll the sidecar's `GET /status` to confirm liveness. */
const HEALTH_POLL_MS = 15_000;
/**
 * Consecutive status probes that must go unanswered (a thrown or timed-out probe, not an answer
 * that merely fails validation) before the child is treated as alive-but-wedged and restarted
 * through the ordinary crash path.
 */
const MAX_CONSECUTIVE_PROBE_FAILURES = 4;
/** Leave headroom before the next normal poll while bounding a stalled fetch/body read. */
const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 10_000;
const MAX_STATUS_PROBE_TIMEOUT_MS = HEALTH_POLL_MS - 1;
const MAX_STATUS_RESPONSE_BYTES = 64 * 1024;
/** Match the established RCS control-plane deadline used for `/reauth-cookies`. */
const DEFAULT_COOKIE_APPLY_TIMEOUT_MS = 60_000;
const MAX_COOKIE_APPLY_TIMEOUT_MS = 60_000;
const MAX_COOKIE_APPLY_RESPONSE_BYTES = 64 * 1024;

// ---- restart policy ----
//
// A LIFETIME restart cap is what turned a crash into a four-day silent outage: the old
// `#MAX_RESTARTS = 6` with exponential backoff burned its entire budget in ~62 seconds,
// logged one `warn` into an in-memory ring buffer, and never tried again for the life of
// the process — including across a full app restart three days later, because each boot
// re-burned the same 6 attempts against the same un-bootable session.
//
// The correct shape already exists one package over, in `packages/server/src/main.ts`
// (the daemon's own crash-respawn policy): a ROLLING WINDOW, not a lifetime budget. We
// copy it, and then add the piece even that lacks — instead of giving up when the burst
// budget is exhausted, we fall back to a slow ladder that NEVER stops while RCS is
// enabled. A dead RCS bridge is silent (iMessage keeps flowing), so "give up and wait for
// a human" is the one policy guaranteed to produce a multi-day outage.
/** Fast-burst window: at most {@link MAX_RESTARTS_IN_WINDOW} restarts per this long. */
const RESTART_WINDOW_MS = 60_000;
/** Fast-burst budget inside {@link RESTART_WINDOW_MS}. */
const MAX_RESTARTS_IN_WINDOW = 5;
/** Fast-burst backoff ladder (ms), indexed by attempts already made in the window. */
const BURST_BACKOFF_MS = [500, 1000, 2000, 5000, 10_000];
/** First slow-revival delay once the burst budget is spent. */
const SLOW_RETRY_BASE_MS = 5 * 60_000;
/** Slow-revival ceiling — we keep retrying at this cadence forever. */
const SLOW_RETRY_MAX_MS = 60 * 60_000;
/** The Go sidecar gives its own HTTP shutdown up to ten seconds. */
const DEFAULT_STOP_GRACE_MS = 12_000;
/** Final bounded wait after forced termination. */
const DEFAULT_STOP_KILL_TIMEOUT_MS = 2_000;
const MAX_PROCESS_DEADLINE_MS = 60_000;
const STOP_FAILED_MESSAGE = "rcs sidecar did not exit after forced termination";

export interface RcsSettings {
    /** True when the user has enabled the RCS bridge (config `rcsEnabled`). */
    enabled: boolean;
    /** libgm liveness-ping cadence in minutes (config `rcsPingMinutes`); handed to the child. */
    pingMinutes: number;
}

/** The `/status` payload the sidecar answers with (subset we care about for health). */
export interface RcsSidecarStatus {
    paired: boolean;
    connected: boolean;
    state: string;
    phoneID?: string;
    providerEpoch?: string;
    lastPhoneResponse?: string;
    phoneResponding?: boolean;
    browserActive?: boolean;
}

/** Minimal child-process surface, so tests can inject a fake spawn (mirrors ZrokTunnel). */
export interface ChildHandle {
    stdout: { on(ev: "data", cb: (chunk: unknown) => void): void } | null;
    stderr: { on(ev: "data", cb: (chunk: unknown) => void): void } | null;
    on(ev: "exit" | "close" | "error", cb: (arg: unknown) => void): void;
    kill(signal?: "SIGTERM" | "SIGKILL"): boolean | void;
}
export interface SpawnOptions {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    stdio: ["pipe", "pipe", "pipe"];
}
export type SpawnLike = (cmd: string, args: string[], opts: SpawnOptions) => ChildHandle;

function adaptNodeOutputStream(stream: Readable | null): ChildHandle["stdout"] {
    if (!stream) return null;
    return {
        on(_event, callback) {
            stream.on("data", callback);
        }
    };
}

function spawnNodeSidecar(cmd: string, args: string[], opts: SpawnOptions): ChildHandle {
    const child = nodeSpawn(cmd, args, opts);
    return {
        stdout: adaptNodeOutputStream(child.stdout),
        stderr: adaptNodeOutputStream(child.stderr),
        on(event, callback) {
            if (event === "exit") child.on("exit", callback);
            else if (event === "close") child.on("close", callback);
            else child.on("error", callback);
        },
        kill(signal) {
            return child.kill(signal);
        }
    };
}

function isPrivateSessionFile(stats: fs.BigIntStats, uid: bigint): boolean {
    return (
        stats.isFile() &&
        !stats.isSymbolicLink() &&
        stats.uid === uid &&
        stats.nlink === 1n &&
        (stats.mode & 0o7777n) === 0o600n
    );
}

function sameSessionSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

/**
 * Conservatively classify the current final-component filesystem snapshot for recovery staging.
 * AuthData bytes remain exclusively owned, parsed, repaired, and persisted by the Go child.
 */
function hasSecureSessionCandidate(sessionFile: string): boolean {
    let fd: number | null = null;
    let admitted: boolean;
    try {
        const uid = process.geteuid?.();
        const noFollow = fs.constants.O_NOFOLLOW;
        const nonBlock = fs.constants.O_NONBLOCK;
        if (
            uid === undefined ||
            !Number.isInteger(uid) ||
            uid < 0 ||
            typeof noFollow !== "number" ||
            typeof nonBlock !== "number"
        ) {
            return false;
        }
        const expectedUID = BigInt(uid);
        const before = fs.lstatSync(sessionFile, { bigint: true });
        if (!isPrivateSessionFile(before, expectedUID)) return false;

        // O_NONBLOCK prevents a same-UID swap to a FIFO from hanging construction before fstat.
        fd = fs.openSync(sessionFile, fs.constants.O_RDONLY | noFollow | nonBlock);
        const opened = fs.fstatSync(fd, { bigint: true });
        const after = fs.lstatSync(sessionFile, { bigint: true });
        admitted =
            isPrivateSessionFile(opened, expectedUID) &&
            isPrivateSessionFile(after, expectedUID) &&
            sameSessionSnapshot(before, opened) &&
            sameSessionSnapshot(opened, after);
    } catch {
        admitted = false;
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {
                admitted = false;
            }
        }
    }
    return admitted;
}

/** Injected status probe, so the health poll is unit-testable without a real socket. */
export type StatusProbe = (
    url: string,
    secret: string,
    /** Optional for compatibility with existing two-argument JavaScript callbacks. */
    signal?: AbortSignal
) => Promise<unknown>;

export interface RcsSidecarServiceDeps {
    /**
     * Path to the sidecar binary (per-arch bundle under `appResources/macos/daemons/`, passed by
     * the shell via `BBD_RCS_BIN`). It must name the directly owned process; wrapper commands such
     * as `go run` cannot prove that their compiled grandchild exited during privacy shutdown.
     */
    binPath?: string;
    /** Loopback port the sidecar binds (BBD_RCS_PORT). Defaults to {@link DEFAULT_PORT}. */
    port?: number;
    /** Absolute path to the AuthData session JSON (beside config.db). May be absent = unpaired. */
    sessionFile: string;
    /** libgm log level handed to the child (BBD_RCS_LOG_LEVEL). Default "info". */
    logLevel?: string;
    /** Live settings accessor (read from config each start, like ZrokTunnel). */
    settings: () => RcsSettings;
    logger: Logger;
    /** Injectable for tests; defaults to child_process.spawn. */
    spawn?: SpawnLike;
    /** Injectable ambient environment for containment tests; defaults to `process.env`. */
    environment?: ChildProcessEnvSource;
    /** Injectable for tests; defaults to a bearer `GET /status` fetch. */
    statusProbe?: StatusProbe;
    /** Health-poll interval (ms); injectable for tests. Default {@link HEALTH_POLL_MS}. */
    healthPollMs?: number;
    /** Finite deadline for one physical status probe. Defaults below the normal poll cadence. */
    statusProbeTimeoutMs?: number;
    /** Restart backoff (ms) for attempt N; injectable for tests. Default: capped exponential. */
    restartDelayMs?: (attempt: number) => number;
    /** Graceful SIGTERM wait. Defaults above the Go child's own ten-second shutdown budget. */
    stopGraceMs?: number;
    /** Final wait after SIGKILL. */
    stopKillTimeoutMs?: number;
    /**
     * Called when the supervisor's OWN observation says RCS is down — never from the
     * sidecar's event stream.
     *
     * This exists because the only user-facing "RCS is down" push used to be driven by an
     * `alert` line on the sidecar's `GET /events` stream, i.e. by the very process that
     * was down. That alert is structurally incapable of firing for the worst outage. The
     * supervisor is the one component that can always observe a dead child, so it owns the
     * announcement. Implementations must be non-throwing and cheap.
     */
    onFault?: (fault: RcsSidecarFault) => void;
    /** Injectable clock for tests (ms since epoch). Defaults to Date.now. */
    now?: () => number;
    /**
     * Apply staged Google cookies to a freshly-revived child. Injectable for tests; defaults
     * to a bearer `POST /reauth-cookies`. See {@link RcsSidecarService.stageCookies}.
     */
    cookieApply?: (url: string, secret: string, cookies: string, signal?: AbortSignal) => Promise<void>;
    /** Finite staged-cookie control deadline; injectable lower values keep fault checks bounded. */
    cookieApplyTimeoutMs?: number;
}

/** What the supervisor observed, handed to {@link RcsSidecarServiceDeps.onFault}. */
export interface RcsSidecarFault {
    /**
     * `burst-exhausted` — the child crash-looped past the fast-burst budget; we are now on
     * the slow revival ladder. `restarting` — a routine crash inside the burst budget.
     * `spawn-failed` — the binary could not be executed at all.
     */
    kind: "burst-exhausted" | "restarting" | "spawn-failed";
    /** Human-readable detail, safe to surface. Never carries secrets. */
    detail: string;
    /** Restarts attempted inside the current rolling window. */
    restartsInWindow: number;
    /** Milliseconds until the next attempt. */
    nextRetryMs: number;
}

interface ActiveRun {
    readonly generation: number;
    readonly child: ChildHandle;
    /** This child's own bearer. Probes and cookie replays for this run use it, never another's. */
    readonly secret: string;
    readonly exit: Promise<void>;
    resolveExit(): void;
    settled: boolean;
    intentionalStop: boolean;
    /** False until this child reports, on its own stdout, that it holds the loopback port. */
    listening: boolean;
    errorMetadata: string | null;
    nextStatusRevision: number;
    appliedStatusRevision: number;
    statusProbe: ActiveStatusProbe | null;
    /** Unanswered status probes in a row; a validated answer resets it. */
    probeFailures: number;
    /** Set once this run is being terminated for not answering, so the stop is issued only once. */
    unresponsiveStop: boolean;
}

interface ActiveStatusProbe {
    readonly controller: AbortController;
    deadline: ReturnType<typeof setTimeout> | null;
}

interface ActiveCookieReplay {
    readonly run: ActiveRun;
    readonly generation: number;
    cookies: string | null;
    readonly controller: AbortController;
    deadline: ReturnType<typeof setTimeout> | null;
}

class RcsSidecarStopError extends Error {
    constructor() {
        super(STOP_FAILED_MESSAGE);
        this.name = "RcsSidecarStopError";
    }
}

function finiteProcessDeadline(value: number | undefined, fallback: number): number {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < 0) return fallback;
    return Math.min(value, MAX_PROCESS_DEADLINE_MS);
}

function finiteStatusProbeDeadline(value: number | undefined): number {
    if (!Number.isSafeInteger(value) || (value ?? 0) <= 0) return DEFAULT_STATUS_PROBE_TIMEOUT_MS;
    return Math.min(value!, MAX_STATUS_PROBE_TIMEOUT_MS);
}

function finiteCookieApplyDeadline(value: number | undefined): number {
    if (!Number.isSafeInteger(value) || (value ?? 0) <= 0) return DEFAULT_COOKIE_APPLY_TIMEOUT_MS;
    return Math.min(value!, MAX_COOKIE_APPLY_TIMEOUT_MS);
}

const RCS_SIDECAR_STATES = new Set(["idle", "awaiting_cookies", "pairing", "awaiting_emoji", "paired", "failed"]);

interface OwnDataValue {
    present: boolean;
    value?: unknown;
}

function ownDataValue(record: Record<string, unknown>, key: string): OwnDataValue | null {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!Object.hasOwn(descriptor, "value")) return null;
    return { present: true, value: descriptor.value };
}

function validatedSidecarStatus(value: unknown): RcsSidecarStatus | null {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return null;
        }
        const prototype = Object.getPrototypeOf(value) as unknown;
        if (prototype !== Object.prototype && prototype !== null) return null;
        const record = value as Record<string, unknown>;
        const paired = ownDataValue(record, "paired");
        const connected = ownDataValue(record, "connected");
        const state = ownDataValue(record, "state");
        if (
            !paired?.present ||
            typeof paired.value !== "boolean" ||
            !connected?.present ||
            typeof connected.value !== "boolean" ||
            !state?.present ||
            typeof state.value !== "string" ||
            !RCS_SIDECAR_STATES.has(state.value) ||
            (connected.value && !paired.value)
        ) {
            return null;
        }

        const status: RcsSidecarStatus = {
            paired: paired.value,
            connected: connected.value,
            state: state.value
        };
        for (const [key, type] of [
            ["phoneID", "string"],
            ["providerEpoch", "string"],
            ["lastPhoneResponse", "string"],
            ["phoneResponding", "boolean"],
            ["browserActive", "boolean"]
        ] as const) {
            const field = ownDataValue(record, key);
            if (!field) return null;
            if (!field.present) continue;
            if (typeof field.value !== type) return null;
            Object.assign(status, { [key]: field.value });
        }
        if (status.providerEpoch !== undefined && !isRcsProviderEpoch(status.providerEpoch)) return null;
        return status;
    } catch {
        return null;
    }
}

function isCookieApplyAcknowledgement(value: unknown): boolean {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return false;
        }
        const prototype = Object.getPrototypeOf(value) as unknown;
        if (prototype !== Object.prototype && prototype !== null) return false;
        const ok = Object.getOwnPropertyDescriptor(value, "ok");
        return ok !== undefined && Object.hasOwn(ok, "value") && ok.value === true;
    } catch {
        return false;
    }
}

/** The colour codes the sidecar's console logger puts around each part of a line. */
// eslint-disable-next-line no-control-regex -- Matches the ESC byte that starts each ANSI colour code.
const ANSI_ESCAPES = /\u001b\[[0-9;]*m/g;

/**
 * Read the one line gator-rcs prints on its stdout once its loopback listener is bound, exactly
 * "GATOR_RCS_LISTENING_PORT=<port>". Return the port, or null for any other line (including a log
 * line that merely contains this text).
 */
export function readListeningPortReport(rawLine: string): number | null {
    const line = rawLine.replace(ANSI_ESCAPES, "").trim();
    const digits = /^GATOR_RCS_LISTENING_PORT=([1-9][0-9]{0,4})$/.exec(line)?.[1];
    if (digits === undefined) return null;
    const port = Number(digits);
    return port <= 65535 ? port : null;
}

/**
 * The bridge's own fixed log sentences that bbd copies into its log, so RCS sign-in and
 * connection trouble is visible in bbd.log. Each one is copied exactly from a `Msg("…")` call in
 * packages/rcs-sidecar/*.go (a test checks this). No sentence is another sentence followed by a
 * space, so their order does not matter.
 *
 * The older per-line "Dropping event for slow /events consumer" is left out on purpose: an older
 * sidecar binary prints it once for every dropped line and would flood bbd.log.
 */
export const FORWARDED_SIDECAR_MESSAGES: readonly string[] = [
    "Gaia logged out",
    "Gaia pairing failed",
    "RCS cookies expired — dashboard re-auth required",
    "Refreshing RCS auth token (Reconnect, reusing stored cookies — no re-pair)",
    "RCS auth token refreshed — reconnected without re-pairing",
    "Auth token refreshed but the session could not be saved",
    "RCS operation hit an auth error — refreshing token and retrying once",
    "RCS operation still failed after an automatic token refresh",
    "RCS operation succeeded after an automatic token refresh",
    "RCS auth-retry ladder hit its overall budget — giving up rather than outliving the caller",
    "RCS operation failed",
    "Cookie reauth applied — reconnected without re-pairing",
    "Some required cookies missing; reauth may fail",
    "Some required cookies missing; pairing may fail",
    "Could not connect with the saved session — staying up so fresh cookies can repair it",
    "Failed to load session — staying up unpaired so the session can be repaired",
    "Bridge startup reported an error — staying up so it can be repaired over HTTP",
    "Resumed saved session — connecting without re-pairing",
    "No session file — starting unpaired (awaiting cookies)",
    "Phone not responding",
    "Phone responding again",
    // Bounded by libgm's own growing reconnect backoff (15 s, 20 s, 25 s and so on).
    "Temporary listen error",
    "Fatal listen error",
    "RCS bridge is disconnected before a send — reconnecting first",
    "pre-send reconnect failed — the send will surface its own error",
    "Gave up waiting for in-flight Google calls; the session was left unchanged",
    // Shutdown stops waiting after the same 30-second drain instead of hanging behind a stuck call.
    "Stopped waiting for in-flight Google calls; shutting down anyway",
    "Pairing completed but the session could not be saved",
    "Recovered panic in handler",
    "Initial conversation snapshot failed",
    "Failed to save the session during shutdown",
    "Dropping events for slow /events consumer",
    "Slow /events consumer caught up after dropping events",
    // Hourly counts of picture parts and full-size picture requests (fullsize.go), numbers only.
    "RCS picture parts in the last hour",
    // The child exits with this when another program already holds its loopback port.
    "Failed to bind loopback listener"
];

/** The bridge log fields bbd keeps, and only when the value is a short lowercase label or number. */
const FORWARDED_SIDECAR_FIELDS = new Set([
    "operation",
    "event_kind",
    "error_class",
    "status",
    "attempt",
    "count",
    "missing_count",
    "connected",
    // The hourly picture-part counts.
    "parts_full",
    "parts_preview",
    "parts_inline",
    "parts_not_ready",
    "fullsize_requested",
    "fullsize_failed",
    "fullsize_timed_out",
    "fullsize_deduped",
    "fullsize_limited",
    "fullsize_too_old",
    "fullsize_arrived_own",
    "fullsize_arrived_incoming"
]);
const SAFE_SIDECAR_FIELD_VALUE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Read one line of sidecar output. When it is one of the bridge's own fixed sentences, return the
 * text to log and its level; otherwise return null. Only reviewed fields with safe values are kept,
 * for example "rcs sidecar: RCS operation failed; error_class=authentication;
 * operation=list_conversations; status=401".
 */
export function readForwardableSidecarLine(rawLine: string): { level: "info" | "warn" | "error"; text: string } | null {
    // The bridge prints "<time> <LVL> <message> name=value …", with colour codes around the parts.
    const line = rawLine.replace(ANSI_ESCAPES, "").trim();
    const match = /^\S+ (INF|WRN|ERR|FTL|PNC) (.+)$/.exec(line);
    const label = match?.[1];
    const rest = match?.[2];
    if (label === undefined || rest === undefined) return null;

    const message = FORWARDED_SIDECAR_MESSAGES.find(sentence => rest === sentence || rest.startsWith(`${sentence} `));
    if (message === undefined) return null;

    const parts = [`rcs sidecar: ${message}`];
    for (const field of rest.slice(message.length).matchAll(/ ([a-z_]+)=(\S+)/g)) {
        const name = field[1];
        const value = field[2];
        if (name && value && FORWARDED_SIDECAR_FIELDS.has(name) && SAFE_SIDECAR_FIELD_VALUE.test(value)) {
            parts.push(`${name}=${value}`);
        }
    }
    const level = label === "INF" ? "info" : label === "WRN" ? "warn" : "error";
    return { level, text: parts.join("; ") };
}

/**
 * Supervises the `gator-rcs` sidecar (the standalone AGPL Go binary that embeds libgm and
 * bridges Google Messages RCS/SMS). Modeled directly on {@link ZrokTunnel}: it spawns the
 * child, scrubs unrelated `BBD_*` secrets from its environment (only the RCS contract is
 * passed), copies only the bridge's own fixed log sentences ({@link FORWARDED_SIDECAR_MESSAGES})
 * and records only safe metadata about other stdout/stderr output, health-polls `GET /status` to
 * confirm liveness, and relaunches a crashed child with capped exponential backoff — but never after
 * an intentional `stop()`.
 *
 * Each child gets its own bearer, made when it is launched. bbd sends a child nothing (no bearer, no
 * cookies, no `/status` probe) until that child reports on its own stdout pipe that it holds the
 * loopback port, because any local program could have bound the port first. Only then do
 * `isRunning()`, the `port`/`secret` getters and `baseUrl()` let the pairing ops, the RcsListener and
 * the other RCS clients reach the sidecar's HTTP API.
 *
 * Gated on config `rcsEnabled`: when disabled `start()` is a no-op and `health()` reports
 * skipped, exactly like the tunnel's "does nothing when disabled" path. The sidecar answers
 * `/status` with 200 even while unpaired/disconnected, so `connected` is informational only —
 * only a dead child triggers a restart, never a `connected:false`.
 */
export class RcsSidecarService implements Service {
    readonly name = "rcs-sidecar";

    readonly #deps: RcsSidecarServiceDeps;
    readonly #spawn: SpawnLike;
    readonly #statusProbe: StatusProbe;
    readonly #now: () => number;
    readonly #port: number;
    #run: ActiveRun | null = null;
    #generation = 0;
    readonly #requestAuthorityInvalidationListeners = new Set<() => void>();
    readonly #statusListeners = new Set<(status: RcsSidecarStatus) => void>();
    /** Shared by every concurrent stop/refresh/start admission for the current run. */
    #stopPromise: Promise<void> | null = null;
    /** Logical precedence: a later stop invalidates every older start/restart continuation. */
    #latestStopIntent: object = {};
    #lastStatus: RcsSidecarStatus | null = null;
    /** False after a current-generation probe fails or times out, until a later probe validates. */
    #lastStatusResponsive = false;
    #healthTimer: ReturnType<typeof setInterval> | null = null;
    // Auto-restart bookkeeping: the child can crash (libgm panic / OOM); we relaunch with
    // a rolling-window burst then a slow ladder that never stops — but NOT after stop().
    #stopped = false;
    /** Timestamps (ms) of restarts inside the rolling window; pruned on each schedule. */
    #restartTimes: number[] = [];
    /** How many slow-ladder revivals we have scheduled since the burst was exhausted. */
    #slowAttempts = 0;
    /** Last exit reason retained for diagnostics and status operations; health uses fixed wording. */
    #lastExitReason: string | null = null;
    /** True once the burst budget is spent — i.e. we are on the slow ladder. */
    #onSlowLadder = false;
    #restartTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * Fresh Google cookies that arrived while the child was down, waiting to be applied the
     * moment it answers `/status` again. MEMORY ONLY — these are live Google account
     * credentials and must never touch disk here (the child owns the durable session file);
     * the scheduled refresh re-delivers them every 5 min anyway, so losing them on a
     * daemon restart costs at most one scheduled read.
     */
    #pendingCookies: string | null = null;
    /** Invalidates an in-flight replay so unpair cannot be followed by a late re-stage. */
    #pendingCookiesGeneration = 0;
    #cookieReplay: ActiveCookieReplay | null = null;
    /**
     * False after an explicit unpair (and on a restart with no durable session). This prevents
     * the periodic Firefox refresh from silently reintroducing credentials after the user chose
     * to disconnect. A successful user-started pairing or a confirmed paired status re-enables it.
     */
    #acceptStagedCookies: boolean;

    constructor(deps: RcsSidecarServiceDeps) {
        this.#deps = deps;
        this.#port = deps.port ?? DEFAULT_PORT;
        this.#acceptStagedCookies = hasSecureSessionCandidate(deps.sessionFile);
        this.#spawn = deps.spawn ?? spawnNodeSidecar;
        this.#statusProbe = deps.statusProbe ?? defaultStatusProbe;
        this.#now = deps.now ?? (() => Date.now());
    }

    #logSafely(level: "debug" | "info" | "warn" | "error", buildMessage: () => string): void {
        try {
            const message = buildMessage();
            if (level === "debug") this.#deps.logger.debug(message);
            else if (level === "info") this.#deps.logger.info(message);
            else if (level === "warn") this.#deps.logger.warn(message);
            else this.#deps.logger.error(message);
        } catch {
            // Diagnostics are best-effort and must never control sidecar process or cookie ownership.
        }
    }

    /** Restarts recorded inside the current rolling window (diagnostics + status ops). */
    get restartsInWindow(): number {
        return this.#restartTimes.length;
    }

    /**
     * True when the fast-burst budget is spent and we are on the slow revival ladder.
     * Surfaced so the dashboard/app can say "RCS is down, retrying" instead of "starting".
     */
    get onSlowLadder(): boolean {
        return this.#onSlowLadder;
    }

    /** Why the child last exited (null if it never has). Never carries secrets. */
    get lastExitReason(): string | null {
        return this.#lastExitReason;
    }

    /** True when fresh cookies are waiting for the child to come back up. */
    get hasStagedCookies(): boolean {
        return this.#pendingCookies != null;
    }

    /**
     * Hold fresh Google cookies until the child is alive enough to accept them.
     *
     * The scheduled cookie refresh fires every 5 minutes regardless of the sidecar's
     * state, and live application is gated on the child being up — so during the
     * 2026-07-23 outage 388 perfectly good cookie sets were rejected with a 500 and thrown
     * away. Staging turns each of those into a repair that lands the moment the child
     * revives, instead of a discarded delivery.
     *
     * NEVER log the value.
     */
    stageCookies(cookies: string): boolean {
        if (!this.#acceptStagedCookies) {
            this.#logSafely("info", () => "rcs sidecar cookie staging refused; reason=explicitly-unpaired");
            return false;
        }
        this.#pendingCookiesGeneration += 1;
        this.#pendingCookies = cookies;
        this.#cancelCookieReplay(undefined, false);
        this.#logSafely(
            "info",
            () => "rcs sidecar is down — staged fresh cookies to apply on revival (value redacted)"
        );
        return true;
    }

    /** Re-enable recovery-cookie staging after the sidecar accepts an explicit pairing request. */
    allowStagedCookies(): void {
        if (!this.#acceptStagedCookies) {
            this.#pendingCookiesGeneration += 1;
            this.#cancelCookieReplay(undefined, false);
        }
        this.#acceptStagedCookies = true;
    }

    /** Whether refresh may read/stage recovery cookies after the latest pairing decision. */
    acceptsRecoveryCookies(): boolean {
        return this.#acceptStagedCookies;
    }

    /** Forget every memory-only Google cookie staged for a future sidecar revival. */
    clearStagedCookies(): void {
        this.#acceptStagedCookies = false;
        this.#pendingCookiesGeneration += 1;
        this.#pendingCookies = null;
        this.#cancelCookieReplay(undefined, false);
    }

    /**
     * The current child, but only once it has reported that it holds its port, and not while it is
     * being stopped. Everything other code uses to reach the sidecar comes from this run.
     */
    #listeningRun(): ActiveRun | null {
        const run = this.#run;
        return run !== null && run.listening && !run.intentionalStop ? run : null;
    }

    /** The loopback port of the child that reported holding it, or 0 while there is none. */
    get port(): number {
        return this.#listeningRun() !== null ? this.#port : 0;
    }

    /** The bearer of the child that reported holding its port, or "" while there is none. */
    get secret(): string {
        return this.#listeningRun()?.secret ?? "";
    }

    /**
     * Base URL for the sidecar's HTTP API (loopback only). Port 0 cannot be connected to, so a
     * caller that skipped isRunning() fails instead of reaching another program on the real port.
     */
    baseUrl(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    /**
     * The one request generation. It moves once each time a new child starts, and never on a port
     * report or an exit. The sender and the control plane tag each request with it and drop the
     * request if it has moved before the request is sent.
     */
    admissionGeneration(): number {
        return this.#generation;
    }

    /** Observe the synchronous loss of authority to use the current child and phone namespace. */
    onRequestAuthorityInvalidated(listener: () => void): () => void {
        this.#requestAuthorityInvalidationListeners.add(listener);
        return () => this.#requestAuthorityInvalidationListeners.delete(listener);
    }

    /**
     * Observe every validated `/status` answer from the current child. The RCS control runtime uses
     * the first answer after a (re)start to reopen the phone gate at once instead of waiting for the
     * reconciler's next tick.
     */
    onStatusObserved(listener: (status: RcsSidecarStatus) => void): () => void {
        this.#statusListeners.add(listener);
        return () => this.#statusListeners.delete(listener);
    }

    #notifyStatusObserved(status: RcsSidecarStatus): void {
        for (const listener of [...this.#statusListeners]) {
            try {
                listener(status);
            } catch (error) {
                this.#logSafely("debug", () => `rcs sidecar status listener failed; ${formatSafeErrorMetadata(error)}`);
            }
        }
    }

    #invalidateRequestAuthority(): void {
        for (const listener of [...this.#requestAuthorityInvalidationListeners]) {
            try {
                listener();
            } catch (error) {
                this.#logSafely(
                    "error",
                    () => `rcs sidecar authority invalidation failed; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
    }

    /** True only while the owned child is still admitted for sidecar requests. */
    isRunning(): boolean {
        // A new child is not admitted until it reports that it holds its port. An intentional stop
        // retains process ownership until exit/close, but readiness must close before SIGTERM so
        // callers cannot admit work to a child that refresh is terminating.
        return this.#listeningRun() !== null;
    }

    /** The last `GET /status` we observed (null before the first successful poll). */
    lastStatus(): RcsSidecarStatus | null {
        return this.#lastStatus;
    }

    /** Resolve only a directly owned sidecar executable; wrapper processes are not authority. */
    #resolveCommand(): { cmd: string; args: string[]; cwd?: string } | null {
        const bin = this.#deps.binPath;
        if (bin && (bin === "gator-rcs" || fs.existsSync(bin))) {
            return { cmd: bin, args: [] };
        }
        return null;
    }

    /** True when this installation can resolve a command that launches the RCS sidecar. */
    isAvailable(): boolean {
        return this.#resolveCommand() != null;
    }

    /** Build a minimal child environment, then inject only the sidecar's explicit contract. */
    #childEnv(secret: string): NodeJS.ProcessEnv {
        return minimalChildProcessEnv(this.#deps.environment, {
            BBD_RCS_PORT: String(this.#port),
            BBD_RCS_SECRET: secret,
            BBD_RCS_SESSION_FILE: this.#deps.sessionFile,
            BBD_RCS_LOG_LEVEL: this.#deps.logLevel ?? "info",
            // The unused stdin pipe is a parent lifeline: EOF means this supervisor exited.
            BBD_RCS_PARENT_LIFETIME: "stdin-eof",
            // Liveness-ping cadence (libgm NotifyDittoActivity). Advisory for the child.
            BBD_RCS_PING_MINUTES: String(this.#deps.settings().pingMinutes)
        });
    }

    async start(): Promise<void> {
        // A direct start can race a config-driven refresh. It may proceed only after the exact
        // prior run has confirmed termination; a retained rejected stop keeps ownership closed.
        const startStopIntent = this.#latestStopIntent;
        const stopping = this.#stopPromise;
        if (stopping) await stopping;
        if (this.#latestStopIntent !== startStopIntent) return;
        if (!this.#deps.settings().enabled) return;
        if (this.#run) return; // already running (or conservatively still owned after a failed stop)

        const command = this.#resolveCommand();
        if (!command) {
            const detail =
                "rcs sidecar unavailable: no bundled binary or configured development fallback; cannot start";
            this.#logSafely("warn", () => detail);
            this.#lastExitReason = detail;
            this.#emitFault({
                kind: "spawn-failed",
                detail,
                restartsInWindow: this.#restartTimes.length,
                nextRetryMs: 0
            });
            return;
        }

        this.#stopped = false;
        this.#logSafely("info", () => `starting rcs sidecar on loopback port ${this.#port}`);
        // A new bearer for each child, so a bearer seen by anything else is useless for the next
        // child. It is never persisted.
        const secret = randomBytes(24).toString("hex");
        const child = this.#spawn(command.cmd, command.args, {
            env: this.#childEnv(secret),
            cwd: command.cwd,
            // Keep stdin open without sending data; the OS closes it even on supervisor SIGKILL.
            stdio: ["pipe", "pipe", "pipe"]
        });
        const run = this.#createRun(child, secret);
        this.#lastStatusResponsive = false;
        this.#run = run;

        const onOut = (source: "stdout" | "stderr", chunk: unknown): void => {
            const output = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";

            // Child output is untrusted and may contain credentials or message bodies. Only fixed
            // sentences from the bridge's own source, with reviewed label or number fields, are
            // copied to the log. Every other line is kept only as source/severity labels and counts.
            const otherLines: string[] = [];
            for (const line of output.split(/\r\n|\r|\n/)) {
                if (!/\S/.test(line)) continue;
                // The child's "I hold the port" line is handled here, and neither forwarded nor counted.
                if (source === "stdout") {
                    const reported = readListeningPortReport(line);
                    if (reported !== null) {
                        this.#acceptListeningPort(run, reported);
                        continue;
                    }
                }
                const forwarded = readForwardableSidecarLine(line);
                if (forwarded) this.#logSafely(forwarded.level, () => forwarded.text);
                else otherLines.push(line);
            }
            if (otherLines.length === 0) return;

            // Remove the colour codes first: in "ESC[33mWRN" the "m" hides the label from \bWRN\b.
            const plain = otherLines.join("\n").replace(ANSI_ESCAPES, "");
            const severity = /\bFTL\b|\bfatal\b/i.test(plain)
                ? "fatal"
                : /\bERR\b|\berror\b/i.test(plain)
                  ? "error"
                  : /\bWRN\b|\bwarn(?:ing)?\b/i.test(plain)
                    ? "warn"
                    : source === "stderr"
                      ? "warn"
                      : "info";
            const bytes = otherLines.reduce((total, line) => total + Buffer.byteLength(line), 0);
            this.#logSafely(
                severity === "info" ? "info" : "warn",
                () =>
                    `rcs sidecar output received source=${source} severity=${severity} bytes=${bytes} lines=${otherLines.length}`
            );
        };
        child.stdout?.on("data", chunk => onOut("stdout", chunk));
        child.stderr?.on("data", chunk => onOut("stderr", chunk));

        // `error` alone is not proof that an already-running OS process exited. Node follows a
        // spawn failure with `close`, while a kill/send error can leave the process alive. Only
        // `exit`/`close` release ownership; the first one wins and its duplicate is harmless.
        child.on("error", error => this.#handleRunError(run, error));
        child.on("exit", code => this.#settleRun(run, "exited", formatSafeErrorMetadata({ exitCode: code })));
        child.on("close", code => this.#settleRun(run, "closed", formatSafeErrorMetadata({ exitCode: code })));

        this.#startHealthPoll();
    }

    #createRun(child: ChildHandle, secret: string): ActiveRun {
        let resolveExit!: () => void;
        const exit = new Promise<void>(resolve => {
            resolveExit = resolve;
        });
        return {
            generation: ++this.#generation,
            child,
            secret,
            exit,
            resolveExit,
            settled: false,
            intentionalStop: false,
            listening: false,
            errorMetadata: null,
            nextStatusRevision: 0,
            appliedStatusRevision: 0,
            statusProbe: null,
            probeFailures: 0,
            unresponsiveStop: false
        };
    }

    #ownsRun(run: ActiveRun): boolean {
        return this.#run === run && this.#generation === run.generation;
    }

    /**
     * The child said, on its own stdout pipe, that it holds a loopback port. If that is the port we
     * asked for, the child is now running: probe it at once (which may replay staged cookies) and
     * let other RCS clients reach it. A late report from an old child, or one naming another port,
     * changes nothing.
     */
    #acceptListeningPort(run: ActiveRun, port: number): void {
        if (!this.#ownsRun(run) || run.settled || run.intentionalStop || this.#stopped || run.listening) return;
        if (port !== this.#port) {
            this.#logSafely("warn", () => "rcs sidecar reported an unexpected port; ignoring it");
            return;
        }
        run.listening = true;
        this.#logSafely("info", () => "rcs sidecar reported that it holds its loopback port");
        this.#admitStatusProbe();
    }

    #ownsCookieReplay(replay: ActiveCookieReplay): boolean {
        return (
            this.#cookieReplay === replay &&
            !replay.controller.signal.aborted &&
            this.#pendingCookiesGeneration === replay.generation &&
            this.#acceptStagedCookies &&
            this.#ownsRun(replay.run) &&
            !replay.run.settled &&
            !replay.run.intentionalStop &&
            !this.#stopped
        );
    }

    #releaseCookieReplay(replay: ActiveCookieReplay, abort: boolean, restage: boolean): boolean {
        if (this.#cookieReplay !== replay) return false;
        this.#cookieReplay = null;
        const cookies = replay.cookies;
        replay.cookies = null;
        if (replay.deadline) clearTimeout(replay.deadline);
        replay.deadline = null;
        if (abort) replay.controller.abort();
        if (
            restage &&
            this.#acceptStagedCookies &&
            this.#pendingCookiesGeneration === replay.generation &&
            this.#pendingCookies === null &&
            cookies !== null
        ) {
            this.#pendingCookies = cookies;
        }
        return true;
    }

    #cancelCookieReplay(run: ActiveRun | undefined, restage: boolean): void {
        const replay = this.#cookieReplay;
        if (!replay || (run !== undefined && replay.run !== run)) return;
        this.#releaseCookieReplay(replay, true, restage);
    }

    #handleRunError(run: ActiveRun, error: unknown): void {
        if (run.settled || !this.#ownsRun(run)) return;
        run.errorMetadata = formatSafeErrorMetadata(error);
        this.#logSafely("warn", () => `rcs sidecar process error; ${run.errorMetadata}`);
    }

    #settleRun(run: ActiveRun, status: "exited" | "closed", metadata: string): void {
        if (run.settled) return;
        run.settled = true;
        this.#abortStatusProbe(run);
        this.#cancelCookieReplay(run, true);
        run.resolveExit();
        if (!this.#ownsRun(run)) return;

        if (!run.intentionalStop) this.#invalidateRequestAuthority();

        const reason = run.errorMetadata ? `process error; ${run.errorMetadata}` : `${status}; ${metadata}`;
        this.#lastExitReason = reason;
        this.#logSafely("warn", () => `rcs sidecar ${reason}`);
        this.#run = null;
        this.#lastStatus = null;
        this.#lastStatusResponsive = false;
        // A rejected stop remains deliberately sticky while the OS process is of unknown state.
        // A later real terminal event releases that ownership so a fresh operator action can retry.
        if (run.intentionalStop) this.#stopPromise = null;
        if (!run.intentionalStop && !this.#stopped) this.#scheduleRestart();
    }

    /**
     * Apply cookies staged while the child was down, once it answers `/status` again. Only a child
     * that has reported holding its port may receive them.
     * Cleared BEFORE the await so a slow apply can't be replayed by the next poll tick; on
     * failure we re-stage only if nothing newer arrived meanwhile.
     */
    #replayStagedCookies(run: ActiveRun): void {
        const cookies = this.#pendingCookies;
        if (
            !cookies ||
            !this.#acceptStagedCookies ||
            !this.#ownsRun(run) ||
            !run.listening ||
            run.settled ||
            run.intentionalStop ||
            this.#stopped
        )
            return;
        const generation = this.#pendingCookiesGeneration;
        this.#pendingCookies = null;
        this.#cancelCookieReplay(undefined, false);
        if (
            this.#pendingCookiesGeneration !== generation ||
            this.#pendingCookies !== null ||
            !this.#acceptStagedCookies ||
            !this.#ownsRun(run) ||
            run.settled ||
            run.intentionalStop ||
            this.#stopped
        )
            return;
        const replay: ActiveCookieReplay = {
            run,
            generation,
            cookies,
            controller: new AbortController(),
            deadline: null
        };
        this.#cookieReplay = replay;
        replay.deadline = setTimeout(() => {
            if (!this.#ownsCookieReplay(replay)) return;
            this.#releaseCookieReplay(replay, true, true);
            this.#logSafely("warn", () => "rcs sidecar staged-cookie apply timed out; retry_staged=true");
        }, finiteCookieApplyDeadline(this.#deps.cookieApplyTimeoutMs));
        replay.deadline.unref?.();
        const apply = this.#deps.cookieApply ?? defaultCookieApply;
        void Promise.resolve()
            .then(() => {
                const replayCookies = replay.cookies;
                if (!this.#ownsCookieReplay(replay) || replayCookies === null) return false;
                // The replay's own run's port and bearer, so cookies can never reach another child.
                return apply(
                    `http://127.0.0.1:${this.#port}`,
                    replay.run.secret,
                    replayCookies,
                    replay.controller.signal
                ).then(() => true);
            })
            .then(applied => {
                if (!applied || !this.#ownsCookieReplay(replay)) return;
                this.#releaseCookieReplay(replay, false, false);
                this.#logSafely("info", () => "rcs sidecar revived — applied the staged cookies");
            })
            .catch(() => {
                if (!this.#ownsCookieReplay(replay)) return;
                this.#releaseCookieReplay(replay, true, true);
                this.#logSafely("warn", () => "rcs sidecar staged-cookie apply failed; retry_staged=true");
            });
    }

    /** Announce a supervisor-observed fault. Never lets a sink throw into the lifecycle. */
    #emitFault(fault: RcsSidecarFault): void {
        try {
            this.#deps.onFault?.(fault);
        } catch (error) {
            this.#logSafely("debug", () => `rcs sidecar onFault sink failed; ${formatSafeErrorMetadata(error)}`);
        }
    }

    /**
     * Poll `GET /status` on an interval to confirm the child is answering. A 200 (paired or not)
     * means alive → reset the restart backoff. `connected:false` is NOT a fault (expired cookies
     * still answer 200). A probe that gets no answer at all is counted; after
     * {@link MAX_CONSECUTIVE_PROBE_FAILURES} in a row the child is treated as wedged and terminated,
     * which takes the ordinary crash-restart path with its backoff budget.
     */
    #startHealthPoll(): void {
        if (!this.#healthTimer) {
            this.#healthTimer = setInterval(() => this.#admitStatusProbe(), this.#deps.healthPollMs ?? HEALTH_POLL_MS);
            this.#healthTimer.unref?.();
        }
        // Each child's first, prompt probe runs when it reports its port (#acceptListeningPort).
    }

    #admitStatusProbe(): void {
        const run = this.#run;
        // Never probe, and so never send the bearer, before the child proves it holds the port.
        if (!run || !run.listening || run.intentionalStop || this.#stopped || run.statusProbe) return;

        const lease: ActiveStatusProbe = {
            controller: new AbortController(),
            deadline: null
        };
        run.statusProbe = lease;
        lease.deadline = setTimeout(() => {
            if (run.statusProbe !== lease) return;
            if (this.#ownsRun(run) && !run.intentionalStop && !this.#stopped) {
                this.#lastStatusResponsive = false;
                this.#recordProbeFailure(run);
            }
            lease.controller.abort();
        }, finiteStatusProbeDeadline(this.#deps.statusProbeTimeoutMs));
        lease.deadline.unref?.();

        const statusRevision = ++run.nextStatusRevision;
        const stagingGeneration = this.#pendingCookiesGeneration;
        // #runStatusProbe is async, so even an injected callback that throws synchronously is
        // converted to an observed rejection and cannot escape a startup or interval callback.
        void this.#runStatusProbe(run, lease, statusRevision, stagingGeneration).catch(() => undefined);
    }

    async #runStatusProbe(
        run: ActiveRun,
        lease: ActiveStatusProbe,
        statusRevision: number,
        stagingGeneration: number
    ): Promise<void> {
        try {
            // This run's own port and bearer, so a late probe can never mix up two children.
            const candidate = await this.#statusProbe(
                `http://127.0.0.1:${this.#port}`,
                run.secret,
                lease.controller.signal
            );
            if (
                lease.controller.signal.aborted ||
                !this.#ownsRun(run) ||
                run.intentionalStop ||
                this.#stopped ||
                statusRevision < run.appliedStatusRevision
            ) {
                return;
            }
            const status = validatedSidecarStatus(candidate);
            if (!status) {
                this.#lastStatusResponsive = false;
                return;
            }
            run.appliedStatusRevision = statusRevision;
            this.#lastStatus = status;
            this.#lastStatusResponsive = true;
            run.probeFailures = 0;
            this.#notifyStatusObserved(status);
            // A live /status means the child is genuinely up — clear the rolling window
            // AND the slow ladder, so the next unrelated crash gets a full fast burst.
            if (this.#restartTimes.length || this.#slowAttempts || this.#onSlowLadder) {
                this.#logSafely("info", () => "rcs sidecar answered /status — restart budget reset");
            }
            this.#restartTimes = [];
            this.#slowAttempts = 0;
            this.#onSlowLadder = false;
            // A probe launched before unpair/pairing is stale for credential policy even
            // though it is still useful as liveness. Never let it reverse the newer choice.
            if (this.#pendingCookiesGeneration !== stagingGeneration) return;
            if (status.paired) {
                this.allowStagedCookies();
                this.#replayStagedCookies(run);
            } else if (
                (status.state === "awaiting_cookies" || status.state === "failed") &&
                (this.#acceptStagedCookies || this.#pendingCookies != null)
            ) {
                this.clearStagedCookies();
            }
        } catch (error) {
            if (lease.controller.signal.aborted || !this.#ownsRun(run) || run.intentionalStop || this.#stopped) {
                return;
            }
            this.#lastStatusResponsive = false;
            this.#logSafely("debug", () => `rcs sidecar /status poll failed; ${formatSafeErrorMetadata(error)}`);
            this.#recordProbeFailure(run);
        } finally {
            if (lease.deadline) clearTimeout(lease.deadline);
            lease.deadline = null;
            if (run.statusProbe === lease) run.statusProbe = null;
        }
    }

    #abortStatusProbe(run: ActiveRun): void {
        const lease = run.statusProbe;
        if (!lease) return;
        if (lease.deadline) clearTimeout(lease.deadline);
        lease.deadline = null;
        lease.controller.abort();
    }

    /**
     * Count one unanswered probe. A child that stays silent for {@link MAX_CONSECUTIVE_PROBE_FAILURES}
     * probes is alive but wedged (the July 2026 outage shape): terminate it without marking the stop
     * intentional, so its exit takes the ordinary restart path and the crash budget still applies.
     */
    #recordProbeFailure(run: ActiveRun): void {
        if (!this.#ownsRun(run) || run.intentionalStop || this.#stopped || run.unresponsiveStop) return;
        run.probeFailures += 1;
        if (run.probeFailures < MAX_CONSECUTIVE_PROBE_FAILURES) return;
        run.unresponsiveStop = true;
        this.#logSafely(
            "warn",
            () => `rcs sidecar unresponsive; probe_failures=${run.probeFailures}; result=terminate_and_restart`
        );
        void this.#stopRun(run).catch(error =>
            this.#logSafely("warn", () => `rcs sidecar unresponsive stop failed; ${formatSafeErrorMetadata(error)}`)
        );
    }

    /**
     * Relaunch a crashed child (no-op after stop()). Two regimes:
     *
     *  1. FAST BURST — up to {@link MAX_RESTARTS_IN_WINDOW} restarts inside a rolling
     *     {@link RESTART_WINDOW_MS}, on the {@link BURST_BACKOFF_MS} ladder. This covers the
     *     common case: a transient crash that a prompt relaunch fixes.
     *  2. SLOW LADDER — once the burst budget is spent, back off to 5min → 10 → 20 → 40 →
     *     60min and stay there. We NEVER stop. A deterministic startup failure (an expired
     *     credential, a port collision) is exactly the case the old lifetime cap abandoned
     *     forever, and it is also the case that a periodic repair — the scheduled cookie
     *     refresh, a dashboard re-pair, the network coming back — can fix at any moment.
     *     Retrying hourly costs nothing and turns a four-day outage into a one-hour one.
     */
    #scheduleRestart(): void {
        if (this.#stopped || this.#restartTimer) return;

        const now = this.#now();
        this.#restartTimes = this.#restartTimes.filter(t => now - t < RESTART_WINDOW_MS);

        // ONCE ON THE SLOW LADDER, STAY THERE until a live /status proves the child is healthy.
        // Without the `#onSlowLadder ||` term this oscillates instead of escalating: the first
        // slow delay (5 min) outlives the 60s rolling window, so by the time that retry fires
        // every timestamp has been pruned, the burst budget looks untouched, and we drop back
        // into 500ms respawns — ~72 doomed spawns an hour, and `#slowAttempts` never advances
        // past 1, so the 10/20/40/60-minute escalation never happens.
        const burstSpent = this.#onSlowLadder || this.#restartTimes.length >= MAX_RESTARTS_IN_WINDOW;
        let delay: number;
        if (burstSpent) {
            const wasFast = !this.#onSlowLadder;
            this.#onSlowLadder = true;
            delay = Math.min(SLOW_RETRY_MAX_MS, SLOW_RETRY_BASE_MS * 2 ** this.#slowAttempts);
            this.#slowAttempts += 1;
            const detail =
                `rcs sidecar crash-looped ${this.#restartTimes.length}x in ${RESTART_WINDOW_MS / 1000}s ` +
                `(last: ${this.#lastExitReason ?? "unknown"}); backing off to slow retries — next in ${Math.round(
                    delay / 60_000
                )}min`;
            this.#logSafely("warn", () => detail);
            // Announce ONCE per descent into the slow ladder, not on every slow tick.
            if (wasFast) {
                this.#emitFault({
                    kind: "burst-exhausted",
                    detail,
                    restartsInWindow: this.#restartTimes.length,
                    nextRetryMs: delay
                });
            }
        } else {
            const idx = Math.min(this.#restartTimes.length, BURST_BACKOFF_MS.length - 1);
            delay = (
                this.#deps.restartDelayMs ?? (n => BURST_BACKOFF_MS[Math.min(n, BURST_BACKOFF_MS.length - 1)] ?? 10_000)
            )(this.#restartTimes.length);
            this.#restartTimes.push(now);
            this.#logSafely(
                "info",
                () =>
                    `restarting rcs sidecar in ${delay}ms (attempt ${
                        this.#restartTimes.length
                    }/${MAX_RESTARTS_IN_WINDOW} in window, ladder idx ${idx})`
            );
        }

        this.#restartTimer = setTimeout(() => {
            this.#restartTimer = null;
            if (this.#stopped) return;
            void this.start().catch(error =>
                this.#logSafely("warn", () => `rcs sidecar restart failed; ${formatSafeErrorMetadata(error)}`)
            );
        }, delay);
        this.#restartTimer.unref?.();
    }

    stop(): Promise<void> {
        // Publish intent even when callers share an existing physical stop. Supervisor shutdown
        // must supersede an older config refresh before both continuations observe settlement.
        this.#latestStopIntent = {};
        this.#stopped = true;
        this.#cancelCookieReplay(undefined, true);
        if (this.#restartTimer) {
            clearTimeout(this.#restartTimer);
            this.#restartTimer = null;
        }
        if (this.#healthTimer) {
            clearInterval(this.#healthTimer);
            this.#healthTimer = null;
        }
        this.#lastStatus = null;
        this.#lastStatusResponsive = false;
        // An intentional stop clears the crash budget: a later start() (config toggle,
        // refresh()) must get a full fast burst, not inherit a spent one.
        this.#restartTimes = [];
        this.#slowAttempts = 0;
        this.#onSlowLadder = false;

        const run = this.#run;
        if (run && !run.intentionalStop) {
            run.intentionalStop = true;
            this.#invalidateRequestAuthority();
        }
        if (this.#stopPromise) return this.#stopPromise;
        if (!run) return Promise.resolve();
        const stopping = this.#stopRun(run);
        this.#stopPromise = stopping;
        // Closing lifecycle admission also cancels the exact run's probe. Its physical Promise is
        // deliberately not part of process shutdown: a non-cooperative injected dependency may
        // outlive this bounded stop, but remains generation- and signal-fenced forever.
        this.#abortStatusProbe(run);
        // Do not create an unobserved rejecting branch. Clear only after success, or after a
        // terminal event raced the deadline and already released this run. Failure with a still-
        // owned run intentionally retains the exact rejected promise as the admission fence.
        void stopping.then(
            () => {
                if (this.#stopPromise === stopping && !this.#ownsRun(run)) this.#stopPromise = null;
            },
            () => {
                if (this.#stopPromise === stopping && !this.#ownsRun(run)) this.#stopPromise = null;
            }
        );
        return stopping;
    }

    async #stopRun(run: ActiveRun): Promise<void> {
        const termSent = this.#signal(run.child, "SIGTERM");
        let exited = termSent
            ? await this.#waitForExit(run, finiteProcessDeadline(this.#deps.stopGraceMs, DEFAULT_STOP_GRACE_MS))
            : run.settled;
        if (!exited) {
            this.#logSafely("warn", () => "rcs sidecar stop escalating; signal=SIGKILL result=grace_expired");
            this.#signal(run.child, "SIGKILL");
            exited = await this.#waitForExit(
                run,
                finiteProcessDeadline(this.#deps.stopKillTimeoutMs, DEFAULT_STOP_KILL_TIMEOUT_MS)
            );
        }
        if (exited) return;
        this.#logSafely("error", () => "rcs sidecar stop deadline expired; result=ownership_retained");
        throw new RcsSidecarStopError();
    }

    #signal(child: ChildHandle, signal: "SIGTERM" | "SIGKILL"): boolean {
        try {
            return child.kill(signal) !== false;
        } catch (error) {
            this.#logSafely(
                "warn",
                () =>
                    `rcs sidecar stop signal failed; signal=${signal} result=contained; ${formatSafeErrorMetadata(error)}`
            );
            return false;
        }
    }

    async #waitForExit(run: ActiveRun, timeoutMs: number): Promise<boolean> {
        if (run.settled) return true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exited = await Promise.race([
            run.exit.then(() => true),
            new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        return exited;
    }

    /**
     * Restart the child to pick up changed settings, or start/stop it when `rcsEnabled`
     * flips. Wired to the config-changed hook in backend.ts — without it, the operator's
     * most natural remedy ("toggle RCS off and on again") silently did nothing, because
     * `start()` had exactly one call site and it was boot.
     */
    async refresh(): Promise<void> {
        const enabled = this.#deps.settings().enabled;
        if (!enabled) {
            if (this.#run || this.#restartTimer || this.#stopPromise) {
                this.#logSafely("info", () => "rcs disabled — stopping sidecar");
                await this.stop();
            }
            return;
        }
        this.#logSafely("info", () => "rcs settings changed — restarting sidecar");
        const stopping = this.stop();
        const refreshStopIntent = this.#latestStopIntent;
        await stopping;
        if (this.#latestStopIntent !== refreshStopIntent) return;
        await this.start();
    }

    health(): HealthStatus {
        const enabled = this.#deps.settings().enabled;
        const requirement = enabled ? "required" : "optional";
        const run = this.#run;
        const status = this.#lastStatus;
        const statusResponsive = this.#lastStatusResponsive;
        const restartPending = this.#restartTimer !== null;
        const onSlowLadder = this.#onSlowLadder;

        if (!enabled) {
            if (run) {
                return {
                    ok: false,
                    detail: "rcs disabled but sidecar shutdown is incomplete",
                    classification: { state: "degraded", requirement }
                };
            }
            return {
                ok: true,
                detail: "rcs disabled",
                classification: { state: "healthy", requirement }
            };
        }
        if (run?.intentionalStop) {
            return {
                ok: false,
                detail: "rcs sidecar shutdown is incomplete",
                classification: { state: "degraded", requirement }
            };
        }
        if (run?.errorMetadata) {
            return {
                ok: false,
                detail: "rcs sidecar process state is unconfirmed",
                classification: { state: "unhealthy", requirement }
            };
        }
        if (!this.isAvailable()) {
            return {
                ok: false,
                detail: "rcs sidecar unavailable: no compatible launch command was found",
                classification: { state: "unhealthy", requirement }
            };
        }
        if (!run) {
            // Distinguish "coming up" from "crash-looping" — reporting a crash-looping
            // sidecar as "starting" is what told the operator to keep waiting for four days.
            if (onSlowLadder) {
                return {
                    ok: false,
                    detail: "rcs sidecar repeatedly failed to start; retrying on a slow schedule",
                    classification: { state: "unhealthy", requirement }
                };
            }
            if (restartPending) {
                return {
                    ok: false,
                    detail: "rcs sidecar restart is pending",
                    classification: { state: "degraded", requirement }
                };
            }
            return {
                ok: false,
                detail: "rcs sidecar is not running",
                classification: { state: "unhealthy", requirement }
            };
        }
        // Also what a gator-rcs binary older than this check shows: it never prints the port line.
        if (!run.listening) {
            return {
                ok: false,
                detail: "rcs sidecar has not reported its loopback port yet",
                classification: { state: "degraded", requirement }
            };
        }
        if (!status) {
            return {
                ok: false,
                detail: "rcs sidecar startup is unconfirmed",
                classification: { state: "degraded", requirement }
            };
        }
        // A sticky logged-out bridge (Google Messages cookies expired → bridge set state="failed")
        // keeps the child alive and answering 200, but every send/receive silently fails until
        // someone re-authenticates. Surface it as a real FAULT so the dashboard/health check flags
        // it (instead of reporting "healthy" while RCS is dead) — it auto-recovers to "paired" once
        // the cookies are refreshed (reconnectForAuth / ReauthCookies reset the state). `connected:
        // false` is still NOT a fault: an expired TOKEN answers 200 and self-heals via withReauthRetry.
        if (status.state === "failed") {
            return {
                ok: false,
                detail: "rcs bridge logged out (state=failed) — re-authenticate/re-pair Google Messages on the dashboard",
                classification: { state: "unhealthy", requirement }
            };
        }
        if (!statusResponsive) {
            return {
                ok: false,
                detail: "rcs sidecar status probe is failing",
                classification: { state: "degraded", requirement }
            };
        }
        return {
            ok: true,
            detail: "rcs sidecar is responsive",
            classification: { state: "healthy", requirement }
        };
    }
}

/** Default staged-cookie apply: the same loopback route a live Firefox refresh posts to. */
const defaultCookieApply = async (
    url: string,
    secret: string,
    cookies: string,
    signal?: AbortSignal
): Promise<void> => {
    const res = await globalThis.fetch(`${url}/reauth-cookies`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
        body: JSON.stringify({ cookies }),
        redirect: "manual",
        signal
    });
    // Never include the response body in the error: it echoes nothing secret today, but this
    // route's request body is live Google credentials and the two are easy to confuse later.
    if (!res.ok) {
        await discardOutboundResponse(res);
        throw new Error(`reauth-cookies returned ${res.status}`);
    }
    const text = await readBoundedResponseText(res, MAX_COOKIE_APPLY_RESPONSE_BYTES);
    let acknowledgement: unknown;
    try {
        acknowledgement = JSON.parse(text) as unknown;
    } catch {
        throw new Error("reauth-cookies returned an invalid acknowledgement");
    }
    if (!isCookieApplyAcknowledgement(acknowledgement)) {
        throw new Error("reauth-cookies returned an invalid acknowledgement");
    }
};

/** Default bounded `GET /status` probe with the bearer. Shape validation stays at the supervisor boundary. */
const defaultStatusProbe: StatusProbe = async (url, secret, signal) => {
    const res = await globalThis.fetch(`${url}/status`, {
        headers: { Authorization: `Bearer ${secret}` },
        redirect: "manual",
        signal
    });
    if (!res.ok) {
        await discardOutboundResponse(res);
        return null;
    }
    const text = await readBoundedResponseText(res, MAX_STATUS_RESPONSE_BYTES);
    if (!text) return null;
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return null;
    }
};

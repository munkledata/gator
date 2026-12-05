import { types as utilTypes } from "node:util";
import { isBoundedRcsPhoneId } from "@bluebubbles/admin-contract";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { RcsCacheStore } from "./RcsCacheStore";
import type { RcsPhoneEpochGate } from "./RcsPhoneEpochGate";
import type { RcsSidecarConversation, RcsSidecarMessage } from "./rcsTypes";
import { classifyRcsSidecarMessageCore, classifyRcsSidecarReactionSnapshot } from "./rcsMessageClassification";
import { classifyRcsSidecarConversation } from "./rcsConversationClassification";
import { isRcsProviderEpoch } from "./rcsProviderIdentity";
import {
    needsSweep,
    orderSweepQueue,
    pageMeetsWatermark,
    numericId,
    backoffMs,
    COOLDOWN_AFTER_ATTEMPTS,
    MAX_SWEEPS_PER_TICK,
    SWEEP_PAGE_SIZE,
    SWEEP_MAX_PAGES,
    SWEEP_MAX_MESSAGES,
    type SweepReason
} from "./rcsGap";

/** The narrow sidecar surface the reconciler needs (fakeable in tests). */
export interface RcsReconcilerSource {
    baseUrl(): string;
    readonly secret: string;
    isRunning(): boolean;
}

export interface RcsReconcilerDeps {
    source: RcsReconcilerSource;
    cache: RcsCacheStore;
    logger: Logger;
    /** Master gate — `rcsEnabled`. Read fresh each tick. */
    enabled: () => boolean;
    /** THE PHASE-3 FLAG — `rcsReconcileEnabled`, default FALSE. Read fresh each tick. */
    reconcileEnabled: () => boolean;
    /** Clear every local artifact from an older paired-phone namespace before new discovery. */
    resetPhoneEpoch: (phoneId: string, providerEpoch: string) => Promise<boolean>;
    /** Process-local proof that cached data belongs to the phone verified by this process. */
    phoneEpochGate: Pick<RcsPhoneEpochGate, "close" | "open">;
    /** Wake consumers immediately after the verified phone epoch becomes readable. */
    onPhoneEpochReady?: () => void;
    /** Told after every inbox listing whether it worked, so a long outage can raise an alert. */
    onInboxDiscovery?: (ok: boolean) => void;
    /** Minutes between conversation-list discoveries. Default 5. */
    discoveryMinutes?: () => number;
    /** Fan a recovered message out to socket + webhook. No push — see the sweep doc. */
    onRecovered?: (msg: RcsSidecarMessage, isNew: boolean) => void;
    /**
     * Diff, relay and save a recent swept message's reaction snapshot (socket + webhook, no push).
     * Returns false when it could not relay, so the sweep saves the snapshot silently instead.
     */
    onRecoveredReactions?: (msg: RcsSidecarMessage) => boolean;
    /** Eager media capture for an exact recovered message/media pair while Google serves it. */
    prefetchMedia?: (messageID: string, mediaID: string, providerEpoch: string) => void;
    /** Injectable for tests; production uses native `fetch`. */
    fetchImpl?: typeof fetch;
    /** Tick cadence. Default 60s; tests drive `tick()` directly instead. */
    tickMs?: number;
    /** Injectable clock so tests need no real time. */
    now?: () => number;
    /** Per-request hard timeout. Default 35s — just past the sidecar's own 30s rpcTimeout. */
    requestTimeoutMs?: number;
    /** Test-only lower response cap. Production remains fixed at 16 MiB. */
    responseMaxBytes?: number;
}

const DEFAULT_TICK_MS = 60_000;
const DEFAULT_DISCOVERY_MINUTES = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 35_000;
const RCS_RECONCILER_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const DISCOVERY_COUNT = 100;
/** Once a day the discovery pass also reads ARCHIVE, which is otherwise invisible entirely. */
const ARCHIVE_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;
/** How long a CAPPED conversation waits before resuming, so it cannot monopolise the queue. */
const CAPPED_RETRY_MS = 5 * 60_000;
/**
 * A swept message this recent has its reaction changes relayed to connected devices; an older one
 * has its reactions saved silently, so a first sweep or a long resync cannot replay old history.
 */
const RECOVERED_REACTION_RELAY_WINDOW_MS = 24 * 60 * 60_000;
const RCS_RECONCILE_STOP_TIMEOUT_MS = 5_000;
const INITIAL_PHONE_IDENTITY_TIMEOUT_MS = 10_000;
const INVALID_RECOVERY_REACTIONS_MESSAGE = "invalid RCS recovery reaction snapshot";
const INVALID_RECOVERY_PAGE_MESSAGE = "invalid RCS recovery page";
const INVALID_DISCOVERY_SNAPSHOT_MESSAGE = "invalid RCS discovery snapshot";
const INVALID_SIDECAR_RESPONSE_MESSAGE = "invalid RCS sidecar response";

/** Pause between a failed sidecar GET and its single retry. */
const RETRY_PAUSE_MS = 750;

type RcsReconcilePassOutcome = "clean" | "incomplete" | "failed";

interface RcsProviderIdentity {
    phoneId: string;
    providerEpoch: string;
}

interface RcsReconcileHealthOutcome {
    generation: number;
    revision: number;
    outcome: RcsReconcilePassOutcome;
}

interface RcsReconcileSweepResult {
    recovered: number;
    complete: boolean;
}

function rcsReconcilerHealth(
    state: "healthy" | "degraded" | "unhealthy",
    requirement: "required" | "optional",
    detail: string
): HealthStatus {
    return state === "healthy"
        ? { ok: true, detail, classification: { state, requirement } }
        : { ok: false, detail, classification: { state, requirement } };
}

/**
 * A non-2xx (or timed-out) sidecar response, carrying the status so callers can tell a transient
 * upstream hiccup from a request that will never succeed. Previously every failure collapsed into
 * a bare Error, so the reconciler could not distinguish a 502 worth retrying from a 400 that
 * would fail identically forever.
 */
export class SidecarHttpError extends Error {
    readonly status: number;
    constructor(status: number, path: string, message?: string) {
        super(message ?? `sidecar responded ${status} for ${path}`);
        this.name = "SidecarHttpError";
        this.status = status;
    }
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

function cancelResponseBody(body: ReadableStream<Uint8Array> | null | undefined): void {
    try {
        void body?.cancel().catch(() => undefined);
    } catch {
        // Cancellation is best-effort; the request deadline remains active.
    }
}

/**
 * What a failed sidecar read was, for the log. `formatSafeErrorMetadata` reports only numeric and
 * reviewed codes, so a malformed answer or a refused connection used to log `details=omitted` and
 * a production outage could not be told apart from an expired sign-in. The reasons are a fixed
 * vocabulary; no error message or payload is ever written.
 */
export function describeReconcileFailure(error: unknown): string {
    const metadata = formatSafeErrorMetadata(error);
    if (metadata !== "details=omitted") return metadata;
    let message: unknown;
    let cause: unknown;
    try {
        if (typeof error === "object" && error !== null) {
            message = Reflect.get(error, "message");
            cause = Reflect.get(error, "cause");
        }
    } catch {
        return "reason=unknown";
    }
    if (message === INVALID_DISCOVERY_SNAPSHOT_MESSAGE) return "reason=invalid_snapshot";
    if (message === INVALID_SIDECAR_RESPONSE_MESSAGE) return "reason=invalid_response";
    const causeMetadata = formatSafeErrorMetadata(cause);
    if (causeMetadata !== "details=omitted") return `reason=network ${causeMetadata}`;
    return "reason=unknown";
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

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
    const declaredHeader = response.headers.get("content-length");
    const declaredBytes = declaredHeader === null ? Number.NaN : Number(declaredHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        cancelResponseBody(response.body);
        throw new Error(INVALID_SIDECAR_RESPONSE_MESSAGE);
    }
    if (!response.body) throw new Error(INVALID_SIDECAR_RESPONSE_MESSAGE);

    const reader = response.body.getReader();
    let bytes = new Uint8Array(Math.min(maxBytes, 4096));
    let length = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (!chunk.value || chunk.value.length === 0) continue;
            const nextLength = length + chunk.value.length;
            if (nextLength > maxBytes) {
                try {
                    void reader.cancel().catch(() => undefined);
                } catch {
                    // The fixed size failure below remains authoritative.
                }
                throw new Error(INVALID_SIDECAR_RESPONSE_MESSAGE);
            }
            if (nextLength > bytes.length) {
                const capacity = Math.min(maxBytes, Math.max(nextLength, bytes.length * 2));
                const grown = new Uint8Array(capacity);
                grown.set(bytes.subarray(0, length));
                bytes = grown;
            }
            bytes.set(chunk.value, length);
            length = nextLength;
        }
    } catch (error) {
        try {
            void reader.cancel().catch(() => undefined);
        } catch {
            // The caller reduces non-timeout read failures to one fixed classification.
        }
        throw error;
    }
    return new TextDecoder().decode(bytes.subarray(0, length));
}

async function settlesWithin(tasks: readonly Promise<void>[], timeoutMs: number): Promise<boolean> {
    if (tasks.length === 0) return true;
    return await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
        void Promise.allSettled(tasks).then(() => {
            clearTimeout(timer);
            resolve(true);
        });
    });
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error("RCS reconciliation paused"));
    return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            reject(new Error("RCS reconciliation paused"));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

interface UnclassifiedRcsMessagesPage {
    messages: unknown[];
    providerEpoch: string;
    cursor?: string;
}

function classifyRecoveryPage(value: unknown): UnclassifiedRcsMessagesPage | undefined {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return undefined;

        const messages = Object.getOwnPropertyDescriptor(value, "messages");
        const cursor = Object.getOwnPropertyDescriptor(value, "cursor");
        const providerEpoch = Object.getOwnPropertyDescriptor(value, "providerEpoch");
        if (
            !messages ||
            !Object.hasOwn(messages, "value") ||
            !Array.isArray(messages.value) ||
            utilTypes.isProxy(messages.value)
        ) {
            return undefined;
        }
        if (!providerEpoch || !Object.hasOwn(providerEpoch, "value") || !isRcsProviderEpoch(providerEpoch.value)) {
            return undefined;
        }
        if (
            cursor &&
            (!Object.hasOwn(cursor, "value") || typeof cursor.value !== "string" || cursor.value.length === 0)
        ) {
            return undefined;
        }

        const copiedMessages: unknown[] = [];
        for (let index = 0; index < messages.value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(messages.value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            copiedMessages.push(item.value);
        }
        return {
            messages: copiedMessages,
            providerEpoch: providerEpoch.value,
            ...(cursor ? { cursor: cursor.value as string } : {})
        };
    } catch {
        return undefined;
    }
}

function classifyDiscoverySnapshot(value: unknown): RcsSidecarConversation[] | undefined {
    try {
        if (!Array.isArray(value) || utilTypes.isProxy(value)) return undefined;
        const conversations: RcsSidecarConversation[] = [];
        for (let index = 0; index < value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            const conversation = classifyRcsSidecarConversation(item.value);
            if (!conversation) return undefined;
            conversations.push(conversation);
        }
        return conversations;
    } catch {
        return undefined;
    }
}

function classifyStatusIdentity(value: unknown): RcsProviderIdentity | undefined {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return undefined;
        const paired = Object.getOwnPropertyDescriptor(value, "paired");
        if (!paired || !Object.hasOwn(paired, "value") || paired.value !== true) return undefined;
        const phoneId = Object.getOwnPropertyDescriptor(value, "phoneID");
        const providerEpoch = Object.getOwnPropertyDescriptor(value, "providerEpoch");
        if (!phoneId || !Object.hasOwn(phoneId, "value")) return undefined;
        if (!providerEpoch || !Object.hasOwn(providerEpoch, "value")) return undefined;
        const phoneIdValue: unknown = phoneId.value;
        const providerEpochValue: unknown = providerEpoch.value;
        return isBoundedRcsPhoneId(phoneIdValue) && phoneIdValue.length > 0 && isRcsProviderEpoch(providerEpochValue)
            ? { phoneId: phoneIdValue, providerEpoch: providerEpochValue }
            : undefined;
    } catch {
        return undefined;
    }
}

/** Transient upstream failures worth exactly one retry. 4xx never is. */
export function isRetryableSidecarError(e: unknown): boolean {
    try {
        return e instanceof SidecarHttpError && (e.status === 502 || e.status === 503 || e.status === 504);
    } catch {
        return false;
    }
}
/** Longest the push-throttle latch may hold without an explicit _ENDED. See #throttleActive. */
const THROTTLE_MAX_MS = 30 * 60_000;

/**
 * The forward reconciler: the thing that periodically asks the phone "what do you have that I
 * don't?" instead of trusting a connection to have been open at the right instant.
 *
 * WHY IT EXISTS. Every layer below this one is push-only. A message reaches the database only if
 * the `/events` stream happened to be connected when Google pushed it, and nothing ever went back
 * to check. Five separate mechanisms could drop a message — a reconnect gap, a full subscriber
 * buffer, a boot race, a libgm decrypt failure, or the four-day outage this whole
 * effort came out of — and not one of them could answer the question "what did I miss?".
 *
 * WHAT IT WILL NOT DO. It never deletes, never lowers a watermark, never advances a watermark on
 * an unproven sweep, and has no terminal state for any conversation. The bug being undone is
 * `setCursor(convId, null, true)` — a statement about the past ("we finished walking backward")
 * that became a permanent decision about the future ("never look here again"), which is why all
 * 31 prod cursor rows are skipped today. Every give-up in this file is a backoff with an expiry.
 *
 * SHIPS DEFAULT OFF behind `rcsReconcileEnabled`, so it can be enabled and disabled on prod by a
 * config flag with no redeploy and no restart of anything else.
 */
export class RcsReconciler implements Service {
    readonly name = "rcs-reconciler";

    readonly #deps: RcsReconcilerDeps;
    readonly #fetch: typeof fetch;
    readonly #now: () => number;
    readonly #tickMs: number;
    readonly #timeoutMs: number;
    readonly #responseMaxBytes: number;

    #timer: NodeJS.Timeout | null = null;
    #stopped = false;
    #paused = false;
    #reconcileGeneration = 0;
    #healthRevision = 0;
    #lastSettledHealthOutcome: RcsReconcileHealthOutcome | null = null;
    #phaseHealth: Record<"identity" | "inbox" | "archive", boolean | null> = {
        identity: null,
        inbox: null,
        archive: null
    };
    #activeTick: Promise<void> | null = null;
    #requestAbort: AbortController | null = null;
    /**
     * The in-process sweep lock. One process, one synchronous better-sqlite3 handle, so a boolean
     * is genuinely enough — but ONLY because every await it guards is bounded (see #json). The
     * lease/claim machinery in the original design was cut for exactly this reason.
     */
    #sweeping = false;
    #lastDiscoveryAt = 0;
    #lastArchiveAt = 0;
    /** A new phone gets both folders immediately, even if ordinary cadences have not elapsed. */
    #phoneEpochDiscoveryPending = false;
    /** Retain cleanup ownership across a post-database-commit error until writers also recover. */
    #phoneEpochMaintenanceTarget = "";
    /**
     * Set by a `PUSH_THROTTLE_STARTED` alert and cleared by `_ENDED`. Google is telling us it is
     * rate-limiting; continuing to page would make that worse and can get the session throttled
     * harder. A hard stop, not a backoff.
     */
    #throttled = false;
    /** When the throttle latch was set, so it can expire — see setThrottled. */
    #throttledAt = 0;
    /** Set by a BROWSER_ACTIVE / MOBILE_DATABASE_SYNC_COMPLETE alert — discover early, once. */
    #discoveryHint = false;
    /**
     * The newest message id each UNFINISHED walk has already read, keyed by conversation and tied
     * to the saved cursor the walk will resume from.
     *
     * A walk too long for one tick is capped and later resumes from that cursor, which only reads
     * OLDER pages. So the tick that finishes it never sees the newest ids itself. Without this
     * memory, the finished walk could not raise the watermark past the old one, and the next sweep
     * would re-walk the same conversation forever. With it, the finishing tick claims exactly what
     * the whole walk read, and nothing that reached the phone after the walk began.
     *
     * In memory on purpose: it is only a shortcut. After a restart the resumed walk claims just
     * what it read itself, and the next sweep starts again from the newest message.
     */
    readonly #walkHighs = new Map<string, { cursor: string; id: number; tsMs: number }>();
    /** True while a sweep is running, so the listener can suppress phone-replayed deletes. */
    get sweeping(): boolean {
        return this.#sweeping;
    }

    constructor(deps: RcsReconcilerDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? globalThis.fetch;
        this.#now = deps.now ?? Date.now;
        this.#tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
        this.#timeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
        this.#responseMaxBytes = positiveSafeInteger(
            deps.responseMaxBytes ?? RCS_RECONCILER_RESPONSE_MAX_BYTES,
            "RCS reconciler response byte cap"
        );
        if (this.#responseMaxBytes > RCS_RECONCILER_RESPONSE_MAX_BYTES) {
            throw new RangeError(
                `RCS reconciler response byte cap must be at most ${RCS_RECONCILER_RESPONSE_MAX_BYTES}`
            );
        }
    }

    start(): void {
        if (this.#timer) return;
        this.#stopped = false;
        this.#paused = false;
        this.#resetHealthEvidence();
        this.#timer = setInterval(() => {
            void this.tick();
        }, this.#tickMs);
        // Never hold the process open for a background sweep.
        this.#timer.unref?.();
    }

    /**
     * Run one pass now instead of waiting for the next timer tick. Used when the sidecar has just
     * answered `/status` after a (re)start, so the phone gate reopens within a second rather than
     * after up to a full tick; messages that arrive in that window would otherwise be lost. A
     * no-op before start() or after stop(); overlapping passes are already refused by tick().
     */
    wake(): Promise<void> {
        if (!this.#timer) return Promise.resolve();
        return this.tick();
    }

    /**
     * Verify the paired-phone namespace once during ordered startup, before RCS producers start.
     * This deliberately returns false instead of failing the whole daemon when the optional
     * sidecar is unavailable; the process-local data gate remains closed and periodic ticks retry.
     */
    async establishInitialPhoneEpoch(
        resetPhoneEpoch: (phoneId: string, providerEpoch: string) => Promise<boolean>
    ): Promise<boolean> {
        this.#deps.phoneEpochGate.close();
        try {
            if (!this.#deps.enabled() || !this.#deps.source.isRunning()) return false;
            const identity = await this.#establishPhoneEpoch(
                this.#reconcileGeneration,
                AbortSignal.timeout(INITIAL_PHONE_IDENTITY_TIMEOUT_MS),
                resetPhoneEpoch
            );
            return identity !== undefined;
        } catch (error) {
            this.#deps.phoneEpochGate.close();
            this.#logPassFailure(error);
            return false;
        }
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        this.#beginPause();
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
        const drained = await settlesWithin(this.#activeTick ? [this.#activeTick] : [], RCS_RECONCILE_STOP_TIMEOUT_MS);
        if (!drained) throw new Error("RCS reconciler shutdown did not complete");
    }

    /**
     * Pause new passes and drop the current one at once: its generation moves and its request is
     * aborted. Every write in a pass re-checks its generation right before it writes, so nothing
     * from the dropped pass can reach the cache and there is nothing to wait for.
     */
    pauseReconciliation(): void {
        this.#beginPause();
    }

    /**
     * Synchronously revoke an accepted pass after RCS is disabled without claiming the shared
     * pause state. A later re-enable can run a fresh generation, while a response that ignored
     * abort can no longer write or enqueue media work.
     */
    invalidateInFlight(): void {
        this.#reconcileGeneration += 1;
        this.#resetHealthEvidence();
        this.#requestAbort?.abort();
    }

    /** Resume with a fresh generation; a late pre-pause request remains permanently stale. */
    resumeReconciliation(): boolean {
        if (this.#stopped) return false;
        if (!this.#paused) return true;
        this.#paused = false;
        return true;
    }

    health(): HealthStatus {
        let enabled: boolean | null = null;
        let reconcileEnabled: boolean | null = null;
        try {
            enabled = this.#deps.enabled() === true;
        } catch {
            // Fixed health output below remains independent of configuration error text.
        }
        try {
            reconcileEnabled = this.#deps.reconcileEnabled() === true;
        } catch {
            // Read each authority once even when the other accessor is unavailable.
        }
        if (enabled === null || reconcileEnabled === null) {
            return rcsReconcilerHealth("unhealthy", "required", "RCS reconciliation configuration is unavailable");
        }

        const required = enabled && reconcileEnabled;
        const retainedWork = this.#activeTick !== null || this.#requestAbort !== null || this.#sweeping;
        if (!required) {
            return retainedWork
                ? rcsReconcilerHealth("degraded", "optional", "RCS reconciliation is settling")
                : rcsReconcilerHealth("healthy", "optional", "RCS reconciliation is disabled");
        }
        if (this.#stopped || this.#timer === null) {
            return rcsReconcilerHealth("unhealthy", "required", "RCS reconciliation is unavailable");
        }

        let sidecarRunning = false;
        try {
            sidecarRunning = this.#deps.source.isRunning() === true;
        } catch {
            // A throwing availability boundary is unavailable, not public diagnostic text.
        }
        if (!sidecarRunning) {
            return rcsReconcilerHealth("unhealthy", "required", "RCS reconciliation sidecar is unavailable");
        }
        if (this.#paused) {
            return rcsReconcilerHealth("degraded", "required", "RCS reconciliation is paused");
        }
        if (this.#throttled) {
            return rcsReconcilerHealth("degraded", "required", "RCS reconciliation is throttled");
        }

        const outcome = this.#lastSettledHealthOutcome;
        if (outcome === null || outcome.generation !== this.#reconcileGeneration) {
            return rcsReconcilerHealth("degraded", "required", "RCS reconciliation is pending");
        }
        if (outcome.outcome === "failed") {
            return rcsReconcilerHealth("degraded", "required", "RCS reconciliation failed and will retry");
        }
        if (outcome.outcome === "incomplete") {
            return rcsReconcilerHealth("degraded", "required", "RCS reconciliation is incomplete");
        }
        return rcsReconcilerHealth("healthy", "required", "RCS reconciliation pass completed");
    }

    #beginPause(): void {
        if (!this.#paused) {
            this.#paused = true;
            this.#reconcileGeneration += 1;
            this.#resetHealthEvidence();
        }
        this.#requestAbort?.abort();
    }

    #canReconcile(generation: number): boolean {
        return !this.#stopped && !this.#paused && generation === this.#reconcileGeneration;
    }

    #invalidateHealthOutcome(): void {
        this.#healthRevision += 1;
        this.#lastSettledHealthOutcome = null;
    }

    #resetHealthEvidence(): void {
        this.#invalidateHealthOutcome();
        this.#phaseHealth = { identity: null, inbox: null, archive: null };
    }

    #recordHealthOutcome(generation: number, revision: number, outcome: RcsReconcilePassOutcome): void {
        if (!this.#canReconcile(generation) || revision !== this.#healthRevision) return;
        this.#lastSettledHealthOutcome = { generation, revision, outcome };
    }

    #classifySettledPass(complete: boolean): Exclude<RcsReconcilePassOutcome, "failed"> {
        if (!complete || Object.values(this.#phaseHealth).some(value => value === false)) {
            return "incomplete";
        }
        return this.#deps.cache.listSyncStates().some(state => state.outcome !== "clean") ? "incomplete" : "clean";
    }

    #reportInboxDiscovery(ok: boolean): void {
        try {
            this.#deps.onInboxDiscovery?.(ok);
        } catch {
            // An alert that cannot be raised never stops the sweep.
        }
    }

    #logPassFailure(error: unknown): void {
        try {
            this.#deps.logger.warn(`rcs-reconcile: pass failed; ${formatSafeErrorMetadata(error)}`);
        } catch {
            // Diagnostics never own the timer or its fixed health outcome.
        }
    }

    /** A sidecar alert asked us to look sooner (browser woke, phone finished a DB sync). */
    hintDiscovery(): void {
        this.#discoveryHint = true;
    }

    /** Google is throttling; stop paging entirely until it says otherwise. */
    setThrottled(on: boolean): void {
        if (this.#throttled !== on) {
            this.#invalidateHealthOutcome();
            this.#throttled = on;
            this.#throttledAt = on ? this.#now() : 0;
            this.#deps.logger.info(
                `rcs-reconcile: push throttle ${on ? "STARTED — pausing sweeps" : "ENDED — resuming"}`
            );
            return;
        }
        this.#throttled = on;
        this.#throttledAt = on ? this.#now() : 0;
    }

    /**
     * Is the throttle latch still in force?
     *
     * IT EXPIRES ON PURPOSE. The latch is set by a `PUSH_THROTTLE_STARTED` line and cleared by
     * `_ENDED` — but `_ENDED` arrives over the same NDJSON stream that drops lines under load, and
     * the sidecar's per-subscriber buffer is bounded. A missed `_ENDED` would leave the
     * reconciler silently disabled for the life of the process, with no error and no log: a
     * give-up with no expiry, which is the precise failure this whole layer exists to remove.
     * A stream reconnect also cannot re-deliver it.
     */
    #throttleActive(): boolean {
        if (!this.#throttled) return false;
        if (this.#now() - this.#throttledAt < THROTTLE_MAX_MS) return true;
        this.#deps.logger.warn(
            `rcs-reconcile: push-throttle latch expired after ${Math.round(THROTTLE_MAX_MS / 60_000)}m ` +
                `without a PUSH_THROTTLE_ENDED — resuming (the ENDED line was probably dropped)`
        );
        this.#throttled = false;
        this.#throttledAt = 0;
        return false;
    }

    /**
     * One reconcile pass. Public so tests drive it directly rather than waiting on a timer.
     * NEVER throws — a reconciler that can crash its own timer is worse than one that skips.
     */
    async tick(): Promise<void> {
        if (this.#stopped || this.#paused) return;
        const generation = this.#reconcileGeneration;
        try {
            if (!this.#deps.enabled()) {
                this.#deps.phoneEpochGate.close();
                this.#invalidateHealthOutcome();
                return;
            }
            if (!this.#deps.source.isRunning()) {
                this.#deps.phoneEpochGate.close();
                this.#invalidateHealthOutcome();
                return;
            }
            if (!this.#canReconcile(generation)) return;
            if (this.#activeTick) return; // a previous tick is still working; never overlap

            const reconcileEnabled = this.#deps.reconcileEnabled();
            const revision = ++this.#healthRevision;
            const requestAbort = new AbortController();
            const task = (async (): Promise<void> => {
                let outcome: RcsReconcilePassOutcome = "failed";
                try {
                    const identity = await this.#establishPhoneEpoch(generation, requestAbort.signal);
                    if (!identity) {
                        outcome = "incomplete";
                        return;
                    }
                    if (identity.reset) this.#phoneEpochDiscoveryPending = true;
                    // Identity cleanup is a safety boundary, not optional history recovery. Keep
                    // observing it while the heavier discovery/sweep feature flag is off.
                    if (!reconcileEnabled) {
                        outcome = "clean";
                        return;
                    }
                    if (this.#throttleActive()) {
                        outcome = "incomplete";
                        return;
                    }
                    this.#sweeping = true;
                    outcome = await this.#runPass(generation, requestAbort.signal, identity);
                } catch (error) {
                    outcome = "failed";
                    if (this.#canReconcile(generation) && !requestAbort.signal.aborted) {
                        this.#logPassFailure(error);
                    }
                } finally {
                    this.#sweeping = false;
                    if (!requestAbort.signal.aborted) {
                        this.#recordHealthOutcome(generation, revision, outcome);
                    }
                }
            })();
            this.#activeTick = task;
            this.#requestAbort = requestAbort;
            try {
                await task;
            } finally {
                if (this.#activeTick === task) this.#activeTick = null;
                if (this.#requestAbort === requestAbort) this.#requestAbort = null;
            }
        } catch (error) {
            const revision = ++this.#healthRevision;
            this.#recordHealthOutcome(generation, revision, "failed");
            this.#logPassFailure(error);
        }
    }

    /** Establish one durable phone namespace before any discovery or sweep can write. */
    async #establishPhoneEpoch(
        generation: number,
        signal: AbortSignal,
        resetPhoneEpoch: (phoneId: string, providerEpoch: string) => Promise<boolean> = this.#deps.resetPhoneEpoch
    ): Promise<(RcsProviderIdentity & { reset: boolean }) | undefined> {
        let status: unknown;
        try {
            status = await this.#json("/status", signal);
        } catch (error) {
            if (!this.#canReconcile(generation)) return undefined;
            this.#deps.phoneEpochGate.close();
            this.#phaseHealth.identity = false;
            this.#deps.logger.warn(
                `rcs-reconcile: identity check failed; postponing local writes; ${formatSafeErrorMetadata(error)}`
            );
            return undefined;
        }
        if (!this.#canReconcile(generation) || signal.aborted) return undefined;

        const identity = classifyStatusIdentity(status);
        if (!identity) {
            this.#deps.phoneEpochGate.close();
            this.#phaseHealth.identity = false;
            return undefined;
        }
        this.#phaseHealth.identity = true;
        const maintenanceKey = `${identity.phoneId.length}:${identity.phoneId}${identity.providerEpoch}`;
        const maintenancePending = this.#phoneEpochMaintenanceTarget === maintenanceKey;
        if (
            !maintenancePending &&
            this.#deps.cache.providerEpochDisposition(identity.phoneId, identity.providerEpoch) === "current"
        ) {
            this.#openPhoneEpoch(identity);
            return { ...identity, reset: false };
        }

        this.#deps.phoneEpochGate.close();
        // Set this before the callback. Database rotation can commit the new marker and then throw
        // while fsyncing or resuming writers; a marker-only check must not skip that recovery.
        this.#phoneEpochMaintenanceTarget = maintenanceKey;
        this.#deps.logger.warn("rcs-reconcile: phone identity changed; clearing the prior local RCS epoch");
        const reset = await resetPhoneEpoch(identity.phoneId, identity.providerEpoch);
        if (!this.#canReconcile(generation) || signal.aborted) return undefined;
        if (!reset) {
            this.#phaseHealth.identity = false;
            this.#deps.logger.warn("rcs-reconcile: phone-epoch cleanup is busy; retrying next tick");
            return undefined;
        }
        if (this.#deps.cache.providerEpochDisposition(identity.phoneId, identity.providerEpoch) !== "current") {
            this.#phaseHealth.identity = false;
            throw new Error("RCS phone-epoch cleanup did not establish the current identity");
        }
        this.#phoneEpochMaintenanceTarget = "";
        let confirmedStatus: unknown;
        try {
            confirmedStatus = await this.#json("/status", signal);
        } catch (error) {
            if (!this.#canReconcile(generation)) return undefined;
            this.#phaseHealth.identity = false;
            this.#deps.logger.warn(
                `rcs-reconcile: identity recheck failed after cleanup; postponing local writes; ${formatSafeErrorMetadata(error)}`
            );
            return undefined;
        }
        if (!this.#canReconcile(generation) || signal.aborted) return undefined;
        const confirmedIdentity = classifyStatusIdentity(confirmedStatus);
        if (
            !confirmedIdentity ||
            confirmedIdentity.phoneId !== identity.phoneId ||
            confirmedIdentity.providerEpoch !== identity.providerEpoch
        ) {
            this.#phaseHealth.identity = false;
            this.#deps.logger.warn("rcs-reconcile: phone identity changed during cleanup; retrying safely");
            return undefined;
        }
        this.#resetPhoneEpochSignals();
        this.#openPhoneEpoch(identity);
        return { ...identity, reset: true };
    }

    /** Drop in-memory state that belonged to the prior, now-erased phone namespace. */
    #resetPhoneEpochSignals(): void {
        this.#throttled = false;
        this.#throttledAt = 0;
        this.#discoveryHint = false;
        this.#walkHighs.clear();
    }

    #openPhoneEpoch(identity: RcsProviderIdentity): void {
        this.#deps.phoneEpochGate.open(identity.phoneId, identity.providerEpoch);
        try {
            this.#deps.onPhoneEpochReady?.();
        } catch (error) {
            this.#deps.phoneEpochGate.close();
            throw error;
        }
    }

    async #runPass(
        generation: number,
        signal: AbortSignal,
        identity: RcsProviderIdentity
    ): Promise<Exclude<RcsReconcilePassOutcome, "failed">> {
        const now = this.#now();
        let complete = true;

        // 2. DISCOVER, on its own slower cadence (or immediately on a hint).
        const discoveryEveryMs = (this.#deps.discoveryMinutes?.() ?? DEFAULT_DISCOVERY_MINUTES) * 60_000;
        const convs: RcsSidecarConversation[] = [];
        let discovered = false;
        const forceEpochDiscovery = this.#phoneEpochDiscoveryPending;
        if (forceEpochDiscovery || this.#discoveryHint || now - this.#lastDiscoveryAt >= discoveryEveryMs) {
            const consumedDiscoveryHint = this.#discoveryHint;
            // Clear before awaiting so a newer alert can independently request another pass.
            this.#discoveryHint = false;
            try {
                convs.push(...(await this.#discover("inbox", identity, generation, signal)));
                if (!this.#canReconcile(generation)) return "incomplete";
                this.#phaseHealth.inbox = true;
                this.#reportInboxDiscovery(true);
                // Only consume the interval on SUCCESS. Setting it first meant a failed discovery
                // still pushed the next attempt a full cycle away.
                this.#lastDiscoveryAt = now;
                discovered = true;
            } catch (error) {
                if (!this.#canReconcile(generation)) return "incomplete";
                complete = false;
                this.#phaseHealth.inbox = false;
                this.#reportInboxDiscovery(false);
                // A transient failure must not consume the alert that bypassed the normal cadence.
                // Assignment (rather than toggling) also preserves any newer in-flight hint.
                if (consumedDiscoveryHint) this.#discoveryHint = true;
                this.#deps.logger.warn(
                    `rcs-reconcile: inbox discovery failed; using known conversations; ${describeReconcileFailure(
                        error
                    )}`
                );
            }
            // ARCHIVE is invisible to everything else in the system. Once a day is enough to stop
            // an archived-then-active thread being permanently unreachable.
            if (forceEpochDiscovery || now - this.#lastArchiveAt >= ARCHIVE_SWEEP_INTERVAL_MS) {
                try {
                    convs.push(...(await this.#discover("archive", identity, generation, signal)));
                    if (!this.#canReconcile(generation)) return "incomplete";
                    this.#phaseHealth.archive = true;
                    // Likewise: a 502 here used to burn the 24-hour archive backstop for a whole
                    // day, because the timestamp was assigned before the fetch.
                    this.#lastArchiveAt = now;
                } catch (error) {
                    if (!this.#canReconcile(generation)) return "incomplete";
                    complete = false;
                    this.#phaseHealth.archive = false;
                    this.#deps.logger.warn(
                        `rcs-reconcile: archive discovery failed; retrying next tick; ${describeReconcileFailure(error)}`
                    );
                }
            }
            if (forceEpochDiscovery && this.#phaseHealth.inbox === true && this.#phaseHealth.archive === true) {
                this.#phoneEpochDiscoveryPending = false;
            }
        }
        if (!discovered) {
            // Between discoveries we still sweep, using what discovery last recorded — otherwise
            // the deep-sweep backstop would only ever fire on a discovery tick.
            for (const st of this.#deps.cache.listSyncStates()) {
                convs.push({
                    conversationID: st.convId,
                    type: "RCS",
                    name: "",
                    participants: [],
                    isGroup: false,
                    lastMessageSnippet: "",
                    lastMessageTimestampMs: st.convTsMs,
                    unread: false,
                    providerEpoch: identity.providerEpoch,
                    latestMessageID: st.convLatestId
                });
            }
        }

        // 3-5. GATE + ORDER + CAP.
        // Dedupe first: a partially-failed discovery (inbox threw, archive succeeded) contributes
        // archive conversations AND the known-conversation fallback, which can overlap. Keep the
        // first occurrence — discovery entries are richer than the sync-state stubs.
        const seen = new Set<string>();
        const unique = convs.filter(c => (seen.has(c.conversationID) ? false : (seen.add(c.conversationID), true)));
        const candidates: { conv: RcsSidecarConversation; decision: ReturnType<typeof needsSweep> }[] = [];
        let degraded = 0;
        for (const conv of unique) {
            const state = this.#deps.cache.getSyncState(conv.conversationID);
            if (state?.outcome === "cooldown" && now < state.nextAttemptAt) continue;
            const decision = needsSweep(conv, state, now);
            if (!decision.sweep) continue;
            if (decision.reason === "timestamp-ahead") degraded += 1;
            candidates.push({ conv, decision });
        }
        if (degraded > 0) {
            complete = false;
            // Visible on purpose: a bridge permanently in this branch is not sending
            // latestMessageID and the gap gate is weaker than the design assumes.
            this.#deps.logger.warn(
                `rcs-reconcile: gap gate fell back to timestamp for ${degraded} conversation(s) — latestMessageID missing`
            );
        }
        if (candidates.length === 0) {
            if (!this.#canReconcile(generation) || signal.aborted) return "incomplete";
            return this.#classifySettledPass(complete);
        }

        const queue = orderSweepQueue(candidates).slice(0, MAX_SWEEPS_PER_TICK);
        if (candidates.length > queue.length) {
            complete = false;
            // No silent caps.
            this.#deps.logger.info(
                `rcs-reconcile: ${candidates.length} conversation(s) need a sweep; taking ${queue.length} this tick`
            );
        }

        let recoveredTotal = 0;
        for (const item of queue) {
            if (!this.#canReconcile(generation)) return "incomplete";
            if (this.#throttleActive()) {
                complete = false;
                break;
            }
            const result = await this.#sweepOne(
                item.conv,
                item.decision.deep,
                item.decision.reason,
                generation,
                signal,
                identity
            );
            recoveredTotal += result.recovered;
            if (!result.complete) complete = false;
        }
        if (this.#canReconcile(generation) && recoveredTotal > 0) {
            this.#deps.logger.info(`rcs-reconcile: recovered ${recoveredTotal} message(s) this pass`);
        }
        if (!this.#canReconcile(generation) || signal.aborted) return "incomplete";
        return this.#classifySettledPass(complete);
    }

    /** Read one folder's conversation list and record what the phone claims for each. */
    async #discover(
        folder: "inbox" | "archive",
        identity: RcsProviderIdentity,
        generation: number,
        signal: AbortSignal
    ): Promise<RcsSidecarConversation[]> {
        const value = await this.#json(`/conversations?count=${DISCOVERY_COUNT}&folder=${folder}`, signal);
        if (!this.#canReconcile(generation)) return [];
        const rows = classifyDiscoverySnapshot(value);
        if (!rows) throw new Error(INVALID_DISCOVERY_SNAPSHOT_MESSAGE);
        if (rows.some(row => row.providerEpoch !== identity.providerEpoch)) {
            throw new Error(INVALID_DISCOVERY_SNAPSHOT_MESSAGE);
        }
        // Publish the classified folder as one snapshot. A later-row SQLite failure must roll the
        // earlier rows back and escape to the cadence/hint retry path instead of looking successful.
        this.#deps.cache.upsertConversations(rows);
        for (const conv of rows) {
            if (!this.#canReconcile(generation)) return [];
            try {
                this.#deps.cache.recordProbe(
                    conv.conversationID,
                    conv.latestMessageID ?? "",
                    conv.lastMessageTimestampMs ?? 0,
                    identity.phoneId
                );
            } catch (error) {
                this.#deps.logger.debug(`rcs-reconcile: probe write failed; ${formatSafeErrorMetadata(error)}`);
                throw error;
            }
        }
        this.#deps.logger.debug(`rcs-reconcile: discovered ${rows.length} ${folder} conversation(s)`);
        return rows;
    }

    /**
     * Sweep ONE conversation: page `/conversations/{id}/messages` from the newest backwards until
     * we read back into ground we already hold.
     *
     * A nil cursor means "the newest N" — that is the only forward primitive the protocol offers,
     * so a forward sweep is necessarily a backward walk from the head. Returns both the recovered
     * count and whether this conversation reached a clean stopping point.
     */
    async #sweepOne(
        conv: RcsSidecarConversation,
        deep: boolean,
        reason: SweepReason | undefined,
        generation: number,
        signal: AbortSignal,
        identity: RcsProviderIdentity
    ): Promise<RcsReconcileSweepResult> {
        const convId = conv.conversationID;
        const state = this.#deps.cache.getSyncState(convId);
        // A deep sweep ignores the watermark by definition — that is the only way to cross an
        // interior hole, which prod demonstrably has.
        const hw = deep ? 0 : (state?.hwMsgId ?? 0);
        const startedAt = this.#now();

        // THE 24h BACKSTOP IS ONE PAGE, NOT A FULL WALK. With the watermark ignored,
        // pageMeetsWatermark's `n <= 0` is unsatisfiable, so a deep walk can only ever stop at
        // end-of-history — turning the routine daily re-check of a long conversation into a
        // 300-message re-page. The design calls for "page 1 re-walked, ~50 messages back"; that
        // is what this budget encodes. A NEVER-SWEPT conversation still gets the full budget,
        // because there the goal genuinely is to walk the history.
        const maxPages = reason === "deep-sweep" ? 1 : SWEEP_MAX_PAGES;

        // RESUME where a previous capped walk stopped. Without this, `capped` is a fixpoint: the
        // watermark deliberately does not advance on capped, so every input to the gate is
        // identical next tick and the same full-cost walk is re-issued forever, inserting nothing
        // after the first pass — and, because a capped conversation never leaves the never-swept
        // ordering class, it holds a sweep slot indefinitely and starves every other conversation.
        let cursor: string | undefined = reason === "deep-sweep" ? undefined : (state?.gapCursor ?? undefined);
        const resumed = Boolean(cursor);
        let pages = 0;
        let seenMessages = 0;
        let recovered = 0;
        let newMax = state?.hwMsgId ?? 0;
        let newMaxTsMs = state?.hwTsMs ?? 0;
        // A resumed walk already read everything from its first page down to `cursor` on earlier
        // ticks, so it starts from the newest id those ticks saw (see #walkHighs).
        const earlier = this.#walkHighs.get(convId);
        if (resumed && earlier && earlier.cursor === cursor && earlier.id > newMax) {
            newMax = earlier.id;
            newMaxTsMs = earlier.tsMs;
        }
        let outcome: "clean" | "capped" | "error";
        let errorMetadata: string | null = null;
        // Did this walk actually PROVE we hold the ground — by reading back into the watermark, or
        // by reaching end-of-history? Budget exhaustion does not qualify even when it is reported
        // as `clean` (the deep-sweep case), and only a proof licenses the leap below.
        let reachedGround = false;

        try {
            for (;;) {
                if (!this.#canReconcile(generation) || signal.aborted || this.#throttleActive()) {
                    outcome = "capped";
                    break;
                }
                if (pages >= maxPages || seenMessages >= SWEEP_MAX_MESSAGES) {
                    // FOR THE 24h BACKSTOP, EXHAUSTING THE BUDGET *IS* SUCCESS. It is a bounded
                    // spot-check of the newest page, not an attempt to walk history, so completing
                    // that page is the whole job. Reporting `capped` here would leave deep_swept_at
                    // unstamped (only a clean deep sweep consumes the interval), so the backstop
                    // would re-fire every single tick — forever, on every healthy conversation.
                    // A budget exhausted by any OTHER reason genuinely means more history remains.
                    outcome = reason === "deep-sweep" ? "clean" : "capped";
                    break;
                }

                const qs = new URLSearchParams({ count: String(SWEEP_PAGE_SIZE) });
                if (cursor) qs.set("cursor", cursor);
                const pageValue = await this.#json(
                    `/conversations/${encodeURIComponent(convId)}/messages?${qs.toString()}`,
                    signal
                );
                if (!this.#canReconcile(generation) || signal.aborted) {
                    return { recovered, complete: false };
                }
                const page = classifyRecoveryPage(pageValue);
                if (!page) throw new Error(INVALID_RECOVERY_PAGE_MESSAGE);
                if (page.providerEpoch !== identity.providerEpoch) throw new Error(INVALID_RECOVERY_PAGE_MESSAGE);
                const messages = page.messages;
                pages += 1;
                seenMessages += messages.length;

                let insertedThisPage = 0;
                const classifiedMessages: RcsSidecarMessage[] = [];
                for (const value of messages) {
                    if (!this.#canReconcile(generation) || signal.aborted) {
                        return { recovered, complete: false };
                    }
                    const core = classifyRcsSidecarMessageCore(value);
                    if (!core) throw new Error(INVALID_RECOVERY_PAGE_MESSAGE);
                    if (
                        core.providerEpoch !== identity.providerEpoch ||
                        (core.phoneID !== undefined && core.phoneID !== identity.phoneId)
                    ) {
                        throw new Error(INVALID_RECOVERY_PAGE_MESSAGE);
                    }
                    let m: RcsSidecarMessage = { ...core, phoneID: identity.phoneId };
                    // Keep tombstone handling ahead of reaction classification: a deleted row is
                    // deliberately ignored even when its optional reaction field is malformed.
                    if (core.statusRaw !== "MESSAGE_DELETED") {
                        const reactionSnapshot = classifyRcsSidecarReactionSnapshot(value);
                        if (!reactionSnapshot) throw new Error(INVALID_RECOVERY_REACTIONS_MESSAGE);
                        if (reactionSnapshot.present) {
                            m = { ...m, reactions: reactionSnapshot.reactions };
                        }
                    }
                    classifiedMessages.push(m);
                    const stored = this.#ingest(m, generation, identity.providerEpoch);
                    if (stored.isNew) {
                        insertedThisPage += 1;
                        recovered += 1;
                    }
                    const n = numericId(m.messageID);
                    if (n > newMax) {
                        newMax = n;
                        newMaxTsMs = m.timestampMs ?? newMaxTsMs;
                    }
                }

                if (pageMeetsWatermark(classifiedMessages, hw, insertedThisPage)) {
                    outcome = "clean";
                    reachedGround = true;
                    break;
                }
                cursor = page?.cursor;
                if (!cursor) {
                    // End of the phone's history for this conversation — a legitimate, complete
                    // walk, deliberately NOT conflated with "we caught up to the watermark".
                    // NOTE the condition is the ABSENT CURSOR alone. An empty page that still
                    // carries a cursor is not end-of-history — Google can return one mid-walk —
                    // and treating it as clean would advance the watermark over ground never read.
                    outcome = "clean";
                    reachedGround = true;
                    break;
                }
            }
        } catch (error) {
            if (!this.#canReconcile(generation) || signal.aborted) {
                return { recovered, complete: false };
            }
            outcome = "error";
            errorMetadata = describeReconcileFailure(error);
        }

        if (!this.#canReconcile(generation) || signal.aborted) {
            return { recovered, complete: false };
        }
        // An unfinished walk saves `cursor` below, so remember how far up it has read for the tick
        // that resumes it. A finished walk needs nothing remembered.
        const resumeAt = outcome === "clean" ? undefined : cursor;
        if (resumeAt) this.#walkHighs.set(convId, { cursor: resumeAt, id: newMax, tsMs: newMaxTsMs });
        else this.#walkHighs.delete(convId);
        const now = this.#now();
        if (outcome === "error") {
            const attempts = (state?.attempts ?? 0) + 1;
            const cooling = attempts >= COOLDOWN_AFTER_ATTEMPTS;
            this.#deps.cache.recordSweep(convId, {
                outcome: cooling ? "cooldown" : "error",
                now,
                attempts,
                nextAttemptAt: now + backoffMs(attempts),
                error: errorMetadata,
                // `cursor` still names the page that failed: it is updated only after every
                // member on a page is accepted. Preserve it so retry cannot skip or restart it.
                gapCursor: cursor ?? null
            });
            this.#deps.logger.warn(
                `rcs-reconcile: sweep failed; attempt=${attempts} cooldown=${cooling ? 1 : 0}; ${
                    errorMetadata ?? "details=omitted"
                }`
            );
            return { recovered, complete: false };
        }

        // THE GATE TARGET MAY BE UNREACHABLE, AND `clean` IS OTHERWISE A FIXPOINT.
        // The gate fires on `latestMessageID > hw_msg_id`, but the watermark can only rise to the
        // highest id the sweep actually SAW. Prod has conversations whose latestMessageID is never
        // returned in the message list at all — a deleted message, or an event type the sidecar
        // drops — so the walk reads the whole thread, stores nothing, reports `clean`, and leaves
        // every input to the gate identical. Next tick it sweeps again. Forever: observed on convs
        // 9, 38 and 771, which re-swept every 60s for 45 minutes and, at 3 sweeps per tick,
        // occupied the entire per-tick budget while doing nothing.
        //
        // Reaching ground IS the proof that we hold everything the phone will hand over, so the
        // watermark is allowed to jump to what the conversation claims. Four guards keep that
        // honest:
        //   - `reachedGround` — budget exhaustion never licenses a leap, only a real proof does.
        //   - `recovered === 0` — a walk that is still pulling messages is converging normally;
        //     let it advance on what it saw and leap on a later, quieter pass.
        //   - `!resumed` — only a walk that started at the newest page has seen the head. A
        //     resumed walk read OLDER pages only, so messages that reached the phone after its
        //     first tick were never read; leaping would claim them. It keeps what the whole walk
        //     read (#walkHighs), and the next sweep reads down from the new head.
        //   - the 24h deep sweep re-walks with the watermark ignored, so an id we leapt over that
        //     later materialises is still found PROVIDED it is within the newest page — which a
        //     leapt id is, by construction, since it sat at the conversation head. Anything deeper
        //     is outside that backstop's one-page budget, as it always was.
        const convLatest = numericId(conv.latestMessageID);
        if (outcome === "clean" && reachedGround && recovered === 0 && !resumed && convLatest > newMax) {
            this.#deps.logger.debug(
                "rcs-reconcile: clean sweep reached ground; advanced watermark to an unreachable phone claim"
            );
            newMax = convLatest;
            newMaxTsMs = Math.max(newMaxTsMs, conv.lastMessageTimestampMs ?? 0);
        }

        this.#deps.cache.recordSweep(convId, {
            outcome,
            // A maintenance page is a successful spot-check, not proof of the gap beneath it.
            // Its returned head may be newer than discovery's view; retain the coverage fence.
            newMax: reachedGround ? newMax : (state?.hwMsgId ?? 0),
            newMaxTsMs: reachedGround ? newMaxTsMs : (state?.hwTsMs ?? 0),
            // Only a deep sweep that actually COMPLETED may consume the 24h interval. Stamping it
            // on a capped or aborted walk burns the interior-hole backstop for a full day without
            // having re-read anything — the one check that finds prod's missing ids. A resumed walk
            // never re-read the newest page this tick, so it cannot stand in for that check either.
            deep: deep && outcome === "clean" && !resumed,
            now,
            attempts: 0,
            // A capped walk gets a short cooling-off AND keeps its place, so the queue is not
            // monopolised by one long conversation while it converges over several ticks.
            nextAttemptAt: outcome === "capped" ? now + CAPPED_RETRY_MS : 0,
            error: null,
            // Clean clears the cursor (the walk finished); capped stores where to resume.
            gapCursor: outcome === "capped" ? (cursor ?? null) : null
        });

        if (outcome === "capped") {
            // Loud on purpose: at prod's ~35 messages/day this should be unreachable for any
            // realistic outage. A capped walk resumes from its saved cursor on a later tick and
            // stops at the watermark it started from.
            this.#deps.logger.warn(
                `rcs-reconcile: sweep capped; pages=${pages} messages=${seenMessages} resumed=${resumed ? 1 : 0} ` +
                    `retryMs=${CAPPED_RETRY_MS}; watermark not advanced`
            );
        } else if (recovered > 0 || deep) {
            this.#deps.logger.info(
                `rcs-reconcile: sweep completed; reason=${reason ?? "unknown"} pages=${pages} stored=${recovered} ` +
                    `outcome=${outcome} deep=${deep ? 1 : 0} in ${now - startedAt}ms`
            );
        }
        return { recovered, complete: outcome === "clean" };
    }

    /** True when the listener relayed (and saved) the snapshot; a relay that threw counts as false. */
    #relayRecoveredReactions(m: RcsSidecarMessage): boolean {
        try {
            return this.#deps.onRecoveredReactions?.(m) === true;
        } catch (error) {
            this.#deps.logger.debug(`rcs-reconcile: reaction relay failed; ${formatSafeErrorMetadata(error)}`);
            return false;
        }
    }

    /** Store one swept message and its reactions, then fan it out. */
    #ingest(
        m: RcsSidecarMessage,
        generation: number,
        providerEpoch: string
    ): { isNew: boolean; changed: boolean; expired?: boolean } {
        if (!this.#canReconcile(generation)) return { isNew: false, changed: false };
        // NEVER RESURRECT A DELETED MESSAGE. libgm's MESSAGE_DELETED (status 300) falls into
        // shortStatus's `>= 100 -> "received"` bucket, so a tombstone reaches us looking like an
        // ordinary received message whose text is usually empty. On the live path that is
        // harmless — we already have the row. On the SWEEP path it is not: the phone re-emits
        // tombstones during a resync, and inserting one we never had would materialise a blank
        // bubble in a conversation as the visible result of a "recovery".
        if (m.statusRaw === "MESSAGE_DELETED") return { isNew: false, changed: false };
        try {
            const res = this.#deps.cache.upsertMessageFromSweep(m);
            // Retention already removed this message, so do not restore its reactions, announce
            // it, or download its media again. Because it is not new, the walk can stop here.
            if (res.expired) return res;
            // Only replace reactions when the incoming snapshot is non-empty: an empty list is
            // indistinguishable from "no data" on this path, and wiping a live snapshot would be
            // a regression caused by the recovery itself.
            const reactions = m.reactions && m.reactions.length > 0 ? m.reactions : undefined;
            // Google may send no live frame for a reaction the owner made on another device, so the
            // sweep can be the first to see it. Saving it silently would make every later live
            // frame diff empty and the owner's other phones would never show it.
            const relayReactions =
                reactions !== undefined &&
                this.#deps.onRecoveredReactions !== undefined &&
                m.timestampMs >= this.#now() - RECOVERED_REACTION_RELAY_WINDOW_MS;
            if (reactions && !relayReactions) {
                this.#deps.cache.replaceReactions(m.messageID, reactions);
            }
            if (res.isNew || res.changed) {
                this.#deps.onRecovered?.(m, res.isNew);
            }
            // After the message itself, so a recovered message reaches the app before its reactions.
            if (reactions && relayReactions && !this.#relayRecoveredReactions(m)) {
                this.#deps.cache.replaceReactions(m.messageID, reactions);
            }
            // DELIBERATELY NO advanceWatermark HERE, and none on the live path either: one message
            // proves nothing about the ids beneath it. Advancing per message would raise the
            // watermark from inside a walk that may still end `capped` or `error`, silently
            // defeating recordSweep's guarantee that only a sweep which PROVED contiguity may move
            // it. The watermark moves in exactly one place — the recordSweep call in #sweepOne, on
            // a clean outcome.
            for (const att of m.attachments ?? []) {
                if (att.mediaID && att.decryptionKey) {
                    this.#deps.prefetchMedia?.(m.messageID, att.mediaID, providerEpoch);
                }
            }
            return res;
        } catch (error) {
            this.#deps.logger.debug(`rcs-reconcile: ingest failed; ${formatSafeErrorMetadata(error)}`);
            // The surrounding sweep must retain its watermark and current page cursor. Treating a
            // rejected row as an unchanged row lets clean completion advance past data not stored.
            throw error;
        }
    }

    /**
     * One bearer-authed GET, ALWAYS bounded. 35s is just past the sidecar's own 30s `rpcTimeout`,
     * so in the normal case Go times the libgm call out first and returns the specific error
     * rather than us aborting a request that was about to explain itself.
     *
     * The body read is inside the try because the signal aborts the response stream too.
     */
    async #json(path: string, pauseSignal: AbortSignal): Promise<unknown> {
        // One retry for transient upstream failures. These are GETs — idempotent by construction —
        // and the sidecar now distinguishes "upstream hiccup" (502/503/504) from "you asked wrong"
        // (4xx), so we can retry the first class without masking a real bug. The sidecar answers
        // 401 both for a wrong bearer token and when Google rejects the session; retrying helps
        // neither.
        let lastErr: unknown;
        for (let attempt = 0; attempt <= 1; attempt++) {
            if (pauseSignal.aborted) throw new Error("RCS reconciliation paused");
            try {
                return await this.#jsonOnce(path, pauseSignal);
            } catch (error) {
                if (pauseSignal.aborted) throw error;
                lastErr = error;
                if (attempt === 1 || !isRetryableSidecarError(error)) break;
                // Small fixed pause; the failure mode we are covering is a brief reconnect
                // window, not congestion, so there is nothing to back off from.
                await abortableDelay(RETRY_PAUSE_MS, pauseSignal);
                this.#deps.logger.debug(
                    `rcs-reconcile: transient sidecar request failed; retrying once; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
        throw lastErr;
    }

    async #jsonOnce(path: string, pauseSignal: AbortSignal): Promise<unknown> {
        const url = `${this.#deps.source.baseUrl()}${path}`;
        try {
            const res = await this.#fetch(url, {
                headers: { Authorization: `Bearer ${this.#deps.source.secret}` },
                redirect: "manual",
                signal: AbortSignal.any([pauseSignal, AbortSignal.timeout(this.#timeoutMs)])
            });
            if (!res.ok) {
                cancelResponseBody(res.body);
                throw new SidecarHttpError(res.status, path);
            }
            let value: unknown;
            try {
                if (res.body === undefined) {
                    // Existing injected unit doubles predate standard Response bodies. Native
                    // production responses always take the byte-bounded branch below.
                    value = await res.json();
                } else {
                    const text = await readBoundedResponseText(res, this.#responseMaxBytes);
                    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
                }
            } catch (error) {
                const name = readErrorName(error);
                if (name === "TimeoutError" || name === "AbortError") throw error;
                // eslint-disable-next-line preserve-caught-error -- Parser/stream causes may contain private sidecar payload details.
                throw new Error(INVALID_SIDECAR_RESPONSE_MESSAGE);
            }
            return value;
        } catch (e) {
            if (pauseSignal.aborted) throw e;
            const name = readErrorName(e);
            if (name === "TimeoutError" || name === "AbortError") {
                // Our own budget expired. Treated as retryable: the sidecar's per-RPC timeout is
                // shorter than ours, so overrunning it means something transient upstream.
                throw new SidecarHttpError(504, path, `sidecar ${path} timed out after ${this.#timeoutMs}ms`);
            }
            throw e;
        }
    }
}

import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { readBoundedResponseText } from "../networking/outboundRequest";
import type { RcsSidecarConversation } from "./rcsTypes";
import { isRcsProviderEpoch, isRcsSourceId, RCS_PROVIDER_EPOCH_HEADER } from "./rcsProviderIdentity";

/**
 * The narrow slice of {@link RcsSidecarService} the sender needs — just the loopback base URL
 * and the current child's bearer (a new one for each child, and "" until that child reports its
 * port). Supplied as a getter so composition can attach the sidecar instance
 * after operation wiring without exposing its bearer or using a lexical forward reference. The
 * getter is dereferenced only at request time. `RcsSidecarService` satisfies this interface.
 */
export interface RcsSidecarSource {
    baseUrl(): string;
    readonly secret: string;
    /** Monotonic identity of the currently owned child process, when the source exposes one. */
    admissionGeneration?(): number;
}

/** The `POST /send` JSON body the sidecar answers with (status enum only — NO synchronous messageID). */
export interface RcsSendOutcome {
    /** libgm `SendMessageResponse.Status`: "SUCCESS" | "UNKNOWN" | "FAILURE_2|3|4". */
    status: string;
    /** The tmpID the sidecar used (the one we passed, or a sidecar-minted uuid) — the correlation key. */
    tmpID: string;
    /** The conversation type label ("SMS" | "RCS" | "UNKNOWN"). */
    type: string;
}

/** One media request whose payload must be prepared inside the sender's lifecycle generation. */
export interface RcsPreparedMediaSendInput {
    conversationID: string;
    text: string;
    fileName: string;
    mimeType: string;
    tmpID?: string;
    /** Pairing epoch captured by the outer mutation admission. */
    providerEpoch?: string;
    prepareDataBase64(assertCurrent: () => void, signal?: AbortSignal): Promise<string>;
    /** Runs after preparation and the lifecycle fence, immediately before transport starts. */
    beforeDispatch?(): void;
}

/** Separate barriers for staging cleanup, caller truth, and cancellation-ignoring physical work. */
export interface RcsPreparedMediaSendAttempt {
    preparation: Promise<void>;
    outcome: Promise<RcsSendOutcome>;
    physical: Promise<RcsSendOutcome>;
}

/**
 * A generation-bound permit captured when the public messaging gateway admits an RCS action.
 * The gateway rechecks this permit immediately before each physical sidecar mutation so work
 * delayed by idempotency or file staging cannot migrate onto a later phone/session generation.
 */
export interface RcsDispatchAdmission {
    assertReady(liveReady: boolean): void;
}

/** The `POST /send-reaction` JSON body the sidecar answers with. */
export interface RcsReactionOutcome {
    ok: boolean;
    success: boolean;
}

/** The sidecar's `POST /send-reaction` action verb. */
export type RcsReactionAction = "add" | "remove" | "switch";

/** The one send status the sidecar treats as accepted; anything else is a failure. */
const SEND_STATUS_SUCCESS = "SUCCESS";

/**
 * Timeout budgets for the sidecar calls. They must be GENEROUS — comfortably above the
 * sidecar's own internal retry ladder (pre-flight reconnect + reauth settle waits + 30s RPC
 * caps ≈ worst-case minutes for a text; media adds multi-minute upload legs) — because
 * aborting a still-succeeding send manufactures exactly the orphaned-success duplicate the
 * timeout exists to prevent. These fire only when the sidecar is genuinely wedged (its own
 * bounded budgets normally surface a clean error far earlier); without them a hung child
 * held the app→bbd request open until some upstream proxy gave up with an opaque 502.
 */
const SEND_TIMEOUT_MS = 5 * 60_000;
export const RCS_MEDIA_SEND_TIMEOUT_MS = 12 * 60_000;
export const RCS_MEDIA_PREPARATION_TIMEOUT_MS = 12 * 60_000;
const AUX_TIMEOUT_MS = 60_000;
const RCS_RESPONSE_MAX_BYTES = 64 * 1024;
const INVALID_RCS_RESPONSE_MESSAGE = "RCS bridge returned an invalid response body";
const DEFAULT_STOP_DRAIN_MS = 1_000;
const MAX_STOP_DRAIN_MS = 30_000;
const STOPPED_NOT_DISPATCHED = "sender_stopped_not_dispatched";
const STOPPED_OUTCOME_UNKNOWN = "sender_stopped_outcome_unknown";
const MEDIA_PREPARATION_TIMEOUT = "media_preparation_timeout";
const MEDIA_PREPARATION_TIMEOUT_MESSAGE = "RCS media preparation timed out before dispatch; delivery was not attempted";

/** Fixed labels for the only sidecar actions this class can issue. */
type RcsPostOperation = "send" | "create-conversation" | "send-media" | "send-reaction" | "mark-read" | "typing";

/** Keep untrusted response values out of logs while retaining a useful HTTP classification. */
function safeHttpStatus(status: number): string {
    return Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : "invalid";
}

function discardRcsResponse(response: Response): void {
    try {
        void response.body?.cancel().catch(() => undefined);
    } catch {
        // A late response has no authority; cancellation is best-effort and must not delay shutdown.
    }
}

/** The sidecar status field is untrusted JSON; map it onto a small reviewed diagnostic enum. */
function safeSendStatus(status: string): "unknown" | "failure_2" | "failure_3" | "failure_4" | "other" {
    switch (status) {
        case "UNKNOWN":
            return "unknown";
        case "FAILURE_2":
            return "failure_2";
        case "FAILURE_3":
            return "failure_3";
        case "FAILURE_4":
            return "failure_4";
        default:
            return "other";
    }
}

/** Runtime callers cannot smuggle an arbitrary action string into a diagnostic line. */
function safeReactionAction(action: RcsReactionAction): RcsReactionAction | "invalid" {
    return action === "add" || action === "remove" || action === "switch" ? action : "invalid";
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidRcsResponse(): RcsSendError {
    return new RcsSendError("invalid_response", INVALID_RCS_RESPONSE_MESSAGE);
}

function stoppedBeforeDispatch(): RcsSendError {
    return new RcsSendError(STOPPED_NOT_DISPATCHED, "RCS sender stopped before dispatch");
}

function stoppedAfterDispatch(): RcsSendError {
    return new RcsSendError(STOPPED_OUTCOME_UNKNOWN, "RCS sender stopped after dispatch; delivery is unconfirmed");
}

function mediaPreparationTimedOut(): RcsSendError {
    return new RcsSendError(MEDIA_PREPARATION_TIMEOUT, MEDIA_PREPARATION_TIMEOUT_MESSAGE);
}

type ClassifiedSendResponse =
    | { kind: "accepted"; outcome: RcsSendOutcome }
    | {
          kind: "rejected";
          status: "UNKNOWN" | "FAILURE_2" | "FAILURE_3" | "FAILURE_4" | "send_failed";
          diagnostic: ReturnType<typeof safeSendStatus>;
      };

function classifySendResponse(value: unknown, requestedTmpID?: string): ClassifiedSendResponse | undefined {
    if (!isJsonRecord(value) || !Object.hasOwn(value, "status") || typeof value.status !== "string") {
        return undefined;
    }
    const status = value.status;
    if (status !== SEND_STATUS_SUCCESS) {
        if (status.length === 0) return undefined;
        const knownStatus =
            status === "UNKNOWN" || status === "FAILURE_2" || status === "FAILURE_3" || status === "FAILURE_4"
                ? status
                : "send_failed";
        return { kind: "rejected", status: knownStatus, diagnostic: safeSendStatus(status) };
    }

    const responseTmpID = Object.hasOwn(value, "tmpID") ? value.tmpID : "";
    if (typeof responseTmpID !== "string") return undefined;
    const canonicalRequestTmpID = requestedTmpID && requestedTmpID.length > 0 ? requestedTmpID : undefined;
    if (canonicalRequestTmpID && responseTmpID && responseTmpID !== canonicalRequestTmpID) return undefined;
    const tmpID = canonicalRequestTmpID ?? responseTmpID;
    if (!tmpID) return undefined;

    const type = Object.hasOwn(value, "type") ? value.type : "";
    if (typeof type !== "string") return undefined;
    return { kind: "accepted", outcome: { status: SEND_STATUS_SUCCESS, tmpID, type } };
}

function classifyConversationResponse(value: unknown): RcsSidecarConversation | undefined {
    if (!isJsonRecord(value)) return undefined;
    const conversationID = value.conversationID;
    const type = value.type;
    const name = value.name;
    const participants = value.participants;
    const isGroup = value.isGroup;
    const lastMessageSnippet = value.lastMessageSnippet;
    const lastMessageTimestampMs = value.lastMessageTimestampMs;
    const unread = value.unread;
    if (!isRcsSourceId(conversationID)) return undefined;
    if (typeof type !== "string" || typeof name !== "string" || typeof lastMessageSnippet !== "string") {
        return undefined;
    }
    if (!Array.isArray(participants) || !participants.every(participant => typeof participant === "string")) {
        return undefined;
    }
    if (typeof isGroup !== "boolean" || typeof unread !== "boolean") return undefined;
    if (
        typeof lastMessageTimestampMs !== "number" ||
        !Number.isSafeInteger(lastMessageTimestampMs) ||
        lastMessageTimestampMs < 0
    ) {
        return undefined;
    }
    if (Object.hasOwn(value, "latestMessageID") && typeof value.latestMessageID !== "string") return undefined;
    if (Object.hasOwn(value, "status") && typeof value.status !== "string") return undefined;
    if (Object.hasOwn(value, "providerEpoch") && !isRcsProviderEpoch(value.providerEpoch)) return undefined;

    const conversation: RcsSidecarConversation = {
        conversationID,
        type,
        name,
        participants: [...participants],
        isGroup,
        lastMessageSnippet,
        lastMessageTimestampMs,
        unread
    };
    if (typeof value.latestMessageID === "string") conversation.latestMessageID = value.latestMessageID;
    if (typeof value.status === "string") conversation.status = value.status;
    if (isRcsProviderEpoch(value.providerEpoch)) conversation.providerEpoch = value.providerEpoch;
    return conversation;
}

function classifyReactionResponse(value: unknown): RcsReactionOutcome | undefined {
    if (!isJsonRecord(value) || typeof value.ok !== "boolean" || typeof value.success !== "boolean") {
        return undefined;
    }
    if (value.ok !== value.success) return undefined;
    return { ok: value.ok, success: value.success };
}

function hasSuccessfulAuxiliaryAck(value: unknown): boolean {
    return isJsonRecord(value) && Object.hasOwn(value, "ok") && value.ok === true;
}

const rcsSendErrorStatuses = new WeakMap<object, string>();

/**
 * A typed send failure the `send-message` op lets bubble up. `executeOperation` maps any
 * thrown Error to the standard 500 failure envelope (identical to the iMessage path, which
 * also throws `new Error(res.error)`), so the RN app's retry UI fires unchanged. The raw
 * status is carried for diagnostics: `http_<N>` (a sidecar HTTP failure), a libgm send
 * status ("FAILURE_3", "reaction_failed", …), or the transport classes minted here —
 * `timeout` (our request deadline fired), `sidecar_connection_refused` (the loopback TCP
 * connection was rejected before the sidecar accepted the request), `sidecar_unreachable` (any
 * other fetch rejection whose dispatch state is unknown), `media_preparation_timeout` (the raw
 * media loader exceeded its pre-dispatch deadline), and the two fixed sender-lifecycle classes
 * (stopped before dispatch versus stopped after dispatch with an unknown outcome).
 */
export class RcsSendError extends Error {
    readonly status: string;
    constructor(status: string, message: string) {
        super(message);
        this.name = "RcsSendError";
        this.status = status;
        rcsSendErrorStatuses.set(this, status);
    }
}

/** Read constructor-owned identity without consulting spoofable prototypes, proxy traps, or getters. */
function safeRcsSendErrorStatus(error: unknown): string | undefined {
    if ((typeof error !== "object" || error === null) && typeof error !== "function") return undefined;
    return rcsSendErrorStatuses.get(error as object);
}

/** Exact constructor-branded classification for the safe pre-dispatch media deadline. */
export function isRcsMediaPreparationTimeout(error: unknown): boolean {
    return safeRcsSendErrorStatus(error) === MEDIA_PREPARATION_TIMEOUT;
}

/** Fetch adapters may reject with any JavaScript value, including a hostile or revoked Proxy. */
function safeRejectionField(error: unknown, key: "cause" | "code" | "name"): unknown {
    if ((typeof error !== "object" || error === null) && typeof error !== "function") return undefined;
    try {
        return (error as Record<string, unknown>)[key];
    } catch {
        return undefined;
    }
}

/**
 * Derive a numeric error code for the app's `message-send-error` from a failed RCS send. An
 * HTTP-status failure (e.g. the sidecar's 502 on an ack-timeout) maps to that status so the app
 * can label it (502→"Bad Gateway", 504→"Gateway Timeout"); the transport classes map to their
 * conventional statuses (timeout→504, unreachable/preparation-timeout→503); any other failure →
 * a generic non-zero code so the bubble still shows failed + retry. Kept beside
 * {@link RcsSendError} so the immediate-ack media path and the `failed`-frame path in RcsListener
 * classify failures identically.
 */
export function rcsSendErrorCode(err: unknown): number {
    const status = safeRcsSendErrorStatus(err);
    if (status !== undefined) {
        const m = /^http_(\d+)$/.exec(status);
        if (m) {
            const httpStatus = Number(m[1]);
            if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) return httpStatus;
        }
        if (status === "timeout") return 504;
        if (
            status === "sidecar_connection_refused" ||
            status === "sidecar_unreachable" ||
            status === MEDIA_PREPARATION_TIMEOUT ||
            status === STOPPED_NOT_DISPATCHED ||
            status === STOPPED_OUTCOME_UNKNOWN
        )
            return 503;
    }
    return 1;
}

/**
 * Whether a failed send is proven safe to retry without risking a duplicate. This classifier does
 * not dispatch a retry. The safe cases are a refused loopback TCP connection, a media-preparation
 * deadline, and lifecycle rejection before fetch was invoked: none reached the sidecar. A request
 * timeout, a reset/other transport failure, a post-dispatch stop, and every HTTP response may follow
 * dispatch. In particular, the sidecar documents its HTTP 504 as "may have reached Google", so
 * those ambiguous outcomes require an explicit user retry with a new idempotency key.
 */
export function isRetryableRcsSendError(err: unknown): boolean {
    const status = safeRcsSendErrorStatus(err);
    return (
        status === "sidecar_connection_refused" ||
        status === MEDIA_PREPARATION_TIMEOUT ||
        status === STOPPED_NOT_DISPATCHED
    );
}

export interface RcsSenderDeps {
    /** Getter for the sidecar's loopback base URL + bearer (see {@link RcsSidecarSource}). */
    source: () => RcsSidecarSource;
    logger: Logger;
    /** Injectable for tests; defaults to the global `fetch`. */
    fetchImpl?: typeof fetch;
    /** Finite shutdown budget for actions admitted before sender admission closes. */
    stopDrainMs?: number;
    /** Pre-dispatch deadline for raw media loading; production defaults to twelve minutes. */
    mediaPreparationTimeoutMs?: number;
    /** Begin with admission closed until a supervising lifecycle calls start(). */
    startClosed?: boolean;
}

interface RcsSenderGeneration {
    readonly controller: AbortController;
    /** Settles when this generation is superseded, even if its raw transport ignores abort. */
    readonly retirement: Promise<void>;
    retire(): void;
    readonly physical: Set<Promise<unknown>>;
    readonly pending: Set<Promise<unknown>>;
    readonly forceLifecycleSettlement: Set<() => void>;
    /** A prior possibly dispatched request lost its response before the sidecar proved completion. */
    unpairUnsafe: boolean;
}

interface RcsDispatchState {
    fetchInvoked: boolean;
    provenNotDispatched: boolean;
    responseReceived: boolean;
    /** Settle caller authority without forgetting raw transport ownership. */
    forceOutcome(error: RcsSendError): void;
}

interface RcsOwnedAttempt<T> {
    outcome: Promise<T>;
    physical: Promise<T>;
}

interface TimedRcsResponse {
    response: Response;
    /** Reject lifecycle loss or an abort-ignoring response that crossed its request deadline. */
    assertCurrent(): void;
    /** Cancel the request deadline after the caller has finished consuming the response body. */
    complete(): void;
}

/**
 * The outbound RCS action router's sidecar client — the counterpart to {@link MessageSender}
 * for epoch-qualified `RCS;-;` chats. `actionOperations` branches on the chat-guid prefix and
 * calls this instead of the iMessage `MessageSender` (whose behavior is untouched). Every call
 * is a thin, bearer-authenticated POST onto the loopback sidecar, bounded by a per-class timeout,
 * scoped to the admitted provider epoch, and wrapped into typed {@link RcsSendError}s (see `#post`).
 *
 * Send correlation: libgm's `SendMessageResponse` carries ONLY a status enum — the real
 * server-assigned messageID is NOT returned synchronously; it arrives later on the sidecar's
 * `/events` stream as a `message` line (correlated by the tmpID we pass here). So `sendText`
 * returns that opaque tmpID to the messaging gateway, which keeps the app-facing temp guid
 * separate; the eventual `new-message` fanout (via {@link RcsListener}) reconciles the app's
 * optimistic bubble — mirroring how the iMessage AppleScript fallback path also returns no real
 * guid and relies on the socket echo.
 *
 * Prompt 9 adds media send (`/send-media`), reactions (`/send-reaction`), and REAL mark-read
 * (`/mark-read`) + typing (`/typing`) — the sidecar's start-only typing means `setTyping(false)`
 * still POSTs but the sidecar treats it as a no-op (libgm has no stop-typing wire message).
 */
export class RcsSender {
    readonly name = "rcs-sender";
    readonly #deps: RcsSenderDeps;
    readonly #fetch: typeof fetch;
    readonly #logger: Logger;
    readonly #stopDrainMs: number;
    readonly #mediaPreparationTimeoutMs: number;
    #generation: RcsSenderGeneration;
    #phase: "open" | "stopping" | "stopped";
    #admissionOpen: boolean;
    #intent = 0;
    #stopPromise: Promise<void> | null = null;
    #exactPausePromise: Promise<boolean> | null = null;

    constructor(deps: RcsSenderDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? globalThis.fetch;
        this.#logger = deps.logger.child({ component: "RcsSender" });
        const stopDrainMs = deps.stopDrainMs ?? DEFAULT_STOP_DRAIN_MS;
        if (!Number.isSafeInteger(stopDrainMs) || stopDrainMs < 1 || stopDrainMs > MAX_STOP_DRAIN_MS) {
            throw new RangeError(`stopDrainMs must be an integer from 1 through ${MAX_STOP_DRAIN_MS}`);
        }
        this.#stopDrainMs = stopDrainMs;
        const mediaPreparationTimeoutMs = deps.mediaPreparationTimeoutMs ?? RCS_MEDIA_PREPARATION_TIMEOUT_MS;
        if (
            !Number.isSafeInteger(mediaPreparationTimeoutMs) ||
            mediaPreparationTimeoutMs < 1 ||
            mediaPreparationTimeoutMs > RCS_MEDIA_PREPARATION_TIMEOUT_MS
        ) {
            throw new RangeError(
                `mediaPreparationTimeoutMs must be an integer from 1 through ${RCS_MEDIA_PREPARATION_TIMEOUT_MS}`
            );
        }
        this.#mediaPreparationTimeoutMs = mediaPreparationTimeoutMs;
        this.#generation = this.#newGeneration();
        this.#phase = deps.startClosed ? "stopped" : "open";
        this.#admissionOpen = !deps.startClosed;
    }

    /** Capture the exact sender generation that authorized an outer gateway admission. */
    captureAdmission(): RcsDispatchAdmission | undefined {
        const generation = this.#generation;
        if (!this.#admissionOpen || !this.#owns(generation)) return undefined;
        let sourceGeneration: number | undefined;
        try {
            const source = this.#deps.source();
            sourceGeneration = source.admissionGeneration?.();
        } catch {
            return undefined;
        }
        if (sourceGeneration !== undefined && (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0)) {
            return undefined;
        }
        return {
            assertReady: liveReady => {
                if (!liveReady || !this.#admissionOpen) throw stoppedBeforeDispatch();
                this.#assertBeforeDispatch(generation);
                if (sourceGeneration !== undefined) {
                    try {
                        if (this.#deps.source().admissionGeneration?.() !== sourceGeneration) {
                            throw stoppedBeforeDispatch();
                        }
                    } catch {
                        throw stoppedBeforeDispatch();
                    }
                }
            }
        };
    }

    start(): Promise<void> {
        // A live unpair pause deliberately keeps the lifecycle phase open. Only its dedicated
        // resume may reopen admission; a redundant supervisor start must not cancel that intent.
        if (this.#phase === "open") return Promise.resolve();
        const intent = ++this.#intent;
        return this.#startAfterStop(intent);
    }

    stop(): Promise<void> {
        this.#intent += 1;
        this.#admissionOpen = false;
        if (this.#stopPromise) return this.#stopPromise;

        const generation = this.#generation;
        this.#phase = "stopping";
        const stopping = Promise.resolve().then(() => this.#drainGeneration(generation));
        this.#stopPromise = stopping;
        void stopping.then(
            () => this.#finishStop(generation),
            () => this.#finishStop(generation)
        );
        generation.controller.abort();
        generation.retire();
        return stopping;
    }

    /**
     * Close local admission without aborting work already dispatched, then exactly await the old
     * generation's raw Node transport promises. `false` means an earlier possibly dispatched request
     * lost its response before the sidecar could prove completion; destructive unpair must remain
     * fail-closed until the supervised sender/sidecar lifecycle performs a full stop and restart.
     */
    pauseAndDrain(): Promise<boolean> {
        if (this.#exactPausePromise) return this.#exactPausePromise;
        const generation = this.#generation;
        this.#admissionOpen = false;
        const pausing = Promise.resolve().then(async () => {
            const drained = await Promise.race([
                Promise.allSettled([...generation.physical]).then(() => true),
                generation.retirement.then(() => false)
            ]);
            if (!drained) return false;
            return (
                this.#phase === "open" &&
                this.#generation === generation &&
                !generation.controller.signal.aborted &&
                !generation.unpairUnsafe
            );
        });
        this.#exactPausePromise = pausing;
        void pausing.then(
            () => {
                if (this.#exactPausePromise === pausing) this.#exactPausePromise = null;
            },
            () => {
                if (this.#exactPausePromise === pausing) this.#exactPausePromise = null;
            }
        );
        return pausing;
    }

    /** Resume only a completed live-unpair pause; lifecycle start remains a clean restart boundary. */
    resumeAfterPause(): Promise<void> {
        return this.#resumeAfterPause(true);
    }

    /**
     * Reopen after the sidecar process was replaced and its phone identity was freshly verified.
     * The dead child's ambiguous-dispatch marker cannot represent live local work in this new run;
     * its delivery uncertainty remains owned separately by the send's idempotency outcome. Retire
     * the old generation immediately: a fetch implementation may ignore cancellation forever, but
     * a request already bound to the dead child cannot migrate onto the verified replacement.
     */
    resumeAfterVerifiedReplacement(): Promise<void> {
        if (this.#phase !== "open" || this.#admissionOpen) return Promise.resolve();

        this.#intent += 1;
        const retired = this.#generation;
        // Detach an exact live-pause waiter before aborting. Its identity-guarded cleanup may still
        // run if the raw transport eventually settles, but it cannot close or replace this generation.
        this.#exactPausePromise = null;
        retired.controller.abort();
        for (const settle of [...retired.forceLifecycleSettlement]) settle();
        retired.retire();
        this.#generation = this.#newGeneration();
        this.#admissionOpen = true;
        return Promise.resolve();
    }

    #resumeAfterPause(preserveUnpairUnsafe: boolean): Promise<void> {
        // Cleanup may unwind while a lifecycle stop/start already owns the sender. A resume that
        // cannot act must not supersede that newer lifecycle intent.
        if (this.#phase !== "open" || this.#admissionOpen) return Promise.resolve();
        const intent = ++this.#intent;
        const resume = (): void => {
            if (this.#intent !== intent || this.#phase !== "open" || this.#admissionOpen) return;
            const unpairUnsafe = preserveUnpairUnsafe && this.#generation.unpairUnsafe;
            this.#generation = this.#newGeneration(unpairUnsafe);
            this.#admissionOpen = true;
        };
        const exactPause = this.#exactPausePromise;
        if (exactPause) {
            return exactPause.then(resume, resume);
        }
        resume();
        return Promise.resolve();
    }

    #newGeneration(unpairUnsafe = false): RcsSenderGeneration {
        let retired = false;
        let resolveRetirement!: () => void;
        const retirement = new Promise<void>(resolve => {
            resolveRetirement = resolve;
        });
        return {
            controller: new AbortController(),
            retirement,
            retire: () => {
                if (retired) return;
                retired = true;
                resolveRetirement();
            },
            physical: new Set(),
            pending: new Set(),
            forceLifecycleSettlement: new Set(),
            unpairUnsafe
        };
    }

    #owns(generation: RcsSenderGeneration): boolean {
        return this.#generation === generation && !generation.controller.signal.aborted;
    }

    #assertBeforeDispatch(generation: RcsSenderGeneration): void {
        if (!this.#owns(generation)) throw stoppedBeforeDispatch();
    }

    #assertAfterDispatch(generation: RcsSenderGeneration, response?: Response): void {
        if (this.#owns(generation)) return;
        if (response) discardRcsResponse(response);
        throw stoppedAfterDispatch();
    }

    #lifecycleError(dispatch: RcsDispatchState): RcsSendError {
        return !dispatch.fetchInvoked || dispatch.provenNotDispatched
            ? stoppedBeforeDispatch()
            : stoppedAfterDispatch();
    }

    #runOwned<T>(work: (generation: RcsSenderGeneration, dispatch: RcsDispatchState) => Promise<T>): Promise<T> {
        return this.#runOwnedAttempt(work).outcome;
    }

    #runOwnedAttempt<T>(
        work: (generation: RcsSenderGeneration, dispatch: RcsDispatchState) => Promise<T>,
        onAdmissionRejected?: (error: RcsSendError) => void
    ): RcsOwnedAttempt<T> {
        const generation = this.#generation;
        if (!this.#admissionOpen || !this.#owns(generation)) {
            const error = stoppedBeforeDispatch();
            onAdmissionRejected?.(error);
            const rejected = Promise.reject<T>(error);
            // Both barriers share the same already-observed rejection when no generation was joined.
            void rejected.catch(() => undefined);
            return { outcome: rejected, physical: rejected };
        }
        let forceOutcome!: (error: RcsSendError) => void;
        const forced = new Promise<never>((_resolve, reject) => {
            forceOutcome = reject;
        });
        const dispatch: RcsDispatchState = {
            fetchInvoked: false,
            provenNotDispatched: false,
            responseReceived: false,
            forceOutcome
        };
        const physical = Promise.resolve().then(() => work(generation, dispatch));
        const forceLifecycleSettlement = (): void => forceOutcome(this.#lifecycleError(dispatch));
        const operation = Promise.race([physical, forced]);
        generation.physical.add(physical);
        generation.pending.add(operation);
        generation.forceLifecycleSettlement.add(forceLifecycleSettlement);
        void physical.then(
            () => generation.physical.delete(physical),
            () => {
                if (dispatch.fetchInvoked && !dispatch.provenNotDispatched && !dispatch.responseReceived) {
                    generation.unpairUnsafe = true;
                }
                generation.physical.delete(physical);
            }
        );
        void operation.then(
            () => {
                generation.pending.delete(operation);
                generation.forceLifecycleSettlement.delete(forceLifecycleSettlement);
            },
            () => {
                generation.pending.delete(operation);
                generation.forceLifecycleSettlement.delete(forceLifecycleSettlement);
            }
        );
        return { outcome: operation, physical };
    }

    #startIfCurrent(intent: number): void {
        if (this.#intent !== intent || this.#phase !== "stopped") return;
        this.#generation = this.#newGeneration();
        this.#phase = "open";
        this.#admissionOpen = true;
        this.#stopPromise = null;
        // A cancellation-ignoring old physical promise may keep a live-pause barrier pending after
        // finite stop. The full lifecycle restart owns a fresh generation and must detach that stale
        // barrier; its identity-guarded cleanup cannot erase a later generation's pause.
        this.#exactPausePromise = null;
    }

    async #startAfterStop(intent: number): Promise<void> {
        if (this.#intent !== intent) return;
        const stopping = this.#phase === "stopping" ? this.#stopPromise : null;
        if (stopping) {
            await stopping.then(
                () => undefined,
                () => undefined
            );
        }
        this.#startIfCurrent(intent);
    }

    #finishStop(generation: RcsSenderGeneration): void {
        if (this.#generation === generation && this.#phase === "stopping") this.#phase = "stopped";
    }

    async #drainGeneration(generation: RcsSenderGeneration): Promise<void> {
        const physical = [...generation.physical];
        const logical = [...generation.pending];
        if (physical.length === 0 && logical.length === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const drained =
            physical.length === 0
                ? true
                : await Promise.race([
                      Promise.allSettled(physical).then(() => true),
                      new Promise<false>(resolve => {
                          timer = setTimeout(() => resolve(false), this.#stopDrainMs);
                      })
                  ]);
        if (timer) clearTimeout(timer);
        if (!drained) {
            for (const settle of [...generation.forceLifecycleSettlement]) settle();
        }
        await Promise.allSettled(logical);
        if (!drained) {
            try {
                this.#logger.warn("rcs sender stop drain expired; outcome=incomplete");
            } catch {
                // A broken logger cannot change the fixed incomplete-shutdown result.
            }
            throw new Error("RCS sender shutdown did not complete");
        }
    }

    /**
     * One bearer-authenticated POST to the sidecar, bounded by `timeoutMs`. `fetch` REJECTS
     * (never resolves) on transport failures — ECONNREFUSED while the supervisor restarts the
     * child, a severed socket, or our abort firing — and untyped those surfaced as a bare
     * "fetch failed" TypeError, which `rcsSendErrorCode` could only map to the generic `1`.
     * Wrapping them as typed `RcsSendError`s lets every
     * consumer (op error envelope, async `message-send-error` code, the retryable classifier)
     * tell a bridge-side transport failure from a Google rejection.
     */
    async #post(
        generation: RcsSenderGeneration,
        dispatch: RcsDispatchState,
        path: string,
        body: unknown,
        timeoutMs: number,
        operation: RcsPostOperation,
        providerEpoch?: string
    ): Promise<TimedRcsResponse> {
        this.#assertBeforeDispatch(generation);
        let url: string;
        let authorization: string;
        let serializedBody: string;
        try {
            const src = this.#deps.source();
            url = `${src.baseUrl()}${path}`;
            authorization = `Bearer ${src.secret}`;
            serializedBody = JSON.stringify(body);
        } catch (error) {
            if (!this.#owns(generation)) throw stoppedBeforeDispatch();
            throw error;
        }
        this.#assertBeforeDispatch(generation);

        const controller = new AbortController();
        let timeoutFired = false;
        let timeoutReported = false;
        const reportTimeout = (error?: unknown): void => {
            if (timeoutReported) return;
            timeoutReported = true;
            try {
                const detail = error === undefined ? "error=deadline_expired" : formatSafeErrorMetadata(error);
                this.#logger.warn(
                    `rcs sender transport timeout; operation=${operation} timeout_ms=${timeoutMs}; ${detail}`
                );
            } catch {
                // Diagnostics cannot delay or replace deadline settlement and cancellation.
            }
        };
        const timeout = setTimeout(() => {
            timeoutFired = true;
            dispatch.forceOutcome(new RcsSendError("timeout", `RCS ${operation} timed out waiting for the bridge`));
            try {
                controller.abort();
            } catch {
                // Logical deadline authority has already settled; cancellation remains best-effort.
            }
            reportTimeout();
        }, timeoutMs);
        // A completed request must not keep a short-lived process alive while its otherwise useful
        // body-consumption deadline waits for up to twelve minutes.
        timeout.unref?.();
        try {
            const signal = AbortSignal.any([controller.signal, generation.controller.signal]);
            this.#assertBeforeDispatch(generation);
            dispatch.fetchInvoked = true;
            const response = await this.#fetch(url, {
                method: "POST",
                headers: {
                    Authorization: authorization,
                    "Content-Type": "application/json",
                    ...(isRcsProviderEpoch(providerEpoch) ? { [RCS_PROVIDER_EPOCH_HEADER]: providerEpoch } : {})
                },
                body: serializedBody,
                signal,
                redirect: "manual"
            });
            // Sidecar handlers write response headers only after their mutation method returns.
            // From this point, a later body/lifecycle failure is not an unadmitted-request race;
            // the sidecar mutation gate still retains any timed-out libgm child work.
            dispatch.responseReceived = true;
            this.#assertAfterDispatch(generation, response);
            let completed = false;
            const pending: TimedRcsResponse = {
                response,
                assertCurrent: () => {
                    this.#assertAfterDispatch(generation, response);
                    if (!timeoutFired) return;
                    discardRcsResponse(response);
                    reportTimeout();
                    this.#assertAfterDispatch(generation, response);
                    throw new RcsSendError("timeout", `RCS ${operation} timed out waiting for the bridge`);
                },
                complete: () => {
                    if (completed) return;
                    completed = true;
                    clearTimeout(timeout);
                }
            };
            pending.assertCurrent();
            return pending;
        } catch (e) {
            clearTimeout(timeout);
            const rcsStatus = safeRcsSendErrorStatus(e);
            if (rcsStatus !== undefined) {
                if (rcsStatus === "sidecar_connection_refused" || rcsStatus === STOPPED_NOT_DISPATCHED) {
                    dispatch.provenNotDispatched = true;
                }
                throw e;
            }
            const directCode = safeRejectionField(e, "code");
            const causeCode = safeRejectionField(safeRejectionField(e, "cause"), "code");
            if (directCode === "ECONNREFUSED" || causeCode === "ECONNREFUSED") {
                dispatch.provenNotDispatched = true;
                if (this.#owns(generation)) {
                    try {
                        this.#logger.warn(
                            `rcs sender transport failed; operation=${operation} transport=connection_refused; ${formatSafeErrorMetadata(
                                e
                            )}`
                        );
                    } catch {
                        // Diagnostics cannot replace the reviewed transport classification.
                    }
                }
                throw new RcsSendError("sidecar_connection_refused", "RCS bridge refused the connection (restarting?)");
            }
            if (!this.#owns(generation)) throw this.#lifecycleError(dispatch);
            const name = safeRejectionField(e, "name");
            if (timeoutFired || name === "TimeoutError" || name === "AbortError") {
                reportTimeout(e);
                this.#assertAfterDispatch(generation);
                throw new RcsSendError("timeout", `RCS ${operation} timed out waiting for the bridge`);
            }
            try {
                this.#logger.warn(
                    `rcs sender transport failed; operation=${operation} transport=unreachable; ${formatSafeErrorMetadata(
                        e
                    )}`
                );
            } catch {
                // Diagnostics cannot replace the reviewed transport classification.
            }
            this.#assertAfterDispatch(generation);
            throw new RcsSendError("sidecar_unreachable", "RCS bridge is unreachable (restarting?)");
        }
    }

    async #readJsonOwned(pending: TimedRcsResponse): Promise<unknown> {
        let value: unknown;
        try {
            value = await readSidecarJson(pending.response);
        } catch (error) {
            pending.assertCurrent();
            throw error;
        }
        pending.assertCurrent();
        return value;
    }

    async #readErrorOwned(pending: TimedRcsResponse): Promise<string> {
        const detail = await safeErrText(pending.response);
        pending.assertCurrent();
        return detail;
    }

    /**
     * Send a plain text to an RCS/SMS conversation via the sidecar's `POST /send`. The
     * opaque `tmpID` is passed through so the async `message` event can be correlated back. libgm
     * auto-handles the RCS→SMS fallback transparently and still reports `SUCCESS`, so we do NOT
     * force-fail on the send-mode — only a non-SUCCESS status (or an HTTP/transport error) throws.
     */
    sendText(conversationID: string, text: string, tmpID?: string, providerEpoch?: string): Promise<RcsSendOutcome> {
        return this.#runOwned(async (generation, dispatch) => {
            this.#assertBeforeDispatch(generation);
            this.#logger.debug(`rcs sender request started; operation=send-text text_chars=${text.length}`);
            const pending = await this.#post(
                generation,
                dispatch,
                "/send",
                { conversationID, text, tmpID },
                SEND_TIMEOUT_MS,
                "send",
                providerEpoch
            );
            const res = pending.response;
            try {
                pending.assertCurrent();
                if (!res.ok) {
                    const detail = await this.#readErrorOwned(pending);
                    this.#logger.warn(
                        `rcs sender request failed; operation=send-text http_status=${safeHttpStatus(res.status)}`
                    );
                    pending.assertCurrent();
                    throw new RcsSendError(
                        "http_" + String(res.status),
                        `RCS send failed (HTTP ${res.status})${detail}`
                    );
                }
                const classified = classifySendResponse(await this.#readJsonOwned(pending), tmpID);
                if (!classified) throw invalidRcsResponse();
                if (classified.kind === "rejected") {
                    this.#logger.warn(
                        `rcs sender request rejected; operation=send-text result_status=${classified.diagnostic}`
                    );
                    pending.assertCurrent();
                    throw new RcsSendError(
                        classified.status,
                        `RCS send was not accepted by Google Messages (status: ${classified.diagnostic})`
                    );
                }
                return classified.outcome;
            } finally {
                pending.complete();
            }
        });
    }

    /**
     * Find (or create) the 1:1 conversation for an address via the sidecar's
     * `POST /conversations`. Used by `new-chat` so the app can START an RCS conversation, not
     * just reply. Returns the normalized conversation (the caller caches it + mints the guid).
     */
    getOrCreateConversation(address: string, providerEpoch?: string): Promise<RcsSidecarConversation> {
        return this.#runOwned(async (generation, dispatch) => {
            this.#assertBeforeDispatch(generation);
            this.#logger.debug(
                `rcs sender request started; operation=create-conversation address_chars=${address.length}`
            );
            const pending = await this.#post(
                generation,
                dispatch,
                "/conversations",
                { address },
                SEND_TIMEOUT_MS,
                "create-conversation",
                providerEpoch
            );
            const res = pending.response;
            try {
                pending.assertCurrent();
                if (!res.ok) {
                    const detail = await this.#readErrorOwned(pending);
                    this.#logger.warn(
                        `rcs sender request failed; operation=create-conversation http_status=${safeHttpStatus(res.status)}`
                    );
                    pending.assertCurrent();
                    throw new RcsSendError(
                        "http_" + String(res.status),
                        `RCS create-conversation failed (HTTP ${res.status})${detail}`
                    );
                }
                const conversation = classifyConversationResponse(await this.#readJsonOwned(pending));
                if (!conversation) throw invalidRcsResponse();
                return conversation;
            } finally {
                pending.complete();
            }
        });
    }

    /**
     * Send a media attachment (optionally with a caption) via the sidecar's `POST /send-media`.
     * The sidecar uploads the bytes (client-side AES-GCM) then sends them. Same async-correlation
     * contract as {@link sendText}: no synchronous messageID — the real id lands later on `/events`.
     */
    sendMedia(
        conversationID: string,
        text: string,
        fileName: string,
        mimeType: string,
        dataBase64: string,
        tmpID?: string,
        providerEpoch?: string
    ): Promise<RcsSendOutcome> {
        return this.#runOwned((generation, dispatch) =>
            this.#sendMediaOwned(
                generation,
                dispatch,
                conversationID,
                text,
                fileName,
                mimeType,
                dataBase64,
                tmpID,
                providerEpoch
            )
        );
    }

    /**
     * Capture sender ownership before a staged payload is read. `preparation` is deliberately
     * separate from the forceable caller outcome so the staging owner can wait until the raw loader
     * has stopped touching its source. The generation owns a bounded mutation barrier so lifecycle
     * drain cannot hang on a cancellation-ignoring loader; returned `physical` composes that barrier
     * with truthful raw preparation so shared media capacity is not released prematurely.
     */
    sendPreparedMedia(input: RcsPreparedMediaSendInput): RcsPreparedMediaSendAttempt {
        let resolvePreparation!: () => void;
        let rejectPreparation!: (error: unknown) => void;
        const preparation = new Promise<void>((resolve, reject) => {
            resolvePreparation = resolve;
            rejectPreparation = reject;
        });
        // The gateway observes this barrier, but contain a contract-violating ignored attempt too.
        void preparation.catch(() => undefined);

        const attempt = this.#runOwnedAttempt(async (generation, dispatch) => {
            let dataBase64!: string;
            let rawPreparation: Promise<string> | undefined;
            let preparationDetached = false;
            const deadlineController = new AbortController();
            const timeoutError = mediaPreparationTimedOut();
            let deadlineExpired = false;
            let interruptionSettled = false;
            let resolveInterruption!: (result: { kind: "deadline" } | { kind: "lifecycle" }) => void;
            const interruption = new Promise<{ kind: "deadline" } | { kind: "lifecycle" }>(resolve => {
                resolveInterruption = resolve;
            });
            const interrupt = (result: { kind: "deadline" } | { kind: "lifecycle" }): void => {
                if (interruptionSettled) return;
                interruptionSettled = true;
                resolveInterruption(result);
            };
            const onLifecycleAbort = (): void => interrupt({ kind: "lifecycle" });
            const preparationSignal = AbortSignal.any([generation.controller.signal, deadlineController.signal]);
            generation.controller.signal.addEventListener("abort", onLifecycleAbort, { once: true });
            const timeout = setTimeout(() => {
                deadlineExpired = true;
                // Establish the fixed logical result before best-effort cancellation can make an
                // abort-aware loader reject with its own environment-specific error.
                interrupt({ kind: "deadline" });
                try {
                    deadlineController.abort(timeoutError);
                } catch {
                    // The deadline already revoked dispatch authority; cancellation is advisory.
                }
            }, this.#mediaPreparationTimeoutMs);
            timeout.unref?.();

            const assertPreparationCurrent = (): void => {
                // Preserve lifecycle ownership precedence when both authorities are stale.
                this.#assertBeforeDispatch(generation);
                if (deadlineExpired) throw timeoutError;
            };
            const settlePreparationAfterRaw = (failure: unknown): void => {
                const raw = rawPreparation;
                if (!raw) {
                    rejectPreparation(failure);
                    return;
                }
                // This is intentionally not the logical deadline. Staging cleanup must remain
                // blocked until a cancellation-ignoring loader physically releases its source.
                void raw.then(
                    () => rejectPreparation(failure),
                    () => rejectPreparation(failure)
                );
            };

            try {
                assertPreparationCurrent();
                rawPreparation = Promise.resolve().then(() => {
                    assertPreparationCurrent();
                    return input.prepareDataBase64(assertPreparationCurrent, preparationSignal);
                });
                const winner = await Promise.race([
                    rawPreparation.then(
                        prepared => ({ kind: "prepared" as const, dataBase64: prepared }),
                        error => ({ kind: "failed" as const, error })
                    ),
                    interruption
                ]);
                if (winner.kind === "deadline" || winner.kind === "lifecycle") {
                    const failure =
                        winner.kind === "deadline" && this.#owns(generation)
                            ? timeoutError
                            : this.#lifecycleError(dispatch);
                    preparationDetached = true;
                    settlePreparationAfterRaw(failure);
                    throw failure;
                }
                if (winner.kind === "failed") throw winner.error;

                assertPreparationCurrent();
                input.beforeDispatch?.();
                dataBase64 = winner.dataBase64;
            } catch (error) {
                if (preparationDetached) throw error;
                const failure = this.#owns(generation) ? error : this.#lifecycleError(dispatch);
                rejectPreparation(failure);
                throw failure;
            } finally {
                clearTimeout(timeout);
                generation.controller.signal.removeEventListener("abort", onLifecycleAbort);
            }

            // Promise reactions cannot interleave before #sendMediaOwned enters its own final
            // pre-dispatch fence, so a successful barrier means staged bytes may be unlinked.
            resolvePreparation();
            return this.#sendMediaOwned(
                generation,
                dispatch,
                input.conversationID,
                input.text,
                input.fileName,
                input.mimeType,
                dataBase64,
                input.tmpID,
                input.providerEpoch
            );
        }, rejectPreparation);
        const physical = Promise.allSettled([preparation, attempt.physical]).then(([, mutation]) => {
            if (mutation.status === "fulfilled") return mutation.value;
            throw mutation.reason;
        });
        // The gateway observes this composite, but contain a contract-violating ignored attempt too.
        void physical.catch(() => undefined);
        return { preparation, outcome: attempt.outcome, physical };
    }

    async #sendMediaOwned(
        generation: RcsSenderGeneration,
        dispatch: RcsDispatchState,
        conversationID: string,
        text: string,
        fileName: string,
        mimeType: string,
        dataBase64: string,
        tmpID?: string,
        providerEpoch?: string
    ): Promise<RcsSendOutcome> {
        this.#assertBeforeDispatch(generation);
        this.#logger.debug(
            `rcs sender request started; operation=send-media caption_chars=${text.length} filename_chars=${fileName.length} media_base64_chars=${dataBase64.length}`
        );
        const pending = await this.#post(
            generation,
            dispatch,
            "/send-media",
            { conversationID, text, fileName, mimeType, dataBase64, tmpID },
            RCS_MEDIA_SEND_TIMEOUT_MS,
            "send-media",
            providerEpoch
        );
        const res = pending.response;
        try {
            pending.assertCurrent();
            if (!res.ok) {
                const detail = await this.#readErrorOwned(pending);
                this.#logger.warn(
                    `rcs sender request failed; operation=send-media http_status=${safeHttpStatus(res.status)}`
                );
                pending.assertCurrent();
                throw new RcsSendError(
                    "http_" + String(res.status),
                    `RCS send-media failed (HTTP ${res.status})${detail}`
                );
            }
            const classified = classifySendResponse(await this.#readJsonOwned(pending), tmpID);
            if (!classified) throw invalidRcsResponse();
            if (classified.kind === "rejected") {
                this.#logger.warn(
                    `rcs sender request rejected; operation=send-media result_status=${classified.diagnostic}`
                );
                pending.assertCurrent();
                throw new RcsSendError(
                    classified.status,
                    `RCS send-media was not accepted by Google Messages (status: ${classified.diagnostic})`
                );
            }
            return classified.outcome;
        } finally {
            pending.complete();
        }
    }

    /**
     * Add/remove/switch an emoji reaction on a message via the sidecar's `POST /send-reaction`.
     * `messageID` is the decoded sidecar message id from the qualified public guid; `emoji`
     * is the already-mapped glyph (see {@link resolveOutboundReaction}). A non-`success` result or
     * an HTTP/transport error throws so the op maps it to the standard failure envelope.
     */
    sendReaction(
        conversationID: string,
        messageID: string,
        emoji: string,
        action: RcsReactionAction,
        providerEpoch?: string
    ): Promise<RcsReactionOutcome> {
        return this.#runOwned(async (generation, dispatch) => {
            this.#assertBeforeDispatch(generation);
            this.#logger.debug(
                `rcs sender request started; operation=send-reaction action=${safeReactionAction(action)} emoji_chars=${
                    emoji.length
                }`
            );
            const pending = await this.#post(
                generation,
                dispatch,
                "/send-reaction",
                { conversationID, messageID, emoji, action },
                SEND_TIMEOUT_MS,
                "send-reaction",
                providerEpoch
            );
            const res = pending.response;
            try {
                pending.assertCurrent();
                if (!res.ok) {
                    const detail = await this.#readErrorOwned(pending);
                    this.#logger.warn(
                        `rcs sender request failed; operation=send-reaction http_status=${safeHttpStatus(res.status)}`
                    );
                    pending.assertCurrent();
                    throw new RcsSendError(
                        "http_" + String(res.status),
                        `RCS send-reaction failed (HTTP ${res.status})${detail}`
                    );
                }
                const body = classifyReactionResponse(await this.#readJsonOwned(pending));
                if (!body) throw invalidRcsResponse();
                const success = body.success === true;
                if (!success) {
                    this.#logger.warn("rcs sender request rejected; operation=send-reaction result_status=rejected");
                    pending.assertCurrent();
                    throw new RcsSendError("reaction_failed", "RCS reaction was not accepted by Google Messages");
                }
                return { ok: body.ok === true, success };
            } finally {
                pending.complete();
            }
        });
    }

    /**
     * Mark a conversation read via the sidecar's `POST /mark-read`. `messageID` is optional — the
     * sidecar defaults to the conversation's latest message when omitted (which is what the app's
     * `mark-chat-read` op wants). A non-2xx response throws (mapped to the failure envelope).
     */
    markRead(conversationID: string, messageID?: string, providerEpoch?: string): Promise<void> {
        return this.#runOwned(async (generation, dispatch) => {
            this.#assertBeforeDispatch(generation);
            this.#logger.debug(
                `rcs sender request started; operation=mark-read message_target=${messageID ? "explicit" : "latest"}`
            );
            const pending = await this.#post(
                generation,
                dispatch,
                "/mark-read",
                messageID ? { conversationID, messageID } : { conversationID },
                AUX_TIMEOUT_MS,
                "mark-read",
                providerEpoch
            );
            const res = pending.response;
            try {
                pending.assertCurrent();
                if (!res.ok) {
                    const detail = await this.#readErrorOwned(pending);
                    this.#logger.warn(
                        `rcs sender request failed; operation=mark-read http_status=${safeHttpStatus(res.status)}`
                    );
                    pending.assertCurrent();
                    throw new RcsSendError(
                        "http_" + String(res.status),
                        `RCS mark-read failed (HTTP ${res.status})${detail}`
                    );
                }
                if (!hasSuccessfulAuxiliaryAck(await this.#readJsonOwned(pending))) {
                    throw invalidRcsResponse();
                }
            } finally {
                pending.complete();
            }
        });
    }

    /**
     * Start/stop the typing indicator via the sidecar's `POST /typing`. NOTE: the sidecar is
     * START-ONLY — `typing:false` is accepted but a no-op there (libgm has no stop-typing wire
     * message; the recipient's indicator simply times out). We still POST `false` so the op stays
     * a single uniform path; the sidecar drops it. A non-2xx response throws.
     */
    setTyping(conversationID: string, on: boolean, providerEpoch?: string): Promise<void> {
        return this.#runOwned(async (generation, dispatch) => {
            this.#assertBeforeDispatch(generation);
            this.#logger.debug(`rcs sender request started; operation=typing state=${on ? "start" : "stop"}`);
            const pending = await this.#post(
                generation,
                dispatch,
                "/typing",
                { conversationID, typing: on },
                AUX_TIMEOUT_MS,
                "typing",
                providerEpoch
            );
            const res = pending.response;
            try {
                pending.assertCurrent();
                if (!res.ok) {
                    const detail = await this.#readErrorOwned(pending);
                    this.#logger.warn(
                        `rcs sender request failed; operation=typing http_status=${safeHttpStatus(res.status)}`
                    );
                    pending.assertCurrent();
                    throw new RcsSendError(
                        "http_" + String(res.status),
                        `RCS typing failed (HTTP ${res.status})${detail}`
                    );
                }
                if (!hasSuccessfulAuxiliaryAck(await this.#readJsonOwned(pending))) {
                    throw invalidRcsResponse();
                }
            } finally {
                pending.complete();
            }
        });
    }
}

async function readSidecarResponseText(res: Response): Promise<string> {
    try {
        return await readBoundedResponseText(res, RCS_RESPONSE_MAX_BYTES);
    } catch {
        throw invalidRcsResponse();
    }
}

async function readSidecarJson(res: Response): Promise<unknown> {
    const text = await readSidecarResponseText(res);
    try {
        // `Response.json()` strips a leading UTF-8 BOM through Fetch's text decoder.
        return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
    } catch {
        throw invalidRcsResponse();
    }
}

/** Best-effort read of the sidecar's `{ "error": "..." }` body for a failure message; never throws. */
async function safeErrText(res: Response): Promise<string> {
    try {
        const body = (await readSidecarJson(res)) as { error?: unknown };
        return typeof body.error === "string" && body.error.length > 0 ? `: ${body.error}` : "";
    } catch {
        return "";
    }
}

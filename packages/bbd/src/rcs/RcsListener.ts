import { types as utilTypes } from "node:util";
import type { Logger } from "../core/logger";
import type { HealthStatus, Service } from "../core/lifecycle";
import { EventBus } from "../core/bus";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { RcsCacheStore } from "./RcsCacheStore";
import type {
    CachedRcsSidecarMessage,
    RcsSidecarConversation,
    RcsSidecarMessage,
    RcsSidecarReaction
} from "./rcsTypes";
import {
    exactRcsAttemptCorrelation,
    parseRcsAttemptCorrelation,
    type RcsAttemptCorrelation
} from "./rcsAttemptCorrelation";
import type { ChatV1 } from "@bluebubbles/protocol";
import { classifyRcsSidecarMessageCore, classifyRcsSidecarReactionSnapshot } from "./rcsMessageClassification";
import { classifyRcsSidecarConversation } from "./rcsConversationClassification";
import {
    mapRcsConversationToChat,
    mapRcsMessageToMessageV1,
    rcsChatGuid,
    rcsMessageGuid,
    rcsHandle
} from "./rcsMapping";
import { diffReactions, inboundRcsReaction } from "./rcsReactions";
import { isRcsProviderEpoch, isRcsSourceId } from "./rcsProviderIdentity";
import { isHiddenRcsNotice } from "./rcsHiddenNotices";

/** The subset of {@link RcsSidecarService} the listener needs (narrow, so it's fakeable in tests). */
export interface RcsEventSource {
    baseUrl(): string;
    readonly secret: string;
    isRunning(): boolean;
}

/** The domain event name RCS bridge-health alerts are relayed under (Prompt 4 behavior). */
export const RCS_ALERT_EVENT = "rcs-alert";

/**
 * Sidecar `alertType`s that mean the bridge is DOWN / needs attention — the ones that fire the
 * one-shot "bridge down" push (Prompt 10). `GAIA_LOGGED_OUT` is the auth-expired reauth trigger;
 * the rest are phone-offline / browser-inactive / fatal-listen. Everything else (recovery, unknown)
 * does not push.
 */
const DOWN_ALERTS: ReadonlySet<string> = new Set<string>([
    "GAIA_LOGGED_OUT",
    "PHONE_NOT_RESPONDING",
    "BROWSER_INACTIVE",
    "BROWSER_INACTIVE_FROM_TIMEOUT",
    "BROWSER_INACTIVE_FROM_INACTIVITY",
    "LISTEN_FATAL_ERROR"
]);

/** Recovery `alertType`s — seeing one clears the down-alert dedup so a later drop re-notifies. */
const RECOVERY_ALERTS: ReadonlySet<string> = new Set<string>(["PHONE_RESPONDING_AGAIN", "BROWSER_ACTIVE"]);

/** Human-readable push copy per down-alert (data-only push; the app renders title/body). */
function describeBridgeDown(alertType: string): { title: string; body: string } {
    if (alertType === "PHONE_NOT_RESPONDING") {
        return {
            title: "RCS bridge: phone offline",
            body: "Your phone stopped responding — check its connection and charge."
        };
    }
    // GAIA_LOGGED_OUT / BROWSER_INACTIVE* / LISTEN_FATAL_ERROR all need a cookie refresh on the dashboard.
    return {
        title: "RCS bridge disconnected",
        body: "Re-authenticate on the server dashboard to keep receiving RCS messages."
    };
}

/** How many most-recent messages we backfill per conversation on connect (bounded; see #drainBackfillQueue). */
const BACKFILL_MSGS_PER_CONV = 200;
/** Page size for the backfill's `GET /conversations/:id/messages?count=` paging. */
const BACKFILL_PAGE_SIZE = 50;

/**
 * Hard cap on ONE backfill page request. Just past the sidecar's own 30s `rpcTimeout`, so
 * in the normal case Go times the libgm call out first and answers with the real, specific
 * error ("timed out waiting for Google Messages") instead of us aborting a request that was
 * about to explain itself.
 *
 * This exists because `fetch` without a signal waits FOREVER. `#backfillOne` is awaited
 * inside the single owned worker below, whose cleanup cannot run if that await never
 * returns — so a single wedged page would permanently disable ALL queued history backfill
 * for the life of the process, with no error, no log, and no crash. This is the belt to the sidecar's
 * braces: it also covers the sidecar being killed mid-request or the socket going silent,
 * neither of which any Go-side timeout can help with.
 */
const BACKFILL_PAGE_TIMEOUT_MS = 35_000;

/**
 * Alerts that mean "the phone/browser just resynced, so now is a good moment to look for
 * conversations that moved while we were not watching". Only a HINT — the reconciler discovers
 * on its own cadence regardless; this just lets it react sooner than the next scheduled pass.
 */
const SWEEP_HINT_ALERTS = new Set(["BROWSER_ACTIVE", "MOBILE_DATABASE_SYNC_COMPLETE"]);

/**
 * Error code carried on a `message-send-error` for a Google-side RCS delivery failure (an outbound
 * `failed` frame — too-large, recipient-lost-RCS, generic). Non-zero so the app renders a failed
 * bubble + retry; it is not an HTTP status (there is no request behind a delivery-phase failure).
 */
const RCS_DELIVERY_FAILED_CODE = 1;
/** Finite shutdown budget for webhook/push work accepted from the RCS event stream. */
const RCS_OWNED_TASK_DRAIN_TIMEOUT_MS = 5_000;
const RCS_INGESTION_PAUSE_TIMEOUT_MS = 5_000;
const RCS_EVENT_FRAME_MAX_BYTES = 16 * 1024 * 1024;
/** A silent stream is reopened after this long; the sidecar heartbeats every 20 seconds. */
const RCS_STREAM_IDLE_TIMEOUT_MS = 60_000;
const RCS_BACKFILL_PAGE_MAX_BYTES = 16 * 1024 * 1024;
/** Upper bound for diagnostic counts retained in logs. */
const RCS_RETAINED_LOG_COUNT_MAX = 10_000;
/** Upper bound for timeout metadata retained in logs. */
const RCS_RETAINED_LOG_TIMEOUT_MS_MAX = 60_000;
/** How often the send-linking line (see RcsListener.#reportSendLinking) may be written. */
const RCS_SEND_LINKING_WINDOW_MS = 60 * 60_000;
const INVALID_BACKFILL_PAGE_MESSAGE = "messages page response was invalid";
const INVALID_BACKFILL_REACTIONS_MESSAGE = "backfill message reactions were invalid";
type BackfillAttemptResult = "success" | "failed" | "stale";

interface OwnDataValue {
    present: boolean;
    value?: unknown;
}

/**
 * The RCS cache's counts since start that the hourly send-linking line reports: RcsCacheStore's
 * linkedCopies, unmatchedCopies and unrecordedSends.
 */
interface SendLinkingCounts {
    linked: number;
    unmatched: number;
    unrecorded: number;
    /** Frames of our own messages that carried the tmpID we minted (RcsCacheStore.echoedTmpIds). */
    echoed: number;
}

interface UnclassifiedRcsMessagesPage {
    messages: unknown[];
    providerEpoch: string;
    cursor?: string;
}

function ownDataValue(record: Record<string, unknown>, key: string): OwnDataValue | null {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!Object.hasOwn(descriptor, "value")) return null;
    return { present: true, value: descriptor.value };
}

function classifyBackfillPage(value: unknown): UnclassifiedRcsMessagesPage | undefined {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype = Object.getPrototypeOf(value) as unknown;
        if (prototype !== Object.prototype && prototype !== null) return undefined;
        const record = value as Record<string, unknown>;
        const messages = ownDataValue(record, "messages");
        const cursor = ownDataValue(record, "cursor");
        const providerEpoch = ownDataValue(record, "providerEpoch");
        if (!messages?.present || !Array.isArray(messages.value) || utilTypes.isProxy(messages.value)) {
            return undefined;
        }
        if (!cursor || (cursor.present && (typeof cursor.value !== "string" || cursor.value.length === 0))) {
            return undefined;
        }
        if (!providerEpoch?.present || !isRcsProviderEpoch(providerEpoch.value)) return undefined;

        const copiedMessages: unknown[] = [];
        for (let index = 0; index < messages.value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(messages.value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            copiedMessages.push(item.value);
        }
        return {
            messages: copiedMessages,
            providerEpoch: providerEpoch.value,
            ...(cursor.present ? { cursor: cursor.value as string } : {})
        };
    } catch {
        return undefined;
    }
}

function classifyReadyConversations(record: Record<string, unknown>): RcsSidecarConversation[] | undefined {
    try {
        const field = ownDataValue(record, "conversations");
        if (!field?.present || !Array.isArray(field.value) || utilTypes.isProxy(field.value)) return undefined;

        const conversations: RcsSidecarConversation[] = [];
        for (let index = 0; index < field.value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(field.value, String(index));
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

function cancelResponseBody(body: ReadableStream<Uint8Array> | null | undefined): void {
    try {
        void body?.cancel().catch(() => undefined);
    } catch {
        // Cancellation is best-effort; the request deadline remains active.
    }
}

async function readBoundedBackfillText(response: Response, maxBytes: number): Promise<string> {
    const declaredHeader = response.headers.get("content-length");
    const declaredBytes = declaredHeader === null ? Number.NaN : Number(declaredHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        cancelResponseBody(response.body);
        throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
    }
    if (!response.body) throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);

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
                throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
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

interface RcsAlertFrame {
    kind: "alert";
    alertType: string;
    providerEpoch: string;
}

function classifyAlertFrame(record: Record<string, unknown>): RcsAlertFrame | undefined {
    try {
        const kind = ownDataValue(record, "kind");
        const alertType = ownDataValue(record, "alertType");
        const providerEpoch = ownDataValue(record, "providerEpoch");
        if (!kind?.present || kind.value !== "alert") return undefined;
        if (!alertType?.present || typeof alertType.value !== "string" || alertType.value.length === 0) {
            return undefined;
        }
        if (!providerEpoch?.present || !isRcsProviderEpoch(providerEpoch.value)) return undefined;
        return { kind: "alert", alertType: alertType.value, providerEpoch: providerEpoch.value };
    } catch {
        return undefined;
    }
}

interface RcsTypingFrame {
    conversationID: string;
    isTyping: boolean;
    providerEpoch: string;
}

function classifyTypingFrame(record: Record<string, unknown>): RcsTypingFrame | undefined {
    try {
        const kind = ownDataValue(record, "kind");
        const conversationID = ownDataValue(record, "conversationID");
        const isTyping = ownDataValue(record, "isTyping");
        const providerEpoch = ownDataValue(record, "providerEpoch");
        if (!kind?.present || kind.value !== "typing") return undefined;
        // The relay mints the chat guid with rcsChatGuid, which throws for any id isRcsSourceId refuses.
        if (!conversationID?.present || !isRcsSourceId(conversationID.value)) return undefined;
        if (!isTyping?.present || typeof isTyping.value !== "boolean") return undefined;
        if (!providerEpoch?.present || !isRcsProviderEpoch(providerEpoch.value)) return undefined;
        return {
            conversationID: conversationID.value,
            isTyping: isTyping.value,
            providerEpoch: providerEpoch.value
        };
    } catch {
        return undefined;
    }
}

type RcsMessageFanoutType = "new-message" | "updated-message";
type RcsOwnedTaskSink = "bridge-push" | "webhook" | "push" | "event-relay";
type RcsOwnedTaskEvent = RcsMessageFanoutType | "bridge-down" | "typing-indicator";

interface RcsOwnedTask {
    run: () => void | Promise<void>;
    sink: RcsOwnedTaskSink;
    event: RcsOwnedTaskEvent;
}

interface RcsOwnedTaskEvents {
    run: RcsOwnedTask;
}

/** The serialize-once → three-sinks fanout, reusing the backend's real sink handles. */
export interface RcsFanoutSinks {
    /** Push to authenticated socket clients (backend's `emitToAuthed`). Also carries `rcs-alert`. */
    emit: (event: string, data: unknown) => void;
    /** Hand a serialized message DTO to the webhook subscriber. */
    webhook: (type: RcsMessageFanoutType, dto: unknown) => void | Promise<void>;
    /** Deliver a versioned encrypted or metadata-only push for new messages. Optional. */
    notify?: (type: RcsMessageFanoutType, dto: unknown) => void | Promise<void>;
    /**
     * Relay a NON-message live event (typing indicators) to socket + webhook clients — the exact
     * iMessage helper-event path (`forwardHelperEvent`: emitToAuthed + webhookSubscriber.onEvent).
     * Optional: when absent, {@link emit} (socket only) is used as the fallback.
     */
    relayEvent?: (event: string, data: Record<string, unknown>) => void | Promise<void>;
    /**
     * Report a FAILED outbound (from-me) send to the app as `message-send-error`, keyed by the guid
     * its optimistic bubble is stored under — the app's `tempGuid` when the frame is linked to its
     * send, else the real epoch-qualified RCS message guid. Lets a Google delivery failure flip the
     * bubble to failed/retry instead of leaving it looking un-sent. Optional: when absent, a `failed`
     * frame falls through to the ordinary message fanout (legacy behavior, no regression).
     */
    sendError?: (
        bubbleGuid: string,
        chatGuid: string,
        errorCode: number,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ) => void;
}

export interface RcsListenerDeps {
    source: RcsEventSource;
    /** Live config gate (`rcsEnabled`) — no connection is opened while disabled. */
    enabled: () => boolean;
    /** Process-local proof that the cache is bound to a phone verified during this boot. */
    identityReady: () => boolean;
    /** Reject frames from any namespace other than the exact verified phone + pairing. */
    acceptsIdentity: (phoneId: unknown, providerEpoch: unknown) => boolean;
    /** The exact phone identity accepted by the current process, when verified. */
    currentPhoneId: () => string | undefined;
    /** The exact Google-provider pairing epoch accepted by this process, when verified. */
    currentProviderEpoch: () => string | undefined;
    cache: RcsCacheStore;
    fanout: RcsFanoutSinks;
    logger: Logger;
    /** Server clock for the hourly send-linking line; defaults to Date.now. */
    now?: () => number;
    /** Injectable for tests; defaults to the global `fetch`. */
    fetchImpl?: typeof fetch;
    /** Reconnect backoff (ms) between stream drops. Default 5s; injectable for tests. */
    reconnectDelayMs?: number;
    /** Most-recent messages to backfill per conversation. Default {@link BACKFILL_MSGS_PER_CONV}. */
    backfillPerConversation?: number;
    /** Per-page hard timeout. Default {@link BACKFILL_PAGE_TIMEOUT_MS}; tests shorten it. */
    backfillPageTimeoutMs?: number;
    /** Finite wait for accepted webhook/push tasks during stop. Defaults to five seconds. */
    ownedTaskDrainTimeoutMs?: number;
    /** Test-only lower NDJSON frame cap. Production remains fixed at 16 MiB. */
    eventFrameMaxBytes?: number;
    /**
     * Reopen the stream when no line (heartbeats included) arrives for this long. The sidecar sends
     * a heartbeat every 20 seconds, so the 60-second default means three missed in a row.
     */
    streamIdleTimeoutMs?: number;
    /** Test-only lower backfill response cap. Production remains fixed at 16 MiB. */
    backfillPageMaxBytes?: number;
    /**
     * Fire ONE push when the bridge transitions to a down/auth-expired state (Prompt 10). The
     * listener de-dupes by alert type (a repeated same-type alert doesn't re-push; a recovery
     * clears the latch), so this is invoked only on the down-transition. The payload carries NO
     * message content (a fixed status string), so there is nothing to redact for hide-preview.
     * Optional: when absent, down-alerts still relay to the socket via {@link RcsFanoutSinks.emit}.
     */
    notifyBridgeDown?: (info: {
        alertType: string;
        title: string;
        body: string;
        providerEpoch: string;
    }) => void | Promise<void>;
    /**
     * Eager media prefetch: called with each arriving attachment's exact message/media pair so the
     * server captures the DECRYPTED bytes into its on-disk cache the moment the media (and its key)
     * arrive — while they're still fetchable from Google — rather than only when the chat is
     * opened. Optional; when absent, media is fetched lazily on first view. Fire-and-forget.
     */
    prefetchMedia?: (messageID: string, mediaID: string, providerEpoch: string) => void;
}

/**
 * The reconciler's hooks into the alert stream. The listener owns the ONE `/events` connection,
 * so it is the only component that ever sees a sidecar alert — the reconciler cannot subscribe
 * itself without opening a second stream, which the sidecar's per-subscriber buffer makes a bad
 * idea. Injected rather than imported so the listener keeps no dependency on the reconciler.
 */
export interface RcsReconcilerHooks {
    /** A browser/phone sync event says now is a good moment to look for new conversations. */
    hintDiscovery(): void;
    /** Google is rate-limiting us (PUSH_THROTTLE_STARTED / _ENDED). A hard stop, not a backoff. */
    setThrottled(on: boolean): void;
}

/**
 * The SINGLE consumer of the sidecar's long-lived `GET /events` NDJSON stream — the merge of
 * the Prompt-4 alert relay and the Prompt-5 message/conversation ingestion, so only ONE
 * `/events` connection is ever open (two subscribers would each get their own stream). Per line:
 *
 *  - `message`      → upsert into the cache, then fan out as `new-message` (first sight of the id)
 *                     or `updated-message` (a status/text advance on a known id) to socket + webhook
 *                     + push, reusing the same sinks as the iMessage fanout.
 *  - `ready`        → upsert the conversation snapshot + kick a bounded backfill of recent history.
 *  - `conversation` → upsert the conversation.
 *  - `alert`        → forward reviewed `{ kind, alertType, providerEpoch }` as `rcs-alert`.
 *  - `typing`       → relay as the SAME `typing-indicator` event iMessage emits (Prompt 9).
 *  - `heartbeat`/unknown → ignored.
 *
 * A `message` line's embedded `reactions[]` (a full current-state snapshot) is diffed against the
 * cached snapshot; each added/removed reaction is fanned out as a reaction `MessageV1` in the
 * IDENTICAL shape iMessage uses (associated message: `associatedMessageGuid` = the target's guid,
 * `associatedMessageType` = a classic tapback name / its "-" removal), so the app's existing
 * reaction UI renders it with no client changes (Prompt 9).
 *
 * Modeled as a {@link Service} like the other supervised pieces; `start()` returns immediately and
 * the read loop runs detached, reconnecting with a fixed backoff whenever the stream drops. A
 * disabled bridge opens no connection. Ingests ALL conversation types (SMS + RCS) — no filtering.
 */
export class RcsListener implements Service {
    readonly name = "rcs-listener";

    readonly #deps: RcsListenerDeps;
    readonly #fetch: typeof fetch;
    readonly #reconnectMs: number;
    readonly #backfillPerConv: number;
    readonly #pageTimeoutMs: number;
    readonly #ownedTaskDrainTimeoutMs: number;
    readonly #eventFrameMaxBytes: number;
    readonly #streamIdleMs: number;
    readonly #backfillPageMaxBytes: number;
    readonly #ownedTasks: EventBus<RcsOwnedTaskEvents>;
    #reconciler: RcsReconcilerHooks | null = null;
    #stopped = false;
    #acceptingFanout = true;
    #abort: AbortController | null = null;
    #connected = false;
    #loop: Promise<void> | null = null;
    #paused = false;
    #ingestionGeneration = 0;
    #consumeTask: Promise<void> | null = null;
    #backfillTask: Promise<void> | null = null;
    #backfillAbort: AbortController | null = null;
    readonly #backfillQueue: string[] = [];
    readonly #queuedBackfillIds = new Set<string>();
    #activeBackfillId: string | null = null;
    #activeBackfillRetryRequested = false;
    #orphanRepairPending = true;
    #wakeLoop: (() => void) | null = null;
    #phoneEpochWakePending = false;
    /** The most recent `alertType` seen on the stream — surfaced in the server-health `rcs` block. */
    #lastAlert: string | null = null;
    /** The down-alert type we last pushed for, so we don't re-notify until a recovery clears it. */
    #pushedDownAlert: string | null = null;
    /**
     * paired-phone/message key → the app's send-attempt correlation, remembered from earlier
     * OUTBOUND frames so a later status-only `failed` update (which libgm may send without the tmpID)
     * can still be matched to the right optimistic bubble. Entries are dropped when the message
     * reaches a terminal status; capped so a never-terminal send can't leak (a dropped entry just
     * falls back to the real epoch-qualified RCS message guid).
     */
    readonly #attemptByMessageKey = new Map<string, RcsAttemptCorrelation>();
    static readonly #MAX_ATTEMPTS_TRACKED = 2000;
    readonly #now: () => number;
    /** When the hour of the send-linking line began, and the cache's counts at that time. */
    #sendLinkingWindowStart: number;
    #sendLinkingAtWindowStart: SendLinkingCounts;
    #firstEchoReported = false;

    constructor(deps: RcsListenerDeps) {
        this.#deps = deps;
        this.#now = deps.now ?? Date.now;
        this.#sendLinkingWindowStart = this.#now();
        this.#sendLinkingAtWindowStart = this.#sendLinkingCounts();
        this.#fetch = deps.fetchImpl ?? globalThis.fetch;
        this.#reconnectMs = deps.reconnectDelayMs ?? 5000;
        this.#streamIdleMs = positiveSafeInteger(
            deps.streamIdleTimeoutMs ?? RCS_STREAM_IDLE_TIMEOUT_MS,
            "RCS stream idle timeout"
        );
        this.#backfillPerConv = deps.backfillPerConversation ?? BACKFILL_MSGS_PER_CONV;
        this.#pageTimeoutMs = deps.backfillPageTimeoutMs ?? BACKFILL_PAGE_TIMEOUT_MS;
        this.#ownedTaskDrainTimeoutMs = deps.ownedTaskDrainTimeoutMs ?? RCS_OWNED_TASK_DRAIN_TIMEOUT_MS;
        this.#eventFrameMaxBytes = positiveSafeInteger(
            deps.eventFrameMaxBytes ?? RCS_EVENT_FRAME_MAX_BYTES,
            "RCS event frame byte cap"
        );
        if (this.#eventFrameMaxBytes > RCS_EVENT_FRAME_MAX_BYTES) {
            throw new RangeError(`RCS event frame byte cap must be at most ${RCS_EVENT_FRAME_MAX_BYTES}`);
        }
        this.#backfillPageMaxBytes = positiveSafeInteger(
            deps.backfillPageMaxBytes ?? RCS_BACKFILL_PAGE_MAX_BYTES,
            "RCS backfill page byte cap"
        );
        if (this.#backfillPageMaxBytes > RCS_BACKFILL_PAGE_MAX_BYTES) {
            throw new RangeError(`RCS backfill page byte cap must be at most ${RCS_BACKFILL_PAGE_MAX_BYTES}`);
        }
        this.#ownedTasks = new EventBus<RcsOwnedTaskEvents>((_event, error) =>
            this.#deps.logger.error(`rcs-listener: owned-task error handler failed; ${formatSafeErrorMetadata(error)}`)
        );
        this.#ownedTasks.on("run", task => {
            try {
                return Promise.resolve(task.run()).catch(error => this.#logOwnedTaskFailure(task, error));
            } catch (error) {
                this.#logOwnedTaskFailure(task, error);
            }
        });
    }

    #logOwnedTaskFailure(task: Pick<RcsOwnedTask, "sink" | "event">, error: unknown): void {
        this.#deps.logger.error(
            `rcs-listener: owned task failed; sink=${task.sink}; event=${task.event}; ` + formatSafeErrorMetadata(error)
        );
    }

    /** Wire the reconciler's alert hooks. Optional — without it the listener behaves as before. */
    setReconcilerHooks(hooks: RcsReconcilerHooks): void {
        this.#reconciler = hooks;
    }

    start(): void {
        if (this.#loop) return;
        this.#stopped = false;
        this.#paused = false;
        this.#acceptingFanout = true;
        this.#orphanRepairPending = true;
        this.#repairOrphanedConversationsIfReady();
        // Detached: never block the daemon's ordered startup on a long-lived stream.
        this.#loop = this.#runForever().catch(e => {
            this.#deps.logger.warn(`rcs-listener: loop crashed; ${formatSafeErrorMetadata(e)}`);
        });
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        this.#beginPause();
        let incomplete = false;
        const loop = this.#loop;
        const drained = await settlesWithin(
            [loop, this.#backfillTask].filter((task): task is Promise<void> => task !== null),
            this.#ownedTaskDrainTimeoutMs
        );
        if (!drained) {
            incomplete = true;
            this.#deps.logger.warn(
                `rcs-listener: shutdown ingestion drain timed out; ` +
                    `timeoutMs=${retainedLogTimeoutMs(this.#ownedTaskDrainTimeoutMs)}`
            );
        }
        if (loop && drained) this.#loop = null;
        const result = await this.#ownedTasks.drain({ timeoutMs: this.#ownedTaskDrainTimeoutMs });
        if (result.status !== "drained") {
            incomplete = true;
            this.#deps.logger.warn(
                `rcs-listener: shutdown owned-task drain incomplete; status=${result.status}; ` +
                    `pendingCount=${retainedLogCount(result.pending)}; ` +
                    `timeoutMs=${retainedLogTimeoutMs(this.#ownedTaskDrainTimeoutMs)}`
            );
        }
        if (incomplete) throw new Error("RCS listener shutdown did not complete");
    }

    /**
     * Stop accepting cache writes, abort the stream/backfill, and wait a finite time for both to
     * settle. Incrementing the generation is a second barrier: a test double or platform fetch
     * that ignores abort may finish later, but its stale work can never write after resume.
     */
    async pauseIngestion(timeoutMs = RCS_INGESTION_PAUSE_TIMEOUT_MS): Promise<boolean> {
        const boundedTimeout = positiveSafeInteger(timeoutMs, "RCS listener pause timeout");
        this.#beginPause();
        const [ingestionDrained, ownedTaskDrain] = await Promise.all([
            settlesWithin(
                [this.#consumeTask, this.#backfillTask].filter((task): task is Promise<void> => task !== null),
                boundedTimeout
            ),
            this.#ownedTasks.drain({ timeoutMs: boundedTimeout })
        ]);
        return ingestionDrained && ownedTaskDrain.status === "drained";
    }

    /** Resume fresh-generation ingestion after an explicit local cleanup attempt. */
    resumeIngestion(): boolean {
        if (this.#stopped) return false;
        if (!this.#paused) return true;
        this.#paused = false;
        this.#acceptingFanout = true;
        this.#wakeLoop?.();
        return true;
    }

    /** Wake the reconnect loop as soon as the reconciler publishes a verified phone epoch. */
    phoneEpochReady(): void {
        this.#phoneEpochWakePending = true;
        this.#wakeLoop?.();
    }

    /**
     * Revoke the current sidecar child's stream/backfill generation without claiming the
     * maintenance pause latch. A replacement child can reconnect automatically after its phone
     * epoch is verified, while buffered frames from the retired child remain permanently stale.
     */
    invalidateInFlight(): void {
        this.#ingestionGeneration += 1;
        this.#lastAlert = null;
        this.#pushedDownAlert = null;
        this.#retireInFlightIngestion();
    }

    #beginPause(): void {
        if (!this.#paused) {
            this.#paused = true;
            this.#ingestionGeneration += 1;
        }
        this.#lastAlert = null;
        this.#pushedDownAlert = null;
        this.#acceptingFanout = false;
        this.#retireInFlightIngestion();
    }

    #retireInFlightIngestion(): void {
        this.#backfillQueue.length = 0;
        this.#queuedBackfillIds.clear();
        // Do not let an in-memory correlation outlive the sidecar child or cache generation it was
        // learned from. Abort is best effort; the generation is the authoritative write barrier.
        this.#attemptByMessageKey.clear();
        this.#activeBackfillId = null;
        this.#activeBackfillRetryRequested = false;
        this.#abort?.abort();
        this.#backfillAbort?.abort();
        this.#connected = false;
        this.#wakeLoop?.();
    }

    #canIngest(generation: number): boolean {
        return (
            !this.#stopped &&
            !this.#paused &&
            this.#deps.enabled() &&
            this.#deps.identityReady() &&
            generation === this.#ingestionGeneration
        );
    }

    /** Run the one-shot cache repair only after this process has verified cache ownership. */
    #repairOrphanedConversationsIfReady(): void {
        if (!this.#orphanRepairPending || !this.#deps.identityReady()) return;
        this.#orphanRepairPending = false;
        try {
            const repaired = this.#deps.cache.repairOrphanedConversations();
            if (repaired.length > 0) {
                this.#deps.logger.warn(
                    `rcs-listener: orphan repair complete; repairedCount=${retainedLogCount(repaired.length)}`
                );
            }
        } catch (e) {
            this.#deps.logger.error(`rcs-listener: orphan repair failed; ${formatSafeErrorMetadata(e)}`);
        }
    }

    health(): HealthStatus {
        const enabled = this.#deps.enabled();
        const requirement = enabled ? "required" : "optional";
        const stopped = this.#stopped;
        const paused = this.#paused;
        const connected = this.#connected;
        const ingestionActive = this.#consumeTask !== null || this.#backfillTask !== null;

        if (!enabled) {
            if (connected) {
                return {
                    ok: false,
                    detail: "rcs listener disabled but event stream is still connected",
                    classification: { state: "degraded", requirement }
                };
            }
            if (ingestionActive) {
                return {
                    ok: false,
                    detail: "rcs listener disabled but ingestion cleanup is incomplete",
                    classification: { state: "degraded", requirement }
                };
            }
            return {
                ok: true,
                detail: "rcs listener disabled",
                classification: { state: "healthy", requirement }
            };
        }
        if (stopped) {
            return {
                ok: false,
                detail: "rcs listener is stopped",
                classification: { state: "unhealthy", requirement }
            };
        }
        if (paused) {
            return {
                ok: false,
                detail: "rcs listener ingestion is paused",
                classification: { state: "degraded", requirement }
            };
        }
        if (!this.#deps.identityReady()) {
            return {
                ok: false,
                detail: "rcs listener is waiting for paired-phone verification",
                classification: { state: "degraded", requirement }
            };
        }
        if (!this.#deps.source.isRunning()) {
            return {
                ok: false,
                detail: "rcs listener unavailable because the RCS sidecar is not running",
                classification: { state: "unhealthy", requirement }
            };
        }
        return connected
            ? {
                  ok: true,
                  detail: "rcs listener connected",
                  classification: { state: "healthy", requirement }
              }
            : {
                  ok: false,
                  detail: "rcs listener reconnecting",
                  classification: { state: "degraded", requirement }
              };
    }

    /** The most recent bridge alert type seen (e.g. `GAIA_LOGGED_OUT`), or null. For server-health. */
    lastAlert(): string | null {
        return this.#lastAlert;
    }

    /**
     * Handle a classified sidecar `alert` line: relay its stable reviewed shape to socket clients,
     * record it for the server-health block, and — on a DOWN transition — fire ONE de-duplicated
     * push. A recovery alert clears the latch so a later drop re-notifies.
     */
    #handleAlert(evt: RcsAlertFrame): void {
        const { alertType, providerEpoch } = evt;
        // Preserve the established event name and fields the pairing page consumes.
        this.#deps.fanout.emit(RCS_ALERT_EVENT, evt);
        this.#lastAlert = alertType;

        // Forward the two alerts the reconciler acts on. Deliberately BEFORE the recovery/down
        // classification below, because a throttle alert is neither and would otherwise fall
        // through the `if (!DOWN_ALERTS.has(...)) return` and never be seen.
        if (alertType === "PUSH_THROTTLE_STARTED") this.#reconciler?.setThrottled(true);
        else if (alertType === "PUSH_THROTTLE_ENDED") this.#reconciler?.setThrottled(false);
        else if (SWEEP_HINT_ALERTS.has(alertType)) this.#reconciler?.hintDiscovery();

        if (RECOVERY_ALERTS.has(alertType)) {
            // Bridge came back — arm the notifier so the next real down-transition pushes again.
            this.#pushedDownAlert = null;
            return;
        }
        if (!DOWN_ALERTS.has(alertType)) return;
        // Dedup: only push on the transition INTO this down-alert, not on every repeat/heartbeat.
        if (this.#pushedDownAlert === alertType) return;
        this.#pushedDownAlert = alertType;
        if (!this.#deps.notifyBridgeDown) return;
        const { title, body } = describeBridgeDown(alertType);
        this.#queueOwnedTask(
            () => this.#deps.notifyBridgeDown?.({ alertType, title, body, providerEpoch }),
            "bridge-push",
            "bridge-down"
        );
    }

    /** Reconnect loop: (re)open `/events` while enabled + running; back off between attempts. */
    async #runForever(): Promise<void> {
        while (!this.#stopped) {
            this.#phoneEpochWakePending = false;
            if (!this.#paused && this.#deps.enabled() && this.#deps.identityReady() && this.#deps.source.isRunning()) {
                this.#repairOrphanedConversationsIfReady();
                const generation = this.#ingestionGeneration;
                const consumeTask = this.#consume(generation);
                this.#consumeTask = consumeTask;
                try {
                    await consumeTask;
                } catch (e) {
                    if (!this.#stopped && !this.#paused) {
                        this.#deps.logger.debug(`rcs-listener: stream ended; ${formatSafeErrorMetadata(e)}`);
                    }
                } finally {
                    if (this.#consumeTask === consumeTask) this.#consumeTask = null;
                    this.#abort = null;
                }
            }
            this.#connected = false;
            if (this.#stopped) return;
            // Do not miss a readiness notification delivered after the loop's gate check but
            // before #sleep installs its wake callback.
            if (this.#phoneEpochWakePending) continue;
            await this.#sleep(this.#reconnectMs);
        }
    }

    /** Open one `/events` stream and process lines until it ends or is aborted. */
    async #consume(generation: number): Promise<void> {
        const abort = new AbortController();
        this.#abort = abort;
        const res = await this.#fetch(`${this.#deps.source.baseUrl()}/events`, {
            headers: { Authorization: `Bearer ${this.#deps.source.secret}` },
            redirect: "manual",
            signal: abort.signal
        });
        if (!res.ok) {
            cancelResponseBody(res.body);
            throw new Error(`/events responded ${res.status}`);
        }
        if (!res.body) throw new Error(`/events responded ${res.status}`);
        this.#connected = true;
        this.#deps.logger.debug("rcs-listener: stream opened; event=events");

        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        // The sidecar heartbeats every 20 s, so a stream with no line for #streamIdleMs is wedged (a
        // stuck child or a half-open socket). Abort it; the reconnect loop then opens a fresh one.
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const clearIdle = (): void => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = undefined;
        };
        const armIdle = (): void => {
            clearIdle();
            idleTimer = setTimeout(() => {
                idleTimer = undefined;
                this.#deps.logger.warn("rcs-listener: stream idle; classification=no-frames; result=reconnect");
                try {
                    void reader.cancel().catch(() => undefined);
                } catch {
                    // The exact fetch is also aborted below; cancellation diagnostics remain value-free.
                }
                abort.abort();
            }, this.#streamIdleMs);
            idleTimer.unref?.();
        };
        try {
            const decoder = new TextDecoder();
            armIdle();
            let pending = new Uint8Array(Math.min(this.#eventFrameMaxBytes, 4096));
            let pendingBytes = 0;
            const append = (bytes: Uint8Array): boolean => {
                const nextLength = pendingBytes + bytes.length;
                if (nextLength > this.#eventFrameMaxBytes) return false;
                if (nextLength > pending.length) {
                    const nextCapacity = Math.min(this.#eventFrameMaxBytes, Math.max(nextLength, pending.length * 2));
                    const grown = new Uint8Array(nextCapacity);
                    grown.set(pending.subarray(0, pendingBytes));
                    pending = grown;
                }
                pending.set(bytes, pendingBytes);
                pendingBytes = nextLength;
                return true;
            };
            const rejectOversizedFrame = (): void => {
                this.#deps.logger.warn("rcs-listener: stream frame rejected; classification=too-large");
                try {
                    void reader.cancel().catch(() => undefined);
                } catch {
                    // The exact fetch is also aborted below; cancellation diagnostics remain value-free.
                }
                abort.abort();
            };
            let frameFailureLogged = false;
            for (;;) {
                const { value, done } = await reader.read();
                armIdle();
                if (done) break;
                if (!value || value.length === 0) continue;
                let start = 0;
                for (let index = 0; index < value.length; index += 1) {
                    if (value[index] !== 0x0a) continue;
                    if (!append(value.subarray(start, index))) {
                        rejectOversizedFrame();
                        return;
                    }
                    const line = decoder.decode(pending.subarray(0, pendingBytes)).trim();
                    pendingBytes = 0;
                    if (line && this.#canIngest(generation)) {
                        try {
                            this.#handleLine(line, generation);
                        } catch (error) {
                            // One frame that cannot be handled (usually a local database error) must not end
                            // the stream or drop the frames after it. Warn once per stream; later ones go to debug.
                            const text = `rcs-listener: stream frame failed; classification=handler-error; ${formatSafeErrorMetadata(error)}`;
                            if (frameFailureLogged) {
                                this.#deps.logger.debug(text);
                            } else {
                                frameFailureLogged = true;
                                this.#deps.logger.warn(text);
                            }
                        }
                    }
                    start = index + 1;
                }
                if (!append(value.subarray(start))) {
                    rejectOversizedFrame();
                    return;
                }
            }
        } finally {
            clearIdle();
            // Whatever ended this read (end of stream, a network error, a stop or an oversized frame),
            // release the request so the sidecar drops this subscriber instead of filling it for ever.
            try {
                void reader.cancel().catch(() => undefined);
            } catch {
                // Best effort; the abort below also ends the request.
            }
            abort.abort();
        }
    }

    /** Parse + dispatch one NDJSON line by its `kind`. */
    #handleLine(line: string, generation: number): void {
        if (!this.#canIngest(generation)) return;
        this.#reportSendLinking();
        let evt: Record<string, unknown> | null;
        try {
            evt = JSON.parse(line) as Record<string, unknown>;
        } catch {
            this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-json");
            return;
        }
        if (!evt || typeof evt.kind !== "string") return;
        switch (evt.kind) {
            case "message": {
                const reactionSnapshot = classifyRcsSidecarReactionSnapshot(evt);
                if (!reactionSnapshot) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-reactions");
                    return;
                }
                const core = classifyRcsSidecarMessageCore(evt);
                if (!core) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-message");
                    return;
                }
                if (!this.#deps.acceptsIdentity(core.phoneID, core.providerEpoch)) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=wrong-provider-epoch");
                    return;
                }
                this.#ingestMessage({ ...core, reactions: reactionSnapshot.reactions }, generation);
                return;
            }
            case "conversation": {
                const conversation = classifyRcsSidecarConversation(evt);
                if (!conversation) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-conversation");
                    return;
                }
                if (conversation.providerEpoch !== this.#deps.currentProviderEpoch()) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=wrong-provider-epoch");
                    return;
                }
                this.#deps.cache.upsertConversation(conversation);
                return;
            }
            case "ready": {
                const convs = classifyReadyConversations(evt);
                if (!convs) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-ready");
                    return;
                }
                const providerEpoch = this.#deps.currentProviderEpoch();
                if (!providerEpoch || convs.some(conversation => conversation.providerEpoch !== providerEpoch)) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=wrong-provider-epoch");
                    return;
                }
                this.#deps.cache.upsertConversations(convs);
                // Backfill recent history for the snapshot's conversations (detached, bounded).
                this.#startBackfill(convs, generation);
                return;
            }
            case "alert": {
                const alert = classifyAlertFrame(evt);
                if (!alert) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-alert");
                    return;
                }
                if (alert.providerEpoch !== this.#deps.currentProviderEpoch()) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=wrong-provider-epoch");
                    return;
                }
                this.#handleAlert(alert);
                return;
            }
            case "typing": {
                const typing = classifyTypingFrame(evt);
                if (!typing) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=invalid-typing");
                    return;
                }
                if (typing.providerEpoch !== this.#deps.currentProviderEpoch()) {
                    this.#deps.logger.debug("rcs-listener: stream frame skipped; classification=wrong-provider-epoch");
                    return;
                }
                this.#relayTyping(typing);
                return;
            }
            default:
                // heartbeat and anything unknown are ignored here.
                return;
        }
    }

    /** Collision-free key for one message id inside one paired-phone namespace. */
    #attemptKey(messageID: string, phoneID: string | undefined, providerEpoch: string | undefined): string {
        const phone = phoneID ?? "";
        const epoch = providerEpoch ?? "";
        return `${phone.length}:${phone}${epoch.length}:${epoch}${messageID}`;
    }

    /** Remember one decoded outbound attempt, evicting the oldest in-memory entry past the cap. */
    #rememberAttempt(
        messageID: string,
        phoneID: string | undefined,
        providerEpoch: string | undefined,
        attempt: RcsAttemptCorrelation
    ): void {
        const key = this.#attemptKey(messageID, phoneID, providerEpoch);
        // A message id belongs to one physical attempt. A later inconsistent frame must not relabel it.
        if (this.#attemptByMessageKey.has(key)) return;
        if (this.#attemptByMessageKey.size >= RcsListener.#MAX_ATTEMPTS_TRACKED) {
            const oldest = this.#attemptByMessageKey.keys().next().value;
            if (oldest !== undefined) this.#attemptByMessageKey.delete(oldest);
        }
        this.#attemptByMessageKey.set(key, attempt);
    }

    /** Upsert a live message into the cache, then fan it out (new vs updated by first-sight). */
    #ingestMessage(msg: RcsSidecarMessage, generation: number): void {
        if (
            !this.#canIngest(generation) ||
            !msg.messageID ||
            !msg.conversationID ||
            !this.#deps.acceptsIdentity(msg.phoneID, msg.providerEpoch) ||
            !isRcsProviderEpoch(msg.providerEpoch)
        ) {
            return;
        }
        const providerEpoch = msg.providerEpoch;
        // A short tmpID is looked up read-only first, so even a frame whose cache write fails below
        // still knows its exact attempt.
        const incomingWire = msg.senderIsMe
            ? this.#deps.cache.resolveOutboundTmpId(msg.tmpID, msg.conversationID, providerEpoch)
            : undefined;
        const incomingAttempt = msg.senderIsMe ? parseRcsAttemptCorrelation(incomingWire) : undefined;
        let isNew: boolean;
        let changed: boolean;
        try {
            ({ isNew, changed } = this.#deps.cache.upsertMessage(msg));
            this.#reportFirstEcho();
        } catch (e) {
            this.#deps.logger.error(`rcs-listener: cache message upsert failed; ${formatSafeErrorMetadata(e)}`);
            // A terminal exact-v2 frame remains authoritative even when SQLite is unavailable.
            // Emit it before returning so the app can settle the optimistic bubble and the exact
            // idempotency reservation can be released. Legacy/unscoped ownership stays untrusted.
            this.#emitOutboundFailure(
                msg,
                rcsChatGuid(msg.conversationID, providerEpoch),
                exactRcsAttemptCorrelation(incomingAttempt)
            );
            return;
        }

        // DELIBERATELY NO WATERMARK HERE. The watermark means "a sweep has proven we hold every
        // message up to this id", and one live frame proves nothing about the ids beneath it: after
        // an outage, or a reconnect replay that is only partial, message 201 can arrive while
        // 101..200 were never stored. Raising the watermark to 201 here hid that gap from the
        // reconciler for good. Leaving it alone means discovery sees the phone ahead of it and
        // sweeps, and that sweep stops as soon as it reads back into messages we already hold.

        // Keep only reviewed booleans and bounded shape counts. Message/conversation ids, the
        // user-controlled frame type, text, reaction content, and media identifiers stay out.
        this.#deps.logger.info(
            `rcs-listener: frame processed; event=message; isNew=${isNew === true}; changed=${changed === true}; ` +
                `fromMe=${msg.senderIsMe === true}; attachmentCount=${retainedLogCount(
                    msg.attachments?.length ?? 0
                )}; ` +
                `reactionCount=${retainedLogCount(msg.reactions?.length ?? 0)}`
        );

        // Track the app + attempt identities for this OUTBOUND message so a later status-only
        // `failed` update (which libgm may send without tmpID) retains the exact attempt.
        const attemptKey = this.#attemptKey(msg.messageID, msg.phoneID, providerEpoch);
        let retainedAttempt: RcsAttemptCorrelation | undefined;
        if (msg.senderIsMe) {
            try {
                // The cache makes the first valid correlation durable and authoritative, including
                // across BBD restarts and later frames carrying a different or missing tmpID.
                retainedAttempt = this.#deps.cache.getOutboundAttempt(msg.messageID, msg.phoneID);
            } catch {
                retainedAttempt = incomingAttempt;
            }
            // A legacy/unscoped event may use its correlation for this one frame, but it cannot
            // safely seed a bare-message-id fallback that could survive a phone re-pair.
            if (retainedAttempt && msg.phoneID) {
                this.#rememberAttempt(msg.messageID, msg.phoneID, providerEpoch, retainedAttempt);
            }
        }

        // A FAILED outbound send → surface it as `message-send-error` (matched to the optimistic
        // bubble by tempGuid) instead of an ordinary update that would still read as "sending".
        // Inbound download/decrypt failures (senderIsMe=false) are NOT send errors — they fall
        // through to the normal fanout below.
        if (msg.senderIsMe && msg.status === "failed" && this.#deps.fanout.sendError) {
            let attempt = retainedAttempt ?? this.#attemptByMessageKey.get(attemptKey) ?? incomingAttempt;
            if (!attempt) {
                try {
                    attempt = this.#deps.cache.getOutboundAttempt(msg.messageID, msg.phoneID);
                } catch {
                    // The real RCS message id below remains a safe, non-exact fallback.
                }
            }
            if (this.#emitOutboundFailure(msg, rcsChatGuid(msg.conversationID, providerEpoch), attempt)) {
                return; // failure surfaced; do NOT also fan it out as a normal (looks-sent) message
            }
        }
        // A terminal success ends tracking too (keeps the tmpID map bounded to in-flight sends).
        if (msg.senderIsMe && (msg.status === "delivered" || msg.status === "read")) {
            this.#attemptByMessageKey.delete(attemptKey);
        }

        const type = isNew ? "new-message" : "updated-message";
        let conversation: RcsSidecarConversation | undefined;
        let lookupFailed = false;
        try {
            conversation = this.#deps.cache.getConversation(msg.conversationID);
        } catch {
            lookupFailed = true;
        }
        // A failed read must not stop delivery of a message we already stored, and must not
        // overwrite the saved conversation, so its stand-in is used for this fanout only.
        const conv = conversation ?? this.#syntheticConv(msg, !lookupFailed);
        // Google's protocol notices stay stored but are never sent to the app (see rcsHiddenNotices).
        if (isHiddenRcsNotice(msg.statusRaw, conv.isGroup)) return;
        const chat = mapRcsConversationToChat(conv, providerEpoch);
        const dto = {
            ...mapRcsMessageToMessageV1(this.#cachedMessageForFanout(msg), providerEpoch, chat),
            chatGuid: chat.guid
        };

        // Push a fresh insert (wakes + notifies) AND any real status/text advance (delivered/read/
        // edit), but as a SILENT status sync — the app writes delivered/read/edited to its DB with
        // NO notification (see pushMessageSink; buildMessageIntents yields nothing for
        // updated-message), so a backgrounded RCS chat stops stalling at "Sent" until reopened.
        // `changed` gates OUT a re-delivery whose only difference is the reaction snapshot (relayed
        // separately below) — otherwise every reaction would wake the device for nothing. Backfill
        // fans out with push:false, so this only pushes LIVE first-hand frames.
        this.#fanoutMessage(type, dto, { push: isNew || changed });

        // Reactions ride ON the message frame as a full snapshot — diff + relay any change (Prompt 9).
        this.#relayReactions(msg, chat);

        // Eagerly cache each attachment's bytes NOW (the cache upsert above merged in any key), while
        // the media is still fetchable from Google — so a picture survives even if it's viewed days
        // later or never (a keyless attachment is skipped and re-tried on the frame that carries its key).
        if (this.#deps.prefetchMedia) {
            for (const att of msg.attachments ?? []) {
                if (att.mediaID) this.#deps.prefetchMedia(msg.messageID, att.mediaID, providerEpoch);
            }
        }
    }

    /**
     * Fan a RECOVERED (swept) message out to socket + webhook, never push.
     *
     * Exposed for the reconciler, which has no chat context of its own — building the DTO needs
     * the conversation lookup + `mapRcsConversationToChat`, and duplicating that in backend.ts
     * would be a second copy of the mapping to keep in step.
     *
     * NO PUSH, deliberately: a four-day recovery must not fire four days of notifications. The
     * message still reaches a connected client immediately, and the app's own cursor pull
     * (Phase 4) is what surfaces it after the fact. This is already strictly more than the
     * backward backfill does today, which fans out nothing at all.
     */
    fanoutRecovered(msg: RcsSidecarMessage, isNew: boolean): void {
        if (
            !this.#deps.identityReady() ||
            !this.#deps.acceptsIdentity(msg.phoneID, msg.providerEpoch) ||
            !isRcsProviderEpoch(msg.providerEpoch)
        ) {
            return;
        }
        const providerEpoch = msg.providerEpoch;
        try {
            const cachedMessage = this.#cachedMessageForFanout(msg);
            const recoveredAttempt =
                cachedMessage.outboundAttempt ??
                (msg.senderIsMe
                    ? exactRcsAttemptCorrelation(
                          parseRcsAttemptCorrelation(
                              this.#deps.cache.resolveOutboundTmpId(msg.tmpID, msg.conversationID, providerEpoch)
                          )
                      )
                    : undefined);
            if (this.#emitOutboundFailure(msg, rcsChatGuid(msg.conversationID, providerEpoch), recoveredAttempt)) {
                return;
            }
            const conv = this.#deps.cache.getConversation(msg.conversationID) ?? this.#syntheticConv(msg);
            if (isHiddenRcsNotice(msg.statusRaw, conv.isGroup)) return;
            const chat = mapRcsConversationToChat(conv, providerEpoch);
            const mappedMessage =
                recoveredAttempt && !cachedMessage.outboundAttempt
                    ? { ...cachedMessage, outboundAttempt: recoveredAttempt }
                    : cachedMessage;
            const dto = {
                ...mapRcsMessageToMessageV1(mappedMessage, providerEpoch, chat),
                chatGuid: chat.guid
            };
            this.#fanoutMessage(isNew ? "new-message" : "updated-message", dto, { push: false });
        } catch (e) {
            this.#deps.logger.debug(`rcs-listener: recovered fanout failed; ${formatSafeErrorMetadata(e)}`);
        }
    }

    /**
     * Relay a RECOVERED (swept) message's reaction snapshot the same way a live frame does: diff
     * it against the cached one, emit each change (socket + webhook, never push), then save it.
     *
     * Exposed for the reconciler. Google may never send a live frame for a reaction made on
     * another of the owner's devices; without this the sweep saved such a reaction silently, so
     * every later live frame diffed empty and the other phones never heard about it.
     *
     * Returns false when this process may not relay the message (identity not ready or not the
     * paired phone); the caller then keeps its silent save.
     */
    relayRecoveredReactions(msg: RcsSidecarMessage): boolean {
        if (
            !this.#deps.identityReady() ||
            !this.#deps.acceptsIdentity(msg.phoneID, msg.providerEpoch) ||
            !isRcsProviderEpoch(msg.providerEpoch)
        ) {
            return false;
        }
        let conversation: RcsSidecarConversation | undefined;
        let lookupFailed = false;
        try {
            conversation = this.#deps.cache.getConversation(msg.conversationID);
        } catch {
            lookupFailed = true;
        }
        const conv = conversation ?? this.#syntheticConv(msg, !lookupFailed);
        this.#relayReactions(msg, mapRcsConversationToChat(conv, msg.providerEpoch));
        return true;
    }

    /** Publish one terminal outbound failure instead of serializing it as an ordinary message. */
    #emitOutboundFailure(
        msg: RcsSidecarMessage,
        chatGuid: string,
        attempt: RcsAttemptCorrelation | undefined
    ): boolean {
        if (!msg.senderIsMe || msg.status !== "failed" || !this.#deps.fanout.sendError) return false;
        if (!isRcsProviderEpoch(msg.providerEpoch)) return false;
        this.#attemptByMessageKey.delete(this.#attemptKey(msg.messageID, msg.phoneID, msg.providerEpoch));
        this.#deps.fanout.sendError(
            attempt?.tempGuid ?? rcsMessageGuid(msg.messageID, msg.providerEpoch),
            chatGuid,
            RCS_DELIVERY_FAILED_CODE,
            attempt?.attemptGuid,
            attempt?.clientAttemptGeneration
        );
        return true;
    }

    /**
     * Once per process, the first time Google's copy of one of our messages carried the tmpID we
     * minted: the answer to whether Google echoes the shape in use (round 3 of the Nov 2026 review).
     */
    #reportFirstEcho(): void {
        if (this.#firstEchoReported) return;
        try {
            const cache = this.#deps.cache;
            if (cacheCount(() => cache.echoedTmpIds) === 0) return;
            this.#firstEchoReported = true;
            const shape = typeof cache.lastEchoedTmpIdShape === "string" ? cache.lastEchoedTmpIdShape : "unknown";
            this.#deps.logger.warn(
                `rcs: Google echoed our tmp id for the first time since start; shape=${shape}; sends with that shape link by id`
            );
        } catch {
            // Never costs the stream line it was checked on.
        }
    }

    /** The cache's send-linking counts since start; a count that cannot be read is 0. */
    #sendLinkingCounts(): SendLinkingCounts {
        const cache = this.#deps.cache;
        return {
            linked: cacheCount(() => cache.linkedCopies),
            unmatched: cacheCount(() => cache.unmatchedCopies),
            unrecorded: cacheCount(() => cache.unrecordedSends),
            echoed: cacheCount(() => cache.echoedTmpIds)
        };
    }

    /**
     * At most once an hour, and only in an hour when one of them is above 0, write three counts as a
     * warning (production keeps only warnings and errors), with no ids, text or phone numbers: our
     * own messages that linked to their send when first stored, those that could have linked but
     * found no send (messages typed on the paired phone, copies that fit both a text's and a file's
     * record, and copies whose lookup failed), and sends that could not be recorded for linking.
     * Checked with each stream line, so after a gap in the stream the counts cover the gap.
     */
    #reportSendLinking(): void {
        try {
            const now = this.#now();
            if (now < this.#sendLinkingWindowStart) {
                // The clock was set back: start the hour again and keep what it counted so far.
                this.#sendLinkingWindowStart = now;
                return;
            }
            if (now - this.#sendLinkingWindowStart < RCS_SEND_LINKING_WINDOW_MS) return;
            const counts = this.#sendLinkingCounts();
            const before = this.#sendLinkingAtWindowStart;
            const linked = retainedLogCount(counts.linked - before.linked);
            const unmatched = retainedLogCount(counts.unmatched - before.unmatched);
            const unrecorded = retainedLogCount(counts.unrecorded - before.unrecorded);
            const echoed = retainedLogCount(counts.echoed - before.echoed);
            this.#sendLinkingWindowStart = now;
            this.#sendLinkingAtWindowStart = counts;
            if (linked === 0 && unmatched === 0 && unrecorded === 0 && echoed === 0) return;
            this.#deps.logger.warn(
                `rcs: send linking in the last hour: linked=${linked} unmatched=${unmatched} unrecorded=${unrecorded} echoed=${echoed}` +
                    (unrecorded > 0 ? "; unrecorded sends may show twice in the app" : "")
            );
        } catch {
            // The line never costs the stream line it was checked on.
        }
    }

    /** Read back the just-persisted row so fanout can expose only its safe decoded v2 ownership. */
    #cachedMessageForFanout(msg: RcsSidecarMessage): CachedRcsSidecarMessage {
        try {
            return this.#deps.cache.getMessage(msg.messageID) ?? msg;
        } catch {
            // Fanout remains available on a read-back failure, but cannot claim durable ownership.
            return msg;
        }
    }

    /** Serialize-once → socket + webhook (+ optional push) for one message-shaped DTO. */
    #fanoutMessage(type: RcsMessageFanoutType, dto: Record<string, unknown>, opts: { push: boolean }): void {
        if (!this.#acceptingFanout) return;
        this.#deps.fanout.emit(type, dto);
        // Queue each sink separately: both functions are invoked immediately, while the private
        // EventBus observes their promises so one rejection never blocks the other and stop() can
        // wait for everything accepted before shutdown began.
        this.#queueOwnedTask(() => this.#deps.fanout.webhook(type, dto), "webhook", type);
        if (opts.push && this.#deps.fanout.notify) {
            this.#queueOwnedTask(() => this.#deps.fanout.notify?.(type, dto), "push", type);
        }
    }

    /** Start one owned task synchronously and make its settlement visible to stop(). */
    #queueOwnedTask(run: RcsOwnedTask["run"], sink: RcsOwnedTaskSink, event: RcsOwnedTaskEvent): void {
        if (!this.#acceptingFanout) return;
        this.#ownedTasks.emit("run", { run, sink, event });
    }

    /**
     * Diff the message's reaction snapshot against the cached one; emit each added/removed reaction
     * as a reaction `MessageV1` (the app's associated-message shape), then persist the new snapshot.
     * Reactions fan out over socket + webhook but NEVER push (avoids "reacted with" notification
     * spam; iMessage tapbacks are low-signal). No emit on the backfill path — see {@link #backfillOne}.
     */
    #relayReactions(msg: RcsSidecarMessage, chat: ChatV1): void {
        const next = msg.reactions ?? [];
        let prev: RcsSidecarReaction[];
        try {
            prev = this.#deps.cache.getReactions(msg.messageID);
        } catch (e) {
            this.#deps.logger.error(`rcs-listener: reaction snapshot read failed; ${formatSafeErrorMetadata(e)}`);
            return;
        }
        const { added, removed } = diffReactions(prev, next);
        // Keep only counts: reaction glyphs are user message content and do not belong in logs.
        if (added.length || removed.length) {
            this.#deps.logger.info(
                `rcs-listener: reaction snapshot changed; addedCount=${retainedLogCount(added.length)}; ` +
                    `removedCount=${retainedLogCount(removed.length)}`
            );
        }
        // Removals first: a switch between two glyphs that share one id (👋🏽→👋🏿) must end on the add.
        for (const r of removed) this.#emitReaction(msg, chat, r, true);
        for (const r of added) this.#emitReaction(msg, chat, r, false);
        if (added.length > 0 || removed.length > 0) {
            try {
                this.#deps.cache.replaceReactions(msg.messageID, next);
            } catch (e) {
                this.#deps.logger.error(`rcs-listener: reaction snapshot write failed; ${formatSafeErrorMetadata(e)}`);
            }
        }
    }

    /**
     * Emit ONE reaction as a `new-message` carrying the iMessage associated-message fields. The
     * synthetic guid is STABLE per (target, reactor, tapback) — so an add then a later removal
     * reuse the SAME guid and the app's upsert flips `associatedMessageType` from "love" → "-love"
     * (its collapse-by-(target,sender,baseType) reducer then drops the badge). The sidecar names a
     * reactor "me" when its participant id is one of the paired phone's own (gator-rcs selfids.go),
     * so reactions made from Gator or any other Google surface relay as ours; every other reactor
     * stays a raw participant id.
     */
    #emitReaction(msg: RcsSidecarMessage, chat: ChatV1, reaction: RcsSidecarReaction, isRemoval: boolean): void {
        if (!isRcsProviderEpoch(msg.providerEpoch)) return;
        const inbound = inboundRcsReaction(reaction.emoji, isRemoval);
        this.#emitReactionEvent(
            msg,
            chat,
            reaction,
            inbound.idKey,
            inbound.associatedMessageType,
            inbound.associatedMessageEmoji
        );
        // Older servers relayed this emoji as a classic tapback under that tapback's id; clear it too.
        if (isRemoval && inbound.legacyIdKey) {
            this.#emitReactionEvent(msg, chat, reaction, inbound.legacyIdKey, `-${inbound.legacyIdKey}`);
        }
    }

    #emitReactionEvent(
        msg: RcsSidecarMessage,
        chat: ChatV1,
        reaction: RcsSidecarReaction,
        idKey: string,
        associatedMessageType: string,
        associatedMessageEmoji?: string
    ): void {
        const providerEpoch = msg.providerEpoch;
        if (!isRcsProviderEpoch(providerEpoch)) return;
        const isFromMe = reaction.sender === "me";
        const senderKey = isFromMe ? "me" : reaction.sender.replace(/[^A-Za-z0-9]/g, "") || "peer";
        const reactionId = `reaction-${msg.messageID}-${senderKey}-${idKey}`;
        const base = mapRcsMessageToMessageV1(
            {
                messageID: reactionId,
                conversationID: msg.conversationID,
                sender: reaction.sender,
                senderIsMe: isFromMe,
                text: "",
                timestampMs: Date.now(),
                type: msg.type,
                status: isFromMe ? "sent" : "received",
                statusRaw: "",
                isOld: false,
                attachments: [],
                providerEpoch
            },
            providerEpoch,
            chat
        );
        const dto: Record<string, unknown> = {
            ...base,
            associatedMessageGuid: rcsMessageGuid(msg.messageID, providerEpoch),
            associatedMessageType,
            ...(associatedMessageEmoji ? { associatedMessageEmoji } : {}),
            handle: isFromMe ? null : rcsHandle(reaction.sender),
            chatGuid: chat.guid
        };
        this.#fanoutMessage("new-message", dto, { push: false });
    }

    /** Relay a sidecar `typing` line as the SAME `typing-indicator` event iMessage emits. */
    #relayTyping(evt: RcsTypingFrame): void {
        const convId = evt.conversationID;
        if (!this.#acceptingFanout) return;
        const display = evt.isTyping;
        // The app reads `{ guid, display }` (src/core/realtime/events.ts TypingIndicatorPayload);
        // guid is the minted RCS chat guid so it routes to the right conversation.
        const data: Record<string, unknown> = { guid: rcsChatGuid(convId, evt.providerEpoch), display };
        if (this.#deps.fanout.relayEvent) {
            // The backend adapter emits to Socket.IO before returning its webhook promise, so
            // delivery remains synchronous while the asynchronous remainder becomes stop-owned.
            this.#queueOwnedTask(
                () => this.#deps.fanout.relayEvent?.("typing-indicator", data),
                "event-relay",
                "typing-indicator"
            );
        } else {
            this.#deps.fanout.emit("typing-indicator", data);
        }
    }

    /**
     * A minimal conversation stand-in when a message arrives before its conversation is cached —
     * AND, critically, one that is PERSISTED.
     *
     * It used to be built and thrown away, which made a "message-first" thread permanently
     * invisible: `get-chats` serves from `listConversations()`, so a conversation that only ever
     * existed as an in-memory DTO is never listed however many messages arrive. That is how a
     * first-ever text from a new number lands in `rcs_messages` and still cannot be found in the
     * app — confirmed in production 2026-07-27 for conversations 221, 822 and 94.
     *
     * Safe to write: we only get here when `getConversation()` returned undefined, so this can
     * never clobber a real snapshot, and the next real `ready` snapshot upserts over it. When the
     * lookup itself failed, the caller passes `persist = false`: the conversation may exist, so the
     * stand-in serves this one fanout and is not saved.
     */
    #syntheticConv(msg: RcsSidecarMessage, persist = true): RcsSidecarConversation {
        const conv: RcsSidecarConversation = {
            conversationID: msg.conversationID,
            type: msg.type,
            name: "",
            participants: msg.senderIsMe ? [] : [msg.sender],
            isGroup: false,
            // Seed the snippet so the thread has a usable inbox preview immediately.
            lastMessageSnippet: msg.text ?? "",
            lastMessageTimestampMs: msg.timestampMs,
            unread: false,
            providerEpoch: msg.providerEpoch
        };
        if (!persist) return conv;
        try {
            this.#deps.cache.upsertConversation(conv);
        } catch (e) {
            // Never let a cache write break message fanout — the DTO above still serves this frame.
            this.#deps.logger.error(
                `rcs-listener: synthetic conversation persist failed; ${formatSafeErrorMetadata(e)}`
            );
        }
        return conv;
    }

    /**
     * Bounded backfill: for each conversation not already fully backfilled, page
     * `GET /conversations/:id/messages` (via the stored cursor) into the cache until we've
     * stored {@link RcsListenerDeps.backfillPerConversation} recent messages or the phone's
     * local history runs out. Historical rows are cached only — NOT fanned out (no push spam).
     * The cap is logged per the plan's no-silent-caps rule.
     */
    #startBackfill(convs: readonly RcsSidecarConversation[], generation: number): void {
        if (!this.#canIngest(generation)) return;
        for (const conv of convs) {
            if (this.#queuedBackfillIds.has(conv.conversationID)) {
                if (this.#activeBackfillId === conv.conversationID) {
                    this.#activeBackfillRetryRequested = true;
                }
                continue;
            }
            this.#queuedBackfillIds.add(conv.conversationID);
            this.#backfillQueue.push(conv.conversationID);
        }
        this.#launchBackfillWorker(generation);
    }

    #launchBackfillWorker(generation: number): void {
        if (this.#backfillTask || this.#backfillQueue.length === 0 || !this.#canIngest(generation)) return;
        const abort = new AbortController();
        this.#backfillAbort = abort;
        const task = this.#drainBackfillQueue(generation, abort.signal)
            .catch(error => {
                if (this.#canIngest(generation)) {
                    this.#deps.logger.error(`rcs-listener: backfill sweep failed; ${formatSafeErrorMetadata(error)}`);
                }
            })
            .finally(() => {
                if (this.#backfillTask === task) this.#backfillTask = null;
                if (this.#backfillAbort === abort) this.#backfillAbort = null;
                // A fresh generation can enqueue while an abort-ignoring stale request drains.
                // Start that work only after the old worker settles, preserving serialization.
                this.#launchBackfillWorker(this.#ingestionGeneration);
            });
        this.#backfillTask = task;
    }

    async #drainBackfillQueue(generation: number, signal: AbortSignal): Promise<void> {
        while (this.#canIngest(generation) && !signal.aborted) {
            const conversationId = this.#backfillQueue.shift();
            if (conversationId === undefined) return;
            this.#activeBackfillId = conversationId;
            this.#activeBackfillRetryRequested = false;
            let failed = false;
            try {
                const state = this.#deps.cache.getCursor(conversationId);
                if (state?.backfilledComplete) continue;
                failed =
                    (await this.#backfillOne(conversationId, state?.cursor ?? undefined, generation, signal)) ===
                    "failed";
            } catch (error) {
                failed = true;
                throw error;
            } finally {
                // Pause clears ownership synchronously. A stale worker must not delete ownership
                // for the same ID if a fresh-generation ready frame queued it after resume.
                if (generation === this.#ingestionGeneration) {
                    const retry =
                        failed && this.#activeBackfillRetryRequested && this.#canIngest(generation) && !signal.aborted;
                    if (this.#activeBackfillId === conversationId) {
                        this.#activeBackfillId = null;
                        this.#activeBackfillRetryRequested = false;
                    }
                    if (retry) this.#backfillQueue.push(conversationId);
                    else this.#queuedBackfillIds.delete(conversationId);
                }
            }
        }
    }

    async #backfillOne(
        convId: string,
        startCursor: string | undefined,
        generation: number,
        signal: AbortSignal
    ): Promise<BackfillAttemptResult> {
        let cursor = startCursor;
        let stored = 0;
        try {
            while (stored < this.#backfillPerConv) {
                if (!this.#canIngest(generation) || signal.aborted) return "stale";
                const phoneId = this.#deps.currentPhoneId();
                const providerEpoch = this.#deps.currentProviderEpoch();
                if (!phoneId || !providerEpoch || !this.#deps.acceptsIdentity(phoneId, providerEpoch)) {
                    return "stale";
                }
                const page = await this.#fetchPage(convId, cursor, signal);
                if (
                    !this.#canIngest(generation) ||
                    signal.aborted ||
                    !this.#deps.acceptsIdentity(phoneId, providerEpoch)
                ) {
                    return "stale";
                }
                if (page.providerEpoch !== providerEpoch) throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
                for (const value of page.messages) {
                    if (!this.#canIngest(generation) || signal.aborted) return "stale";
                    const reactionSnapshot = classifyRcsSidecarReactionSnapshot(value);
                    // Failing the surrounding page keeps its cursor retryable. Catching this as an
                    // ordinary row error would advance past a message we deliberately did not store.
                    if (!reactionSnapshot) throw new Error(INVALID_BACKFILL_REACTIONS_MESSAGE);
                    const core = classifyRcsSidecarMessageCore(value);
                    if (!core) throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
                    if (
                        core.providerEpoch !== providerEpoch ||
                        (core.phoneID !== undefined && !this.#deps.acceptsIdentity(core.phoneID, providerEpoch))
                    ) {
                        throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
                    }
                    const m: RcsSidecarMessage = {
                        ...core,
                        phoneID: phoneId,
                        ...(reactionSnapshot.present ? { reactions: reactionSnapshot.reactions } : {})
                    };
                    try {
                        this.#deps.cache.upsertMessage(m);
                        // Seed the reaction diff baseline for history WITHOUT emitting (no reaction
                        // spam for old messages). Only when non-empty, so a backfill sweep can't wipe
                        // a snapshot a live frame already recorded for the same message.
                        if (reactionSnapshot.reactions.length > 0) {
                            this.#deps.cache.replaceReactions(m.messageID, reactionSnapshot.reactions);
                        }
                        stored += 1;
                    } catch (e) {
                        this.#deps.logger.debug(
                            `rcs-listener: backfill message upsert failed; ${formatSafeErrorMetadata(e)}`
                        );
                        // The page cannot advance past a row we failed to persist. Let the outer
                        // containment leave its cursor untouched so a later ready/reconnect retries
                        // this same page; successful earlier rows are safe to idempotently upsert.
                        throw e;
                    }
                }
                cursor = page.cursor;
                if (page.messages.length === 0) {
                    // The sidecar can advance over an empty history window while still returning a
                    // continuation cursor. Preserve it for a later ready instead of either erasing
                    // it or spinning through an unbounded run of zero-progress pages now.
                    this.#deps.cache.setCursor(convId, cursor ?? null, !cursor);
                    return "success";
                }
                if (!cursor) {
                    // Reached the end of the phone's local history for this conversation.
                    this.#deps.cache.setCursor(convId, null, true);
                    return "success";
                }
            }
            // Hit the per-conversation cap — persist the cursor so a later sweep can resume,
            // and log that we stopped short (more history remains on the phone).
            this.#deps.cache.setCursor(convId, cursor ?? null, false);
            this.#deps.logger.info(
                `rcs-listener: backfill cap reached; storedCount=${retainedLogCount(stored)}; ` +
                    `limit=${retainedLogCount(this.#backfillPerConv)}; cursorStored=true; complete=false`
            );
            return "success";
        } catch (e) {
            if (this.#canIngest(generation) && !signal.aborted) {
                this.#deps.logger.warn(
                    `rcs-listener: conversation backfill failed; timeoutMs=${retainedLogTimeoutMs(
                        this.#pageTimeoutMs
                    )}; ` + formatSafeErrorMetadata(e)
                );
                return "failed";
            }
            return "stale";
        }
    }

    /** One backfill page, bounded by time and raw response bytes before JSON parsing. */
    async #fetchPage(
        convId: string,
        cursor: string | undefined,
        pauseSignal: AbortSignal
    ): Promise<UnclassifiedRcsMessagesPage> {
        const base = this.#deps.source.baseUrl();
        const qs = new URLSearchParams({ count: String(BACKFILL_PAGE_SIZE) });
        if (cursor) qs.set("cursor", cursor);
        // The body read is INSIDE the try on purpose: the signal aborts the response stream
        // too, so a page that stalls halfway rejects from the bounded reader, not only fetch().
        try {
            const res = await this.#fetch(
                `${base}/conversations/${encodeURIComponent(convId)}/messages?${qs.toString()}`,
                {
                    headers: { Authorization: `Bearer ${this.#deps.source.secret}` },
                    redirect: "manual",
                    signal: AbortSignal.any([pauseSignal, AbortSignal.timeout(this.#pageTimeoutMs)])
                }
            );
            if (!res.ok) {
                cancelResponseBody(res.body);
                throw new Error(`messages page responded ${res.status}`);
            }
            let value: unknown;
            try {
                if (res.body === undefined) {
                    // Existing injected unit doubles predate standard Response bodies. Native fetch
                    // responses always take the byte-bounded branch below.
                    value = await res.json();
                } else {
                    const text = await readBoundedBackfillText(res, this.#backfillPageMaxBytes);
                    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
                }
            } catch (error) {
                const name = (error as { name?: unknown } | null)?.name;
                if (name === "TimeoutError" || name === "AbortError") throw error;
                // eslint-disable-next-line preserve-caught-error -- Parser/stream causes may contain private sidecar payload details.
                throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
            }
            const page = classifyBackfillPage(value);
            if (!page) throw new Error(INVALID_BACKFILL_PAGE_MESSAGE);
            return page;
        } catch (e) {
            // Re-tag our own abort so the caller's log says "wedged", not a bare "fetch failed".
            const name = (e as { name?: unknown } | null)?.name;
            if (name === "TimeoutError" || name === "AbortError") {
                // eslint-disable-next-line preserve-caught-error -- Transport abort causes may expose URLs or private runtime details.
                throw new Error(`messages page timed out after ${this.#pageTimeoutMs}ms — sidecar or phone wedged`);
            }
            throw e;
        }
    }

    #sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            let timer: NodeJS.Timeout | null = null;
            const finish = (): void => {
                if (timer) clearTimeout(timer);
                timer = null;
                if (this.#wakeLoop === finish) this.#wakeLoop = null;
                resolve();
            };
            timer = setTimeout(finish, ms);
            timer.unref?.();
            this.#wakeLoop = finish;
        });
    }
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

function retainedLogCount(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, RCS_RETAINED_LOG_COUNT_MAX);
}

/** A count read from the RCS cache, or 0 when it cannot be read or is not a count. */
function cacheCount(read: () => number): number {
    try {
        const count = read();
        return Number.isSafeInteger(count) && count >= 0 ? count : 0;
    } catch {
        return 0;
    }
}

function retainedLogTimeoutMs(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, RCS_RETAINED_LOG_TIMEOUT_MS_MAX);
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

import path from "node:path";
import { types as utilTypes } from "node:util";
import { formatStartupCause } from "../bootstrap/startupFailure";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import {
    isRcsAttemptGuid,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../rcs/rcsAttemptCorrelation";
import { IdempotencyCache, type IdempotencyPersistence } from "./IdempotencyCache";
import { isFaceTimeLinkSuccessMarker } from "../private-api/FaceTimeLinkCreator";
import { isFaceTimeCallStartSuccessMarker } from "../private-api/FaceTimeCallStarter";
import { isValidIMessageTextAcknowledgement } from "../private-api/IMessageTextSender";
import {
    SqliteIdempotencyStore,
    type IdempotencyReplayValueContext,
    type SendLedgerShape
} from "./SqliteIdempotencyStore";

/**
 * The shared client-send ledger stays above the RCS cache's 50,000-message window. Most confirmed
 * sends from the app now keep 90-day replay windows, so a busy phone can still fill it. When the
 * ledger is full, the oldest confirmed sends are forgotten first, so a phone retrying a send that old
 * could send it twice. New sends are refused only when the ledger is full of unfinished or unknown
 * sends, which need operator review.
 * Scheduled sends use their separate default-sized ledger below.
 */
export const SEND_IDEMPOTENCY_MAX_ENTRIES = 65_536;

function ownReplayValues(value: unknown): ReadonlyMap<string, unknown> | null {
    try {
        if (
            value === null ||
            typeof value !== "object" ||
            utilTypes.isProxy(value) ||
            Array.isArray(value) ||
            Object.getPrototypeOf(value) !== Object.prototype
        ) {
            return null;
        }
        const values = new Map<string, unknown>();
        for (const key of Reflect.ownKeys(value)) {
            if (typeof key !== "string") return null;
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor?.enumerable || !("value" in descriptor)) return null;
            values.set(key, descriptor.value);
        }
        return values;
    } catch {
        return null;
    }
}

function hasOnly(values: ReadonlyMap<string, unknown>, keys: readonly string[]): boolean {
    return values.size === keys.length && keys.every(key => values.has(key));
}

function isSendReplayValue(value: unknown, context: IdempotencyReplayValueContext): boolean {
    const values = ownReplayValues(value);
    if (!values) return false;
    const guid = values.get("guid");
    const tempGuid = values.get("tempGuid");
    const viaPrivateApi = values.get("viaPrivateApi");
    const attemptGuid = values.get("attemptGuid");
    const clientAttemptGeneration = values.get("clientAttemptGeneration");
    const validGeneration =
        typeof clientAttemptGeneration === "number" &&
        Number.isInteger(clientAttemptGeneration) &&
        clientAttemptGeneration >= 1 &&
        clientAttemptGeneration <= RCS_CLIENT_ATTEMPT_GENERATION_MAX;
    const validTempGuid =
        typeof tempGuid === "string" &&
        tempGuid.length > 0 &&
        Buffer.byteLength(tempGuid, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
        Buffer.from(tempGuid, "utf8").toString("utf8") === tempGuid;
    const exactAttemptOwner = isRcsAttemptGuid(attemptGuid) && attemptGuid === context.token;
    const exactLogicalOwner = values.has("tempGuid") ? tempGuid === context.key : guid === context.key;
    return (
        isFaceTimeLinkSuccessMarker(value) ||
        isFaceTimeCallStartSuccessMarker(value) ||
        (hasOnly(values, ["groupRenameAccepted"]) && values.get("groupRenameAccepted") === true) ||
        (hasOnly(values, ["viaPrivateApi"]) && typeof viaPrivateApi === "boolean") ||
        (hasOnly(values, ["guid", "viaPrivateApi"]) &&
            (guid === undefined || (typeof guid === "string" && guid.length > 0)) &&
            typeof viaPrivateApi === "boolean") ||
        (hasOnly(values, ["guid"]) && typeof guid === "string" && guid.length > 0) ||
        (hasOnly(values, ["guid", "tempGuid", "viaPrivateApi"]) &&
            isValidIMessageTextAcknowledgement(guid) &&
            validTempGuid &&
            tempGuid === context.key &&
            guid !== tempGuid &&
            viaPrivateApi === true) ||
        (hasOnly(values, ["guid", "viaPrivateApi", "attemptGuid"]) &&
            typeof guid === "string" &&
            guid.length > 0 &&
            viaPrivateApi === false &&
            exactLogicalOwner &&
            exactAttemptOwner) ||
        (hasOnly(values, ["guid", "attemptGuid"]) &&
            typeof guid === "string" &&
            guid.length > 0 &&
            exactLogicalOwner &&
            exactAttemptOwner) ||
        (hasOnly(values, ["guid", "tempGuid", "attemptGuid"]) &&
            typeof guid === "string" &&
            guid.length > 0 &&
            validTempGuid &&
            exactLogicalOwner &&
            exactAttemptOwner) ||
        (hasOnly(values, ["guid", "viaPrivateApi", "attemptGuid", "clientAttemptGeneration"]) &&
            typeof guid === "string" &&
            guid.length > 0 &&
            viaPrivateApi === false &&
            exactLogicalOwner &&
            exactAttemptOwner &&
            validGeneration) ||
        (hasOnly(values, ["guid", "attemptGuid", "clientAttemptGeneration"]) &&
            typeof guid === "string" &&
            guid.length > 0 &&
            exactLogicalOwner &&
            exactAttemptOwner &&
            validGeneration) ||
        (hasOnly(values, ["guid", "tempGuid", "attemptGuid", "clientAttemptGeneration"]) &&
            typeof guid === "string" &&
            guid.length > 0 &&
            validTempGuid &&
            exactLogicalOwner &&
            exactAttemptOwner &&
            validGeneration)
    );
}

function isScheduledReplayValue(value: unknown): boolean {
    const values = ownReplayValues(value);
    return Boolean(values && hasOnly(values, ["accepted"]) && values.get("accepted") === true);
}

export interface SendIdempotencyCompositionOptions {
    readonly directory: string;
    readonly ttlMs: number;
    /** Deterministic clock seam for durable expiry/restart tests. */
    readonly now?: () => number;
    /** Gets one warning for each send-history file that could not be opened. Production passes it. */
    readonly logger?: Logger;
}

export interface SendIdempotencyComposition {
    /** Shared by ordinary sends and streamed attachment uploads. */
    readonly send: IdempotencyCache<unknown>;
    /** Isolated so a client-selected key cannot collide with a scheduled occurrence. */
    readonly scheduled: IdempotencyCache<unknown>;
    readonly service: Service;
    /** Row counts of the shared client-send ledger by state, or null while its file is unavailable. */
    readonly sendLedger: () => SendLedgerShape | null;
    /** Idempotent emergency cleanup for failures outside Supervisor ownership. */
    close(): void;
}

/**
 * Stands in for a send-history file that could not be opened. It refuses every send, so nothing is
 * sent without a send history.
 */
function unavailableSendHistory(): IdempotencyPersistence<unknown> {
    const refuse = (): never => {
        throw new Error("send history is unavailable");
    };
    return {
        load: () => [],
        lookup: refuse,
        reserve: refuse,
        settleProvisional: refuse,
        settleSuccess: refuse,
        settleFailure: refuse,
        remove: refuse,
        isOpen: () => false,
        close: () => {}
    };
}

/**
 * Own both durable send-deduplication databases as one lifecycle unit. Each file is opened on its
 * own. A file that cannot be opened no longer stops Gator: its sends are refused (or, for scheduled
 * messages, wait) until Gator restarts with a working file, and the send-idempotency row is Degraded.
 * Both constructors close a half-opened file before they throw.
 */
export function composeSendIdempotency(options: SendIdempotencyCompositionOptions): SendIdempotencyComposition {
    const storeOptions = { now: options.now, logger: options.logger };
    let sendHistoryFailed = false;
    let send: IdempotencyCache<unknown>;
    let sendStore: SqliteIdempotencyStore<unknown> | undefined;
    try {
        sendStore = new SqliteIdempotencyStore<unknown>(
            path.join(options.directory, "send-idempotency.db"),
            isSendReplayValue,
            storeOptions
        );
        send = new IdempotencyCache<unknown>({
            ttlMs: options.ttlMs,
            maxEntries: SEND_IDEMPOTENCY_MAX_ENTRIES,
            now: options.now,
            persistence: sendStore
        });
    } catch (error) {
        // A cache constructor that failed has already closed the store it was given.
        sendStore = undefined;
        sendHistoryFailed = true;
        options.logger?.warn(
            "send history: send-idempotency.db could not be opened, so sends from phones are refused " +
                "(receiving messages still works) until Gator restarts with a working file; " +
                formatStartupCause(error)
        );
        send = new IdempotencyCache<unknown>({
            ttlMs: options.ttlMs,
            maxEntries: SEND_IDEMPOTENCY_MAX_ENTRIES,
            now: options.now,
            persistence: unavailableSendHistory()
        });
    }

    let scheduledHistoryFailed = false;
    let scheduled: IdempotencyCache<unknown>;
    try {
        scheduled = new IdempotencyCache<unknown>({
            ttlMs: options.ttlMs,
            now: options.now,
            persistence: new SqliteIdempotencyStore<unknown>(
                path.join(options.directory, "scheduled-send-idempotency.db"),
                isScheduledReplayValue,
                storeOptions
            )
        });
    } catch (error) {
        scheduledHistoryFailed = true;
        options.logger?.warn(
            "send history: scheduled-send-idempotency.db could not be opened, so scheduled messages wait and " +
                "stay pending until Gator restarts with a working file; " +
                formatStartupCause(error)
        );
        scheduled = new IdempotencyCache<unknown>({
            ttlMs: options.ttlMs,
            now: options.now,
            persistence: unavailableSendHistory()
        });
    }

    let closeRequested = false;
    const close = (): void => {
        closeRequested = true;
        let firstError: unknown;
        try {
            scheduled.close();
        } catch (error) {
            firstError = error;
        }
        try {
            send.close();
        } catch (error) {
            firstError ??= error;
        }
        if (firstError !== undefined) throw firstError;
    };
    const health = (): HealthStatus => {
        if (!closeRequested && (sendHistoryFailed || scheduledHistoryFailed)) {
            return {
                ok: false,
                detail: "Send idempotency persistence is unavailable for some sends; they are refused or paused",
                classification: { state: "degraded", requirement: "required" }
            };
        }
        return !closeRequested && send.isPersistenceAvailable() && scheduled.isPersistenceAvailable()
            ? {
                  ok: true,
                  detail: "Send idempotency persistence is active",
                  classification: { state: "healthy", requirement: "required" }
              }
            : {
                  ok: false,
                  detail: "Send idempotency persistence is unavailable",
                  classification: { state: "unhealthy", requirement: "required" }
              };
    };

    const sendLedger = (): SendLedgerShape | null =>
        sendStore !== undefined && sendStore.isOpen() ? sendStore.shape() : null;

    return {
        send,
        scheduled,
        service: {
            name: "send-idempotency",
            start() {},
            stop: close,
            health
        },
        sendLedger,
        close
    };
}

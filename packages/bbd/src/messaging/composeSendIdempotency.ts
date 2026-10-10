import path from "node:path";
import { types as utilTypes } from "node:util";
import type { HealthStatus, Service } from "../core/lifecycle";
import {
    isRcsAttemptGuid,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../rcs/rcsAttemptCorrelation";
import { IdempotencyCache } from "./IdempotencyCache";
import { isFaceTimeLinkSuccessMarker } from "../private-api/FaceTimeLinkCreator";
import { isFaceTimeCallStartSuccessMarker } from "../private-api/FaceTimeCallStarter";
import { isValidIMessageTextAcknowledgement } from "../private-api/IMessageTextSender";
import { SqliteIdempotencyStore, type IdempotencyReplayValueContext } from "./SqliteIdempotencyStore";

/**
 * The shared client-send ledger stays above the RCS cache's 50,000-message window. Most confirmed
 * sends from the app now keep 90-day replay windows, so a busy phone can still fill it. When the
 * ledger is full, the confirmed sends closest to expiry are forgotten first. New sends are refused
 * only when the ledger is full of unfinished or unknown sends, which need operator review.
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
}

export interface SendIdempotencyComposition {
    /** Shared by ordinary sends and streamed attachment uploads. */
    readonly send: IdempotencyCache<unknown>;
    /** Isolated so a client-selected key cannot collide with a scheduled occurrence. */
    readonly scheduled: IdempotencyCache<unknown>;
    readonly service: Service;
    /** Idempotent emergency cleanup for failures outside Supervisor ownership. */
    close(): void;
}

/** Own both durable send-deduplication databases as one lifecycle unit. */
export function composeSendIdempotency(options: SendIdempotencyCompositionOptions): SendIdempotencyComposition {
    const sendStore = new SqliteIdempotencyStore<unknown>(
        path.join(options.directory, "send-idempotency.db"),
        isSendReplayValue
    );
    const send = new IdempotencyCache<unknown>({
        ttlMs: options.ttlMs,
        maxEntries: SEND_IDEMPOTENCY_MAX_ENTRIES,
        persistence: sendStore,
        now: options.now
    });

    let scheduled: IdempotencyCache<unknown>;
    let scheduledStore: SqliteIdempotencyStore<unknown>;
    try {
        scheduledStore = new SqliteIdempotencyStore<unknown>(
            path.join(options.directory, "scheduled-send-idempotency.db"),
            isScheduledReplayValue
        );
        scheduled = new IdempotencyCache<unknown>({
            ttlMs: options.ttlMs,
            persistence: scheduledStore,
            now: options.now
        });
    } catch (error) {
        // Preserve the scheduled-cache construction failure while releasing the first database.
        try {
            send.close();
        } catch {
            // The construction failure is the startup authority.
        }
        throw error;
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
    const health = (): HealthStatus =>
        !closeRequested && sendStore.isOpen() && scheduledStore.isOpen()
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

    return {
        send,
        scheduled,
        service: {
            name: "send-idempotency",
            start() {},
            stop: close,
            health
        },
        close
    };
}

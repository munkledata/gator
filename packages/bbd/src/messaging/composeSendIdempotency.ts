import path from "node:path";
import { types as utilTypes } from "node:util";
import type { HealthStatus, Service } from "../core/lifecycle";
import { IdempotencyCache } from "./IdempotencyCache";
import { SqliteIdempotencyStore } from "./SqliteIdempotencyStore";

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

function isSendReplayValue(value: unknown): boolean {
    const values = ownReplayValues(value);
    if (!values) return false;
    const guid = values.get("guid");
    const viaPrivateApi = values.get("viaPrivateApi");
    return (
        (hasOnly(values, ["viaPrivateApi"]) && typeof viaPrivateApi === "boolean") ||
        (hasOnly(values, ["guid", "viaPrivateApi"]) &&
            (guid === undefined || (typeof guid === "string" && guid.length > 0)) &&
            typeof viaPrivateApi === "boolean") ||
        (hasOnly(values, ["guid"]) && typeof guid === "string" && guid.length > 0)
    );
}

function isScheduledReplayValue(value: unknown): boolean {
    const values = ownReplayValues(value);
    return Boolean(values && hasOnly(values, ["accepted"]) && values.get("accepted") === true);
}

export interface SendIdempotencyCompositionOptions {
    readonly directory: string;
    readonly ttlMs: number;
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
export function composeSendIdempotency(
    options: SendIdempotencyCompositionOptions
): SendIdempotencyComposition {
    const sendStore = new SqliteIdempotencyStore<unknown>(
        path.join(options.directory, "send-idempotency.db"),
        isSendReplayValue
    );
    const send = new IdempotencyCache<unknown>({
        ttlMs: options.ttlMs,
        persistence: sendStore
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
            persistence: scheduledStore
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

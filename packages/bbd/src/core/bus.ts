/**
 * A small, strongly-typed event bus.
 *
 * Replaces the legacy `Server().emitMessage(type, data, priority)` multiplexer
 * and the ~8 near-identical `startChatListeners` fan-out handlers. Producers
 * (the DB/detection layer) emit one normalized domain event; sinks (Socket.IO,
 * FCM, webhooks) subscribe. The event-name → payload mapping is a compile-time
 * type, so a typo or a wrong payload shape is a build error, not a runtime one.
 *
 * A misbehaving listener is isolated: it cannot break the fan-out to the other
 * sinks (the legacy code had no such guarantee). Listener errors are routed to an
 * optional `onError` hook instead of propagating.
 */

import { writeSafeConsoleError } from "./safeError";

export type EventMap = Record<string, unknown>;
/**
 * A listener's return value is ignored, except that a returned promise is
 * observed so a rejection can be sent to the bus error handler.
 *
 * `unknown` deliberately preserves compatibility with existing expression
 * callbacks (for example, `value => array.push(value)`) while also allowing
 * async callbacks without requiring callers to discard their promise.
 */
export type Listener<T> = (payload: T) => unknown;
export type Unsubscribe = () => void;

export interface EventBusDrainOptions {
    /** Maximum time to wait. A drain never waits without a finite deadline. */
    timeoutMs: number;
    /** Cancels only the wait; JavaScript promises already running cannot be forcibly cancelled. */
    signal?: AbortSignal;
}

export type EventBusDrainResult =
    | { status: "drained"; pending: 0 }
    | { status: "timed-out" | "cancelled"; pending: number };

const MAX_TIMER_DELAY_MS = 2_147_483_647;

// Constraint is `object` (not `EventMap`) so an `interface DomainEvents { … }`
// works as the event map — interfaces are not assignable to `Record<string,
// unknown>` in TypeScript, but they are objects.
export class EventBus<M extends object = EventMap> {
    readonly #listeners = new Map<keyof M, Set<Listener<never>>>();
    readonly #pending = new Set<Promise<void>>();
    readonly #onError: (event: keyof M, error: unknown) => unknown;

    constructor(onError?: (event: keyof M, error: unknown) => unknown) {
        this.#onError =
            onError ??
            ((_event, error) => {
                // Default: don't let a listener failure escape the bus.
                writeSafeConsoleError("event-listener-failed", error);
            });
    }

    /** Subscribe to an event. Returns an unsubscribe function. */
    on<K extends keyof M>(event: K, listener: Listener<M[K]>): Unsubscribe {
        let set = this.#listeners.get(event);
        if (!set) {
            set = new Set();
            this.#listeners.set(event, set);
        }
        set.add(listener as Listener<never>);
        return () => this.off(event, listener);
    }

    /** Subscribe to the next occurrence only. */
    once<K extends keyof M>(event: K, listener: Listener<M[K]>): Unsubscribe {
        const wrapped: Listener<M[K]> = (payload) => {
            this.off(event, wrapped);
            return listener(payload);
        };
        return this.on(event, wrapped);
    }

    off<K extends keyof M>(event: K, listener: Listener<M[K]>): void {
        const set = this.#listeners.get(event);
        if (!set) return;
        set.delete(listener as Listener<never>);
        if (set.size === 0) this.#listeners.delete(event);
    }

    /** Emit an event to all current listeners, isolating per-listener failures. */
    emit<K extends keyof M>(event: K, payload: M[K]): void {
        const set = this.#listeners.get(event);
        if (!set || set.size === 0) return;
        // Snapshot so a listener that (un)subscribes during dispatch is safe.
        for (const listener of [...set]) {
            try {
                const result = (listener as Listener<M[K]>)(payload);
                if (this.#isPromiseLike(result)) {
                    // Keep emit synchronous and preserve registration-order
                    // invocation, but always observe an async rejection.
                    this.#trackPromise(event, result);
                }
            } catch (e) {
                this.#reportError(event, e);
            }
        }
    }

    /**
     * Wait for all currently accepted listener promises, including work emitted
     * by those listeners before they settle. The deadline/abort signal stops the
     * wait, not the underlying work, and the result reports what remains.
     */
    async drain(options: EventBusDrainOptions): Promise<EventBusDrainResult> {
        const { timeoutMs, signal } = options;
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
            throw new RangeError(`EventBus drain timeoutMs must be between 0 and ${MAX_TIMER_DELAY_MS}`);
        }
        if (this.#pending.size === 0) return { status: "drained", pending: 0 };
        if (signal?.aborted) return { status: "cancelled", pending: this.#pending.size };
        if (timeoutMs === 0) return { status: "timed-out", pending: this.#pending.size };

        let stopWaiting!: (status: "timed-out" | "cancelled") => void;
        const stopped = new Promise<"timed-out" | "cancelled">((resolve) => {
            stopWaiting = resolve;
        });
        const timeout = setTimeout(() => stopWaiting("timed-out"), timeoutMs);
        const onAbort = (): void => stopWaiting("cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            // A listener can emit more work while its own promise is settling.
            // Re-snapshot until the live set is empty instead of draining only
            // the promises that happened to exist when drain() was called.
            while (this.#pending.size > 0) {
                const outcome = await Promise.race([
                    Promise.all([...this.#pending]).then(() => "settled" as const),
                    stopped
                ]);
                if (outcome !== "settled") {
                    const pending = this.#pending.size;
                    return pending === 0 ? { status: "drained", pending: 0 } : { status: outcome, pending };
                }
            }
            return { status: "drained", pending: 0 };
        } finally {
            clearTimeout(timeout);
            signal?.removeEventListener("abort", onAbort);
        }
    }

    #trackPromise(event: keyof M, result: PromiseLike<unknown>): void {
        const tracked: Promise<void> = Promise.resolve(result).then(
            () => {
                this.#pending.delete(tracked);
            },
            (error) => {
                this.#reportError(event, error);
                this.#pending.delete(tracked);
            }
        );
        this.#pending.add(tracked);
    }

    #isPromiseLike(value: unknown): value is PromiseLike<unknown> {
        if ((typeof value !== "object" || value === null) && typeof value !== "function") {
            return false;
        }
        return typeof (value as { then?: unknown }).then === "function";
    }

    #reportError(event: keyof M, error: unknown): void {
        try {
            const result = this.#onError(event, error);
            if (this.#isPromiseLike(result)) {
                void Promise.resolve(result).catch((handlerError) => {
                    this.#logErrorHandlerFailure(handlerError);
                });
            }
        } catch (handlerError) {
            this.#logErrorHandlerFailure(handlerError);
        }
    }

    #logErrorHandlerFailure(handlerError: unknown): void {
        // An error reporter must not turn an already-observed listener failure
        // into a new thrown error or unhandled rejection.
        writeSafeConsoleError("event-error-handler-failed", handlerError);
    }

    listenerCount<K extends keyof M>(event: K): number {
        return this.#listeners.get(event)?.size ?? 0;
    }

    clear(): void {
        this.#listeners.clear();
    }
}

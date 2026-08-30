import { type Result, err, ok } from "../core/result";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { types as utilTypes } from "node:util";
import type { NotificationProvider } from "./NotificationProvider";
import { FcmProvider, type FcmProviderStatus } from "./FcmProvider";
import type { FcmServiceAccount } from "./fcm/serviceAccount";
import { isDeadTargetError } from "./pushErrors";
import type { Device, NotificationPayload, ProviderName } from "./types";

export interface DeliveryResult {
    device: Device;
    result: Result<void, Error>;
}

interface AdmittedProviderResult {
    result: Result<void, Error>;
    dead: boolean;
}

export interface NotificationRegistryOptions {
    /**
     * Called once per snapshotted registration whose delivery target failed permanently (HTTP
     * 404/410 — see {@link isDeadTargetError}). Duplicate registrations share one send, but every
     * row is removed so a phone that uninstalled / rotated its token stops being pushed to forever.
     * A store error is logged and never allowed to block cleanup of the remaining rows or targets.
     */
    onDeadDevice?: (device: Device) => void | Promise<void>;
    /** Bounded shutdown drain. Tests shorten it for deliberately stalled cleanup seams. */
    stopTimeoutMs?: number;
}

const DEFAULT_STOP_TIMEOUT_MS = 750;
const MAX_STOP_TIMEOUT_MS = 2_000;
const UNEXPECTED_PROVIDER_FAILURE_MESSAGE = "push provider failed unexpectedly";

export type NotificationRegistryPhase = "open" | "stopping" | "stopped";

/** Provider-, target-, count-, and error-free lifecycle ownership for notification health. */
export interface NotificationRegistryStatus {
    phase: NotificationRegistryPhase;
    hasCurrentWork: boolean;
    hasRetiredWork: boolean;
}

/**
 * Routes notifications to providers by each device's `provider` discriminator.
 *
 * This is the generalization of the legacy single FCM sink: the producer emits one
 * normalized payload, and the registry fans it out, sending each device through its
 * own provider. A device with no registered provider is logged and reported, never
 * thrown — one bad device can't break delivery to the rest.
 */
export class NotificationRegistry {
    readonly #providers = new Map<ProviderName, NotificationProvider<Device>>();
    readonly #logger: Logger;
    readonly #onDeadDevice?: (device: Device) => void | Promise<void>;
    readonly #stopTimeoutMs: number;
    #running = true;
    #generation = 1;
    #tasks = new Set<Promise<unknown>>();
    readonly #allTasks = new Set<Promise<unknown>>();
    #stopPromise: Promise<void> | null = null;
    #stopAdmission = false;
    #phase: NotificationRegistryPhase = "open";

    constructor(logger: Logger, options: NotificationRegistryOptions = {}) {
        this.#logger = logger.child({ component: "NotificationRegistry" });
        this.#onDeadDevice = options.onDeadDevice;
        this.#stopTimeoutMs = boundedStopTimeout(options.stopTimeoutMs);
    }

    register<D extends Device>(provider: NotificationProvider<D>): this {
        this.#providers.set(provider.name, provider);
        return this;
    }

    has(name: ProviderName): boolean {
        return this.#providers.has(name);
    }

    providerNames(): ProviderName[] {
        return [...this.#providers.keys()];
    }

    /** Re-open registry/provider admission after an explicit stop. Fresh providers own fresh generations. */
    start(): void {
        if (this.#stopAdmission) return;
        if (this.#running) return;
        this.#running = true;
        this.#generation += 1;
        const generation = this.#generation;
        this.#tasks = new Set();
        this.#stopPromise = null;
        this.#phase = "open";
        for (const provider of this.#providers.values()) {
            if (!this.#isActive(generation)) return;
            provider.start?.();
            if (!this.#isActive(generation)) return;
        }
    }

    /**
     * Close dispatch admission synchronously, then start every provider stop boundary before
     * awaiting any of them. Failures are isolated and summarized with counts only.
     */
    stop(): Promise<void> {
        if (!this.#running) return this.#stopPromise ?? Promise.resolve();
        this.#running = false;
        this.#generation += 1;
        const stopGeneration = this.#generation;
        const providers = [...this.#providers.values()];
        const tasks = [...this.#tasks];
        this.#phase = "stopping";
        let resolveStop!: () => void;
        let rejectStop!: (reason: unknown) => void;
        // Publish the exact barrier before invoking provider callbacks. Reentrant stop callers share
        // it, while reentrant start calls cannot reopen admission during this synchronous boundary.
        const stopPromise = new Promise<void>((resolve, reject) => {
            resolveStop = resolve;
            rejectStop = reject;
        });
        this.#stopPromise = stopPromise;

        let stops: Promise<void>[];
        this.#stopAdmission = true;
        try {
            stops = providers.map(provider => {
                try {
                    const stopping = provider.stop?.();
                    // A provider can call registry.stop() reentrantly. Never make the barrier wait
                    // on itself when that exact promise is returned from the provider boundary.
                    return stopping === stopPromise ? Promise.resolve() : Promise.resolve(stopping);
                } catch (error) {
                    return Promise.reject(error);
                }
            });
        } finally {
            this.#stopAdmission = false;
        }

        void this.#finishStop(stops, tasks, providers.length).then(
            () => {
                this.#completeStop(stopPromise, stopGeneration);
                resolveStop();
            },
            error => {
                this.#completeStop(stopPromise, stopGeneration);
                rejectStop(error);
            }
        );
        return stopPromise;
    }

    async #finishStop(stops: Promise<void>[], tasks: Promise<unknown>[], providerCount: number): Promise<void> {
        let providerFailures = 0;
        const providersSettled = Promise.allSettled(stops).then(results => {
            const failed = results.filter(result => result.status === "rejected").length;
            providerFailures = failed;
            if (failed === 0) return;
            this.#logSafely(
                "warn",
                () => `push provider stop incomplete; failedCount=${failed}; providerCount=${providerCount}`
            );
        });
        // allSettled owns late provider/task rejections even when the finite drain wins the race.
        const settled = Promise.all([providersSettled, Promise.allSettled(tasks)]);
        let timer: NodeJS.Timeout | undefined;
        try {
            const outcome = await Promise.race([
                settled.then(() => "settled" as const),
                new Promise<"timed_out">(resolve => {
                    timer = setTimeout(() => resolve("timed_out"), this.#stopTimeoutMs);
                })
            ]);
            if (outcome === "timed_out") {
                this.#logSafely(
                    "warn",
                    () =>
                        `push registry stop drain incomplete; providerCount=${providerCount}; continuationCount=${tasks.length}`
                );
                throw new Error("push registry shutdown did not complete");
            }
        } finally {
            if (timer) clearTimeout(timer);
        }
        if (providerFailures > 0) throw new Error("push provider shutdown did not complete");
    }

    /**
     * Best-effort pre-warm for providers that support it (FCM mints its OAuth token off the send
     * hot path, so the first real push after an idle stretch doesn't wait on a token exchange).
     * Called at boot; a failure is swallowed — the first send falls back to on-demand minting.
     */
    warmUp(): Promise<void> {
        if (!this.#running) return Promise.resolve();
        const generation = this.#generation;
        const tasks = this.#tasks;
        // Defer provider invocation one microtask so this accepted aggregate is visible to stop()
        // before any provider callback can re-enter lifecycle code. The admitting generation owns
        // every callback, so a stop/restart before this turn cannot warm the replacement providers.
        const task = Promise.resolve().then(async () => {
            const warming: Promise<void>[] = [];
            for (const provider of this.#providers.values()) {
                if (!this.#isActive(generation)) break;
                warming.push(Promise.resolve(provider.warmUp?.()).catch(() => undefined));
            }
            await Promise.all(warming);
        });
        return this.#track(tasks, task);
    }

    status(): NotificationRegistryStatus {
        const currentTaskCount = this.#tasks.size;
        return {
            phase: this.#phase,
            hasCurrentWork: currentTaskCount > 0,
            hasRetiredWork: this.#allTasks.size > currentTaskCount
        };
    }

    /** Narrow production bridge; an alternate/malformed `fcm` provider fails closed as unavailable. */
    fcmStatus(credentials: FcmServiceAccount | null): FcmProviderStatus | null {
        const provider = this.#providers.get("fcm");
        return provider instanceof FcmProvider ? provider.status(credentials) : null;
    }

    /** Deliver a payload to many devices concurrently, routing each to its provider. */
    dispatch(devices: readonly Device[], payload: NotificationPayload): Promise<DeliveryResult[]> {
        const generation = this.#generation;
        if (!this.#running) return Promise.resolve(stoppedDeliveries(devices));
        const tasks = this.#tasks;
        // Dedup by SEND TARGET (FCM token / web-push endpoint), not device id: the app re-registers
        // the same token under a fresh row on every boot, so without this one message would fire one
        // push PER row (a phone seen thousands of times → thousands of duplicate notifications).
        // Belt-and-suspenders with the register-device token dedup — the registry never double-sends.
        const task = Promise.resolve().then(() =>
            Promise.all(
                groupByTarget(devices).map(async ({ representative: device, registrations }): Promise<DeliveryResult> => {
                    if (!this.#isActive(generation)) return stoppedDelivery(device);
                    const provider = this.#providers.get(device.provider);
                    if (!provider) {
                        const e = new Error(`no provider registered for "${device.provider}" (device ${device.id})`);
                        this.#logSafely(
                            "warn",
                            () =>
                                `push delivery unavailable; provider=${safeProviderLabel(device.provider)} target_state=live`
                        );
                        return { device, result: err(e) };
                    }
                    let admitted: AdmittedProviderResult;
                    try {
                        admitted = admitProviderResult(await provider.send(device, payload));
                    } catch {
                        // Providers promise Result rather than rejection. Contain contract violations
                        // as live failures; thrown data is neither reflected nor trusted as dead-target proof.
                        admitted = unexpectedProviderFailure();
                    }
                    const { result, dead } = admitted;
                    // A stop (or stop/start) after admission owns this continuation. Never log or prune
                    // from the stale generation, even if an injected provider ignores its own abort.
                    if (!this.#isActive(generation)) return stoppedDelivery(device);
                    if (!result.ok) {
                        // WARN, not debug. For a backgrounded app push is the ONLY delivery path, so a
                        // failure here is a notification the user never receives — but at `debug` (which
                        // the file/console sinks drop) a 100%-failing FCM config produced NO visible log
                        // at all. "Push stopped working" was then undiagnosable from the server side:
                        // every layer reported success and the only real signal was invisible. A dead
                        // target is the one exception — it is expected, self-healing (pruned just below),
                        // and would otherwise warn on every message until the prune lands.
                        const providerLabel = safeProviderLabel(device.provider);
                        this.#logSafely(dead ? "debug" : "warn", () =>
                            `push delivery failed; provider=${providerLabel} target_state=${
                                dead ? "dead" : "live"
                            }; ${formatSafeErrorMetadata(result.error)}`
                        );
                        // Prune every snapshotted row for a permanently-dead target (404/410). Delivery
                        // is deduplicated by target, so removing only the representative would leave the
                        // other historical rows retrying the same dead token on later messages.
                        if (dead) {
                            if (!this.#isActive(generation)) return stoppedDelivery(device);
                            this.#logSafely(
                                "info",
                                () =>
                                    `push dead target prune started; provider=${providerLabel} target_state=dead; ${formatSafeErrorMetadata(
                                        result.error
                                    )}`
                            );
                            if (!this.#isActive(generation)) return stoppedDelivery(device);
                            for (const registration of registrations) {
                                if (!this.#isActive(generation)) return stoppedDelivery(device);
                                try {
                                    await this.#onDeadDevice?.(registration);
                                } catch (error) {
                                    if (!this.#isActive(generation)) return stoppedDelivery(device);
                                    this.#logSafely(
                                        "warn",
                                        () =>
                                            `push dead target prune failed; provider=${providerLabel} target_state=dead; ${formatSafeErrorMetadata(
                                                error
                                            )}`
                                    );
                                }
                                if (!this.#isActive(generation)) return stoppedDelivery(device);
                            }
                        }
                    }
                    return { device, result };
                })
            )
        );
        return this.#track(tasks, task);
    }

    #track<T>(tasks: Set<Promise<unknown>>, task: Promise<T>): Promise<T> {
        tasks.add(task);
        this.#allTasks.add(task);
        void task.then(
            () => {
                tasks.delete(task);
                this.#allTasks.delete(task);
            },
            () => {
                tasks.delete(task);
                this.#allTasks.delete(task);
            }
        );
        return task;
    }

    #completeStop(stopPromise: Promise<void>, stopGeneration: number): void {
        if (
            this.#stopPromise === stopPromise &&
            !this.#running &&
            this.#generation === stopGeneration &&
            this.#phase === "stopping"
        ) {
            this.#phase = "stopped";
        }
    }

    #logSafely(level: "debug" | "info" | "warn", buildMessage: () => string): void {
        try {
            this.#logger[level](buildMessage());
        } catch {
            // Diagnostics must never own delivery, cleanup, or shutdown control flow.
        }
    }

    #isActive(generation: number): boolean {
        return this.#running && this.#generation === generation;
    }
}

function stoppedDeliveries(devices: readonly Device[]): DeliveryResult[] {
    return groupByTarget(devices).map(({ representative: device }) => stoppedDelivery(device));
}

function stoppedDelivery(device: Device): DeliveryResult {
    return { device, result: err(new Error("notification registry is stopped")) };
}

function boundedStopTimeout(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value)) return DEFAULT_STOP_TIMEOUT_MS;
    return Math.max(1, Math.min(MAX_STOP_TIMEOUT_MS, Math.trunc(value)));
}

function admitProviderResult(value: unknown): AdmittedProviderResult {
    if (typeof value !== "object" || value === null || utilTypes.isProxy(value) || Array.isArray(value)) {
        return unexpectedProviderFailure();
    }
    try {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return unexpectedProviderFailure();
        const okProperty = Object.getOwnPropertyDescriptor(value, "ok");
        if (!okProperty || !Object.hasOwn(okProperty, "value")) return unexpectedProviderFailure();
        if (okProperty.value === true) {
            const valueProperty = Object.getOwnPropertyDescriptor(value, "value");
            return valueProperty && Object.hasOwn(valueProperty, "value") && valueProperty.value === undefined
                ? { result: ok(undefined), dead: false }
                : unexpectedProviderFailure();
        }
        if (okProperty.value === false) {
            const errorProperty = Object.getOwnPropertyDescriptor(value, "error");
            const errorValue = errorProperty && Object.hasOwn(errorProperty, "value") ? errorProperty.value : undefined;
            if (
                typeof errorValue !== "object" ||
                errorValue === null ||
                utilTypes.isProxy(errorValue) ||
                !utilTypes.isNativeError(errorValue)
            ) {
                return unexpectedProviderFailure();
            }
            return { result: err(errorValue), dead: isDeadTargetError(errorValue) };
        }
    } catch {
        // Exotic fulfilled objects have no authority over dispatch or dead-target classification.
    }
    return unexpectedProviderFailure();
}

function unexpectedProviderFailure(): AdmittedProviderResult {
    return { result: err(new Error(UNEXPECTED_PROVIDER_FAILURE_MESSAGE)), dead: false };
}

/** Runtime data is untrusted even though persisted devices are schema-checked. */
function safeProviderLabel(provider: unknown): ProviderName | "unsupported" {
    if (provider === "fcm" || provider === "webpush") return provider;
    return "unsupported";
}

/** A device's unique send target — same token/endpoint = same physical destination. */
function deviceTarget(d: Device): string {
    return d.provider === "fcm" ? `fcm:${d.token}` : `webpush:${d.subscription.endpoint}`;
}

interface DeviceTargetGroup {
    representative: Device;
    registrations: Device[];
}

/** Keep first-target order while retaining every row needed for dead-target cleanup. */
function groupByTarget(devices: readonly Device[]): DeviceTargetGroup[] {
    const groups = new Map<string, DeviceTargetGroup>();
    for (const device of devices) {
        const key = deviceTarget(device);
        const existing = groups.get(key);
        if (existing) {
            existing.registrations.push(device);
            continue;
        }
        groups.set(key, { representative: device, registrations: [device] });
    }
    return [...groups.values()];
}

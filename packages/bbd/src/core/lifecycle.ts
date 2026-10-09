/**
 * Ordered startup/shutdown with rollback.
 *
 * The legacy server starts services as a linear `try/catch-and-continue` script:
 * a failure mid-startup is swallowed and the process keeps running half-
 * initialized, with null fields and no way to recover. The {@link Supervisor}
 * replaces that with explicit ordering and **rollback** — if service N fails to start, the
 * partially started N and services 1..N-1 are stopped in reverse order. Startup returns an `err`,
 * so the daemon never lingers in a partially constructed state.
 */

import { type Result, ok, err, toError } from "./result";
import type { Logger } from "./logger";
import type { EventBus } from "./bus";
import { formatSafeErrorMetadata } from "./safeError";

const LIFECYCLE_RETAINED_LOG_COUNT_MAX = 10_000;
const LIFECYCLE_RETAINED_LOG_TIMEOUT_MS_MAX = 60_000;
const HEALTH_CHECK_TIMEOUT_MS = 1_000;
const HEALTH_CHECK_FAILED_DETAIL = "health check failed";
const HEALTH_CHECK_TIMED_OUT_DETAIL = "health check timed out";
const HEALTH_CHECK_DUPLICATE_NAME_DETAIL = "duplicate health reporter name";

function logLifecycleSafely(
    logger: Logger,
    level: "info" | "warn" | "error",
    buildMessage: () => string
): void {
    try {
        const message = buildMessage();
        if (level === "info") logger.info(message);
        else if (level === "warn") logger.warn(message);
        else logger.error(message);
    } catch {
        // Diagnostics are best-effort and must never control resource ownership or teardown.
    }
}

export type HealthRequirement = "required" | "optional";

export type HealthStatus =
    | {
          /** Backward-compatible status for reporters not yet assigned required/optional policy. */
          ok: boolean;
          detail?: string;
          classification?: never;
      }
    | {
          ok: true;
          detail?: string;
          classification: {
              state: "healthy";
              requirement: HealthRequirement;
          };
      }
    | {
          ok: false;
          detail?: string;
          classification: {
              state: "degraded" | "unhealthy";
              requirement: HealthRequirement;
          };
      };

export interface Service {
    readonly name: string;
    start(): Promise<void> | void;
    stop?(): Promise<void> | void;
    health?(): Promise<HealthStatus> | HealthStatus;
}

export interface EventBusDrainServiceOptions {
    /** A short, finite shutdown budget for already-accepted listener work. */
    timeoutMs: number;
    /**
     * Service name exposed to the Supervisor. It reaches lifecycle logs only through the
     * Supervisor's label check (lowercase letters, digits and dashes); anything else logs as "unnamed".
     */
    name?: string;
}

export interface SupervisorOptions {
    /** Quiesce cross-service work before reverse-order teardown begins. */
    beforeStop?: () => Promise<void> | void;
}

/** Fixed failure used when a privacy-sensitive caller needs proof that every stop completed. */
export class LifecycleShutdownIncompleteError extends Error {
    constructor() {
        super("one or more supervised shutdown operations did not complete");
        this.name = "LifecycleShutdownIncompleteError";
    }
}

/**
 * Adapt an EventBus into a shutdown barrier that can be placed between its
 * producers and consumers in the Supervisor's reverse stop order.
 */
export function createEventBusDrainService<M extends object>(
    bus: EventBus<M>,
    logger: Logger,
    options: EventBusDrainServiceOptions
): Service {
    return {
        name: options.name ?? "event-bus-drain",
        start() {},
        async stop() {
            let incomplete = false;
            try {
                const result = await bus.drain({ timeoutMs: options.timeoutMs });
                if (result.status !== "drained") {
                    incomplete = true;
                    logLifecycleSafely(
                        logger,
                        "warn",
                        () =>
                            `lifecycle: event-bus drain; phase=stop; outcome=incomplete; status=${result.status}; ` +
                            `pendingCount=${retainedLifecycleLogCount(result.pending)}; ` +
                            `timeoutMs=${retainedLifecycleLogTimeoutMs(options.timeoutMs)}`
                    );
                }
            } finally {
                // Producers are already stopped at this barrier. Drop subscriber
                // references even on timeout so dependent services can tear down.
                bus.clear();
            }
            if (incomplete) throw new LifecycleShutdownIncompleteError();
        }
    };
}

export class Supervisor {
    readonly #services: readonly Service[];
    readonly #logger: Logger;
    readonly #started: Service[] = [];
    readonly #beforeStop: (() => Promise<void> | void) | undefined;
    #stopOutcomePromise: Promise<boolean> | undefined;

    constructor(services: readonly Service[], logger: Logger, options: SupervisorOptions = {}) {
        this.#services = services;
        this.#logger = logger.child({ component: "Supervisor" });
        this.#beforeStop = options.beforeStop;
    }

    /** Start every service in order. On any failure, roll back and return the error. */
    async start(): Promise<Result<void, Error>> {
        if (this.#started.length === 0) this.#stopOutcomePromise = undefined;
        for (const [index, service] of this.#services.entries()) {
            const serviceOrdinal = retainedLifecycleLogCount(index + 1);
            try {
                logLifecycleSafely(
                    this.#logger,
                    "info",
                    () =>
                        `lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=${serviceOrdinal}`
                );
                // A start hook may acquire resources before its returned Promise rejects. Own the
                // service before awaiting it so the existing reverse rollback also cleans that
                // partially started service; an absent stop hook remains a safe no-op.
                this.#started.push(service);
                await service.start();
            } catch (e) {
                const error = toError(e);
                logLifecycleSafely(
                    this.#logger,
                    "error",
                    () =>
                        `lifecycle: service transition; phase=start; outcome=failed-rollback; ` +
                        `serviceOrdinal=${serviceOrdinal}; service=${safeServiceLabel(service.name)}; ` +
                        formatSafeErrorMetadata(e)
                );
                await this.stop();
                return err(error);
            }
        }
        return ok(undefined);
    }

    /** Begin the one physical reverse-order stop and retain whether any operation failed. */
    #stopWithOutcome(): Promise<boolean> {
        if (this.#stopOutcomePromise) return this.#stopOutcomePromise;
        this.#stopOutcomePromise = this.#performStop();
        return this.#stopOutcomePromise;
    }

    async #performStop(): Promise<boolean> {
        let incomplete = false;
        try {
            await this.#beforeStop?.();
        } catch (e) {
            incomplete = true;
            // A failed quiesce hook must not strand every supervised resource.
            logLifecycleSafely(
                this.#logger,
                "error",
                () =>
                    `lifecycle: hook transition; phase=before-stop; outcome=failed-continue; ${formatSafeErrorMetadata(e)}`
            );
        }
        while (this.#started.length > 0) {
            const serviceOrdinal = retainedLifecycleLogCount(this.#started.length);
            const service = this.#started.pop()!;
            try {
                logLifecycleSafely(
                    this.#logger,
                    "info",
                    () =>
                        `lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=${serviceOrdinal}`
                );
                await service.stop?.();
            } catch (e) {
                incomplete = true;
                // A failing stop must not prevent the rest from stopping.
                logLifecycleSafely(
                    this.#logger,
                    "error",
                    () =>
                        `lifecycle: service transition; phase=stop; outcome=failed-continue; ` +
                        `serviceOrdinal=${serviceOrdinal}; ${formatSafeErrorMetadata(e)}`
                );
            }
        }
        return incomplete;
    }

    /** Stop started services in reverse order, retaining the historical best-effort contract. */
    async stop(): Promise<void> {
        await this.#stopWithOutcome();
    }

    /** Stop every service, then reject unless every quiesce and stop operation completed. */
    async stopStrict(): Promise<void> {
        if (await this.#stopWithOutcome()) throw new LifecycleShutdownIncompleteError();
    }

    /** Collect health from every configured service that reports it. */
    async health(): Promise<Record<string, HealthStatus>> {
        // Snapshot the immutable configured order rather than the currently-started subset. The
        // primary HTTP listener can accept a local-admin request while later required services are
        // still starting; omitting those reporters could falsely claim aggregate readiness. Every
        // reporter invocation begins before this method waits, and one wedged reporter can delay
        // the aggregate by at most the fixed in-process deadline instead of blocking all others.
        const reporters = this.#services.filter(
            (service): service is Service & Required<Pick<Service, "health">> => service.health !== undefined
        );
        const statuses = await Promise.all(
            reporters.map(service => {
                const reported = Promise.resolve()
                    .then(() => service.health())
                    .then<HealthStatus, HealthStatus>(
                        status => status,
                        () => ({ ok: false, detail: HEALTH_CHECK_FAILED_DETAIL })
                    );
                let timeout: ReturnType<typeof setTimeout> | undefined;
                const deadline = new Promise<HealthStatus>(resolve => {
                    timeout = setTimeout(
                        () => resolve({ ok: false, detail: HEALTH_CHECK_TIMED_OUT_DETAIL }),
                        HEALTH_CHECK_TIMEOUT_MS
                    );
                    timeout.unref?.();
                });
                // `reported` handles both fulfillment and rejection before entering the race, so
                // a reporter that settles after its deadline remains observed.
                return Promise.race([reported, deadline]).finally(() => {
                    if (timeout) clearTimeout(timeout);
                });
            })
        );

        const entries = new Map<string, HealthStatus>();
        for (const [index, service] of reporters.entries()) {
            // A record cannot represent two reporters with the same key. Once this record becomes
            // readiness authority, silently letting a later reporter hide an earlier failure would
            // be unsafe, so any duplicate name fails closed with fixed, non-secret prose.
            entries.set(
                service.name,
                entries.has(service.name)
                    ? { ok: false, detail: HEALTH_CHECK_DUPLICATE_NAME_DETAIL }
                    : statuses[index]!
            );
        }
        return Object.fromEntries(entries);
    }
}

/**
 * Service names are fixed labels in code, such as "http". A name reaches the log only when it looks
 * like one (lowercase letters, digits and dashes); anything else is logged as "unnamed".
 */
function safeServiceLabel(name: unknown): string {
    return typeof name === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(name) ? name : "unnamed";
}

function retainedLifecycleLogCount(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, LIFECYCLE_RETAINED_LOG_COUNT_MAX);
}

function retainedLifecycleLogTimeoutMs(value: number): number {
    if (!Number.isSafeInteger(value) || value <= 0) return 0;
    return Math.min(value, LIFECYCLE_RETAINED_LOG_TIMEOUT_MS_MAX);
}

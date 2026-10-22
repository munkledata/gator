import type { HealthStatus } from "../core/lifecycle";
import type { Logger } from "../core/logger";

export interface RcsRetentionTarget {
    runRetention(): unknown;
}

export interface RcsRetentionScheduler {
    setInterval(callback: () => void, intervalMs: number): object;
    clearInterval(handle: object): void;
}

export interface RcsRetentionServiceOptions {
    database: RcsRetentionTarget;
    media: RcsRetentionTarget;
    /** Idle cleanup cadence. Defaults to one hour. */
    intervalMs?: number;
    /** Injectable timer seam for deterministic lifecycle tests. */
    scheduler?: RcsRetentionScheduler;
    /** Says why metadata retention is degraded when a newer table's prune was skipped; counts only. */
    logger: Pick<Logger, "warn">;
}

const DEFAULT_INTERVAL_MS = 60 * 60_000;

type RcsRetentionPhase = "new" | "starting" | "running" | "stopping" | "stopped" | "failed";
type RcsRetentionOutcome = "unknown" | "clean" | "failed";

const DEFAULT_SCHEDULER: RcsRetentionScheduler = {
    setInterval(callback, intervalMs) {
        const handle = setInterval(callback, intervalMs);
        handle.unref();
        return handle;
    },
    clearInterval(handle) {
        clearInterval(handle as ReturnType<typeof setInterval>);
    }
};

/**
 * Lifecycle-owned idle backstop for the RCS metadata and decrypted-media caches. Each target is
 * isolated: a database failure cannot prevent media cleanup, and vice versa. Both cleanup methods
 * are synchronous, so clearing the single interval is a complete, bounded stop with no in-flight
 * promise to drain.
 */
export class RcsRetentionService {
    readonly name = "rcs-retention";
    readonly #options: RcsRetentionServiceOptions;
    readonly #intervalMs: number;
    readonly #scheduler: RcsRetentionScheduler;
    #timer: object | null = null;
    #phase: RcsRetentionPhase = "new";
    #databaseOutcome: RcsRetentionOutcome = "unknown";
    #mediaOutcome: RcsRetentionOutcome = "unknown";
    #skippingOptionalTables = false;

    constructor(options: RcsRetentionServiceOptions) {
        this.#options = options;
        this.#intervalMs = positiveSafeInteger(options.intervalMs ?? DEFAULT_INTERVAL_MS, "intervalMs");
        this.#scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
    }

    start(): void {
        if (this.#timer !== null) return;
        this.#phase = "starting";
        this.runOnce();
        try {
            this.#timer = this.#scheduler.setInterval(() => this.runOnce(), this.#intervalMs);
            this.#phase = "running";
        } catch {
            this.#timer = null;
            this.#phase = "failed";
        }
    }

    stop(): void {
        if (this.#timer === null) {
            this.#phase = "stopped";
            return;
        }
        const timer = this.#timer;
        this.#timer = null;
        this.#phase = "stopping";
        try {
            this.#scheduler.clearInterval(timer);
        } catch {
            // A timer-host failure must not prevent the rest of daemon shutdown.
        } finally {
            if (this.#timer === null && this.#phase === "stopping") this.#phase = "stopped";
        }
    }

    runOnce(): void {
        let databaseResult: unknown;
        try {
            databaseResult = this.#options.database.runRetention();
            this.#databaseOutcome = databaseRetentionOutcome(databaseResult);
        } catch {
            this.#databaseOutcome = "failed";
            // Metadata retention is best-effort; media cleanup still gets its turn.
        }
        this.#reportOptionalTables(databaseResult);
        try {
            this.#mediaOutcome = mediaRetentionOutcome(this.#options.media.runRetention());
        } catch {
            this.#mediaOutcome = "failed";
            // Decrypted-media retention is best-effort and retries on the next interval.
        }
    }

    /**
     * One warning when a metadata pass first skips a newer table's prune, and one when a clean pass
     * follows, since the health row alone cannot say why it is degraded. Logging never stops
     * retention.
     */
    #reportOptionalTables(result: unknown): void {
        const skipped = skippedOptionalTables(result);
        let line: string | undefined;
        if (skipped > 0 && !this.#skippingOptionalTables) {
            this.#skippingOptionalTables = true;
            line = `rcs retention: a newer table could not be pruned; skipped=${skipped}`;
        } else if (skipped === 0 && this.#skippingOptionalTables && this.#databaseOutcome === "clean") {
            this.#skippingOptionalTables = false;
            line = "rcs retention: newer tables are pruned again";
        }
        if (line === undefined) return;
        try {
            this.#options.logger.warn(line);
        } catch {
            // A logging failure must not stop retention.
        }
    }

    health(): HealthStatus {
        const phase = this.#phase;
        const databaseOutcome = this.#databaseOutcome;
        const mediaOutcome = this.#mediaOutcome;

        if (phase === "starting" || phase === "stopping") {
            return classifiedHealth("degraded", `RCS retention is ${phase}`);
        }
        if (phase !== "running" || this.#timer === null) {
            return classifiedHealth("unhealthy", "RCS retention is unavailable");
        }
        if (databaseOutcome === "failed" && mediaOutcome === "failed") {
            return classifiedHealth("unhealthy", "RCS retention is unavailable");
        }
        if (databaseOutcome === "failed") {
            return classifiedHealth("degraded", "RCS metadata retention will retry");
        }
        if (mediaOutcome === "failed") {
            return classifiedHealth("degraded", "RCS media retention will retry");
        }
        if (databaseOutcome === "unknown" || mediaOutcome === "unknown") {
            return classifiedHealth("degraded", "RCS retention status is pending");
        }
        return {
            ok: true,
            detail: "RCS retention is active",
            classification: { state: "healthy", requirement: "required" }
        };
    }
}

function failedFlagOutcome(result: unknown): RcsRetentionOutcome {
    if (typeof result !== "object" || result === null) return "unknown";
    const failed = (result as { failed?: unknown }).failed;
    if (failed === true) return "failed";
    if (failed === false) return "clean";
    return "unknown";
}

/** A pass that skipped a newer table's prune (missing or damaged) is degraded, not clean. */
function databaseRetentionOutcome(result: unknown): RcsRetentionOutcome {
    const outcome = failedFlagOutcome(result);
    if (outcome !== "clean") return outcome;
    const skipped = (result as { optionalTablesSkipped?: unknown }).optionalTablesSkipped;
    return skipped === undefined || skipped === 0 ? "clean" : "failed";
}

/** The newer-table steps a pass that otherwise succeeded had to skip; 0 for any other result. */
function skippedOptionalTables(result: unknown): number {
    if (failedFlagOutcome(result) !== "clean") return 0;
    const skipped = (result as { optionalTablesSkipped?: unknown }).optionalTablesSkipped;
    return typeof skipped === "number" && Number.isSafeInteger(skipped) && skipped > 0 ? skipped : 0;
}

function mediaRetentionOutcome(result: unknown): RcsRetentionOutcome {
    const outcome = failedFlagOutcome(result);
    if (outcome !== "clean") return outcome;
    const unsafeSkipped = (result as { unsafeSkipped?: unknown }).unsafeSkipped;
    return Number.isSafeInteger(unsafeSkipped) && unsafeSkipped === 0 ? "clean" : "failed";
}

function classifiedHealth(state: "degraded" | "unhealthy", detail: string): HealthStatus {
    return {
        ok: false,
        detail,
        classification: { state, requirement: "required" }
    };
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

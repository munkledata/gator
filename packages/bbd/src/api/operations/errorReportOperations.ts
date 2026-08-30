import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { ErrorReportStore } from "../../errors/ErrorReportStore";

const DEFAULT_MAX_REPORTS_PER_WINDOW = 200;
const DEFAULT_MAX_REPORTS_GLOBALLY_PER_WINDOW = 1_000;
const DEFAULT_WINDOW_MS = 5 * 60_000;
const DEFAULT_MAX_SOURCES = 1_024;

export interface ErrorReportRateLimiterOptions {
    /** Submitted reports allowed per source in one fixed window. */
    maxReportsPerWindow?: number;
    /** Total submitted reports allowed across every source in that same window. */
    maxReportsGloballyPerWindow?: number;
    windowMs?: number;
    /** Maximum source keys retained in memory; later keys share one fail-safe overflow window. */
    maxSources?: number;
    /** Injectable wall clock for deterministic tests. */
    now?: () => number;
}

/**
 * A small fixed-window limiter for disk-backed error-report ingestion. Source counts are isolated,
 * while one shared window boundary and a global count cap keep the implementation predictable and
 * bound aggregate writes during source-key rotation.
 *
 * Once the source-key map reaches its cap, previously unseen sources share a single overflow
 * bucket. This deliberately becomes more restrictive during a source-key flood: evicting an old
 * key would let an attacker rotate keys to reset its allowance, while an overflow bucket keeps
 * both memory and accepted report volume bounded.
 */
export class ErrorReportRateLimiter {
    readonly #sourceCounts = new Map<string, number>();
    readonly #maxReportsPerWindow: number;
    readonly #maxReportsGloballyPerWindow: number;
    readonly #windowMs: number;
    readonly #maxSources: number;
    readonly #now: () => number;
    #windowStartedAt: number | undefined;
    #overflowCount = 0;
    #globalCount = 0;

    constructor(options: ErrorReportRateLimiterOptions = {}) {
        this.#maxReportsPerWindow = positiveInteger(
            options.maxReportsPerWindow,
            DEFAULT_MAX_REPORTS_PER_WINDOW,
            "maxReportsPerWindow"
        );
        this.#maxReportsGloballyPerWindow = positiveInteger(
            options.maxReportsGloballyPerWindow,
            DEFAULT_MAX_REPORTS_GLOBALLY_PER_WINDOW,
            "maxReportsGloballyPerWindow"
        );
        this.#windowMs = positiveInteger(options.windowMs, DEFAULT_WINDOW_MS, "windowMs");
        this.#maxSources = positiveInteger(options.maxSources, DEFAULT_MAX_SOURCES, "maxSources");
        this.#now = options.now ?? Date.now;
    }

    /** Number of individually retained source keys (never greater than `maxSources`). */
    get trackedSourceCount(): number {
        return this.#sourceCounts.size;
    }

    /** Reserve capacity for the whole batch. False means the caller must not touch the store. */
    tryConsume(sourceKey: string, reportCount: number): boolean {
        if (!Number.isSafeInteger(reportCount) || reportCount < 0) {
            throw new RangeError("reportCount must be a non-negative safe integer");
        }

        const now = this.#now();
        this.#resetExpiredWindow(now);
        if (reportCount === 0) return true;
        if (
            reportCount > this.#maxReportsPerWindow ||
            this.#globalCount + reportCount > this.#maxReportsGloballyPerWindow
        )
            return false;

        const key = sourceKey || "global";
        const existingCount = this.#sourceCounts.get(key);
        if (existingCount !== undefined) {
            if (existingCount + reportCount > this.#maxReportsPerWindow) return false;
            this.#sourceCounts.set(key, existingCount + reportCount);
            this.#globalCount += reportCount;
            return true;
        }

        if (this.#sourceCounts.size < this.#maxSources) {
            this.#sourceCounts.set(key, reportCount);
            this.#globalCount += reportCount;
            return true;
        }

        if (this.#overflowCount + reportCount > this.#maxReportsPerWindow) return false;
        this.#overflowCount += reportCount;
        this.#globalCount += reportCount;
        return true;
    }

    #resetExpiredWindow(now: number): void {
        if (this.#windowStartedAt === undefined) {
            this.#windowStartedAt = now;
            return;
        }
        const elapsed = now - this.#windowStartedAt;
        // A wall-clock rollback starts one fresh window instead of extending an already exhausted
        // window until the old future timestamp is reached again.
        if (elapsed >= 0 && elapsed < this.#windowMs) return;
        this.#sourceCounts.clear();
        this.#overflowCount = 0;
        this.#globalCount = 0;
        this.#windowStartedAt = now;
    }
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved <= 0) {
        throw new RangeError(`${name} must be a positive safe integer`);
    }
    return resolved;
}

const INGESTION_RATE_LIMIT_ERROR = {
    status: 503,
    description: "The source submitted too many error reports in the current ingestion window.",
    type: "error_report_rate_limit",
    retryable: true,
    exampleMessage: "error report upload limit reached; retry later"
} as const satisfies OperationErrorContract;

class ErrorReportRateLimitError extends Error {
    readonly status = INGESTION_RATE_LIMIT_ERROR.status;
    readonly type = INGESTION_RATE_LIMIT_ERROR.type;
    readonly retryable = INGESTION_RATE_LIMIT_ERROR.retryable;

    constructor() {
        super(INGESTION_RATE_LIMIT_ERROR.exampleMessage);
        this.name = "ErrorReportRateLimitError";
    }
}

/** One uploaded report. Bounded lengths cap a hostile/oversized payload; content is already redacted. */
const ReportSchema = z.object({
    level: z.string().min(1).max(16),
    message: z.string().min(1).max(4000),
    stack: z.string().max(20000).optional(),
    tag: z.string().max(200).optional(),
    timestamp: z.number(),
    meta: z.string().max(8000).optional()
});

const IngestInput = z.object({
    reports: z.array(ReportSchema).max(200),
    appVersion: z.string().max(64).optional(),
    platform: z.string().max(32).optional(),
    osVersion: z.string().max(64).optional(),
    deviceModel: z.string().max(128).optional()
});
const IngestResultSchema = z
    .object({
        ingested: z.number().int().nonnegative(),
        disabled: z.literal(true).optional()
    })
    .strict();

export interface ErrorReportOperationDeps {
    store: Pick<ErrorReportStore, "ingest">;
    /** Live read of the `errorLogIngestionEnabled` config toggle. */
    isEnabled: () => boolean;
    /** Shared per-source limiter. A production-safe default is created once per operation set. */
    rateLimiter?: ErrorReportRateLimiter;
}

/**
 * POST /api/v1/error-reports — ingest a batch of already-redacted client error reports, fingerprint
 * them, and write them to disk (see {@link ErrorReportStore}). Auth is enforced by the operation
 * layer (`auth: true`). When ingestion is disabled the handler is a no-op answering
 * `{ ingested: 0, disabled: true }` — defense-in-depth against a client with a stale capability flag.
 */
export function buildErrorReportOperations(deps: ErrorReportOperationDeps): Operation[] {
    const rateLimiter = deps.rateLimiter ?? new ErrorReportRateLimiter();
    return [
        defineContractOperation({
            name: "ingest-error-reports",
            method: "POST",
            path: "/api/v1/error-reports",
            auth: true,
            input: IngestInput,
            outputSchema: IngestResultSchema,
            // The frozen v1 status union has no 429. A typed, retryable 503 is its supported
            // transient-capacity response and avoids widening the public wire contract.
            errors: [INGESTION_RATE_LIMIT_ERROR],
            summary: "Ingest client error reports (fingerprint + write to disk)",
            examples: [
                {
                    name: "accepted-report",
                    input: {
                        reports: [
                            {
                                level: "error",
                                message: "Example failure",
                                timestamp: 1_800_000_000_000
                            }
                        ],
                        appVersion: "2.0.15",
                        platform: "ios"
                    },
                    output: { ingested: 1 }
                }
            ],
            handler: (ctx, input) => {
                if (!deps.isEnabled()) return { ingested: 0, disabled: true as const };
                if (!rateLimiter.tryConsume(ctx.rateLimitKey, input.reports.length)) {
                    throw new ErrorReportRateLimitError();
                }
                const ingested = deps.store.ingest(input.reports, {
                    appVersion: input.appVersion,
                    platform: input.platform,
                    osVersion: input.osVersion,
                    deviceModel: input.deviceModel
                });
                return { ingested };
            }
        })
    ];
}

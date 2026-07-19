import { z } from "zod";
import { defineOperation, type Operation } from "../Operation";
import type { ErrorReportStore } from "../../errors/ErrorReportStore";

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

export interface ErrorReportOperationDeps {
    store: ErrorReportStore;
    /** Live read of the `errorLogIngestionEnabled` config toggle. */
    isEnabled: () => boolean;
}

/**
 * POST /api/v1/error-reports — ingest a batch of already-redacted client error reports, fingerprint
 * them, and write them to disk (see {@link ErrorReportStore}). Auth is enforced by the operation
 * layer (`auth: true`). When ingestion is disabled the handler is a no-op answering
 * `{ ingested: 0, disabled: true }` — defense-in-depth against a client with a stale capability flag.
 */
export function buildErrorReportOperations(deps: ErrorReportOperationDeps): Operation[] {
    return [
        defineOperation({
            name: "ingest-error-reports",
            method: "POST",
            path: "/api/v1/error-reports",
            auth: true,
            input: IngestInput,
            summary: "Ingest client error reports (fingerprint + write to disk)",
            handler: (_ctx, input) => {
                if (!deps.isEnabled()) return { ingested: 0, disabled: true };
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

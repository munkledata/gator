import { z } from "zod";
import {
    AdminDashboardOperations,
    CLEAR_LOGS_PARTIAL_FIXTURE,
    CLEAR_LOGS_SUCCESS_FIXTURE,
    type ClearLogsResult
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import type { FileLogSink, FileLogPurgeResult } from "../../core/fileLogSink";
import type { LogBuffer } from "../../core/logBuffer";
import type { ErrorReportPurgeResult, ErrorReportStore } from "../../errors/ErrorReportStore";

const Empty = z.object({}).strict();
export type { ClearLogsResult } from "@bluebubbles/admin-contract";

export interface DiagnosticsOperationDeps {
    logBuffer: Pick<LogBuffer, "clear">;
    fileLogSink: Pick<FileLogSink, "purge">;
    errorReportStore: Pick<ErrorReportStore, "purge">;
}

function validCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPurgeResult(value: unknown): value is FileLogPurgeResult | ErrorReportPurgeResult {
    if (typeof value !== "object" || value === null) return false;
    const candidate = value as Partial<FileLogPurgeResult>;
    return (
        validCount(candidate.filesRemoved) &&
        validCount(candidate.bytesRemoved) &&
        typeof candidate.complete === "boolean"
    );
}

function clearLogs(deps: DiagnosticsOperationDeps): ClearLogsResult {
    let memoryEntriesRemoved = 0;
    let diskFilesRemoved = 0;
    let diskBytesRemoved = 0;
    let memoryCleared = false;
    let logFilesCleared = false;
    let reportsCleared = false;

    // Each store is independent. Always attempt all three and return successful mutations even
    // when another store is unavailable; callers need partial truth, not an all-or-nothing 500.
    try {
        const removed = deps.logBuffer.clear();
        if (validCount(removed)) {
            memoryEntriesRemoved = removed;
            memoryCleared = true;
        }
    } catch {
        // Report memoryCleared=false below; disk purge must still run.
    }

    try {
        const purged = deps.fileLogSink.purge();
        if (validPurgeResult(purged)) {
            diskFilesRemoved += purged.filesRemoved;
            diskBytesRemoved += purged.bytesRemoved;
            logFilesCleared = purged.complete;
        }
    } catch {
        // Keep logFilesCleared=false below; report cleanup must still run.
    }

    try {
        const purged = deps.errorReportStore.purge();
        if (validPurgeResult(purged)) {
            diskFilesRemoved += purged.filesRemoved;
            diskBytesRemoved += purged.bytesRemoved;
            reportsCleared = purged.complete;
        }
    } catch {
        // Keep reportsCleared=false below while retaining every independent successful mutation.
    }

    const diskCleared = logFilesCleared && reportsCleared;

    return {
        memoryEntriesRemoved,
        diskFilesRemoved,
        diskBytesRemoved,
        memoryCleared,
        diskCleared,
        complete: memoryCleared && diskCleared
    };
}

/** Destructive diagnostics controls available only through Electron main's privileged proxy. */
export function buildDiagnosticsOperations(deps: DiagnosticsOperationDeps): Operation[] {
    const contract = AdminDashboardOperations.clearLogs;
    return [
        defineContractOperation({
            name: contract.name,
            method: contract.method,
            path: contract.path,
            auth: true,
            adminOnly: true,
            input: Empty,
            outputSchema: contract.outputSchema,
            summary: "Purge the daemon's in-memory logs, disk logs, and stored error reports",
            examples: [
                {
                    name: "complete-purge",
                    input: {},
                    output: CLEAR_LOGS_SUCCESS_FIXTURE
                },
                {
                    name: "partial-purge",
                    input: {},
                    output: CLEAR_LOGS_PARTIAL_FIXTURE
                }
            ],
            handler: () => clearLogs(deps)
        })
    ];
}

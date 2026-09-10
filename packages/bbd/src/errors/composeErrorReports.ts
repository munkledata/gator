import type { Operation } from "../api/Operation";
import { buildDiagnosticsOperations } from "../api/operations/diagnosticsOperations";
import { buildErrorReportOperations } from "../api/operations/errorReportOperations";
import type { FileLogSink } from "../core/fileLogSink";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { LogBuffer } from "../core/logBuffer";
import { ErrorReportStore } from "./ErrorReportStore";

export interface ErrorReportsCompositionOptions {
    directory: string;
    logBuffer: Pick<LogBuffer, "clear">;
    fileLogSink: Pick<FileLogSink, "purge">;
    isIngestionEnabled: () => boolean;
}

export interface ErrorReportsComposition {
    diagnosticsOperations: Operation[];
    ingestionOperations: Operation[];
    service: Service;
}

/**
 * Compose the complete error-report subsystem without giving the application root direct store or
 * timer ownership. Diagnostics and ingestion remain separate operation groups so callers can keep
 * their established registration order.
 */
export function composeErrorReports(options: ErrorReportsCompositionOptions): ErrorReportsComposition {
    const store = new ErrorReportStore(options.directory);

    return {
        diagnosticsOperations: buildDiagnosticsOperations({
            logBuffer: options.logBuffer,
            fileLogSink: options.fileLogSink,
            errorReportStore: store
        }),
        ingestionOperations: buildErrorReportOperations({
            store,
            isEnabled: options.isIngestionEnabled
        }),
        service: {
            name: "error-report-maintenance",
            start: () => store.startMaintenance(),
            stop: () => store.stopMaintenance(),
            health: (): HealthStatus => {
                const state = store.maintenanceState();
                if (state === "storage-unavailable") {
                    return {
                        ok: false,
                        detail: "Error report storage is unavailable",
                        classification: { state: "unhealthy", requirement: "optional" }
                    };
                }
                if (state === "scheduling-inactive") {
                    return {
                        ok: false,
                        detail: "Error report maintenance scheduling is inactive",
                        classification: { state: "unhealthy", requirement: "optional" }
                    };
                }
                if (state === "maintenance-failed") {
                    return {
                        ok: false,
                        detail: "Error report maintenance pass failed; retry is scheduled",
                        classification: { state: "degraded", requirement: "optional" }
                    };
                }
                return {
                    ok: true,
                    detail: "Error report maintenance scheduling is active",
                    classification: { state: "healthy", requirement: "optional" }
                };
            }
        }
    };
}

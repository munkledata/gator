import path from "node:path";
import { composeAlerts, type AlertsComposition } from "../api/composeAlerts";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import {
    composeErrorReports,
    type ErrorReportsComposition,
    type ErrorReportsCompositionOptions
} from "../errors/composeErrorReports";

export interface BackendDiagnosticsOptions {
    userDataDirectory: string;
    logBuffer: ErrorReportsCompositionOptions["logBuffer"];
    fileLogSink: ErrorReportsCompositionOptions["fileLogSink"];
    configStore: Pick<ConfigStore, "getConfig">;
}

export interface BackendDiagnosticsComposition {
    errorReports: ErrorReportsComposition;
    alerts: AlertsComposition;
}

/** Compose categorized error-report diagnostics, then intentionally process-local alerts. */
export function composeBackendDiagnostics(
    options: BackendDiagnosticsOptions
): BackendDiagnosticsComposition {
    const errorReports = composeErrorReports({
        directory: path.join(options.userDataDirectory, "error-reports"),
        logBuffer: options.logBuffer,
        fileLogSink: options.fileLogSink,
        isIngestionEnabled: () =>
            Boolean(options.configStore.getConfig().errorLogIngestionEnabled)
    });
    const alerts = composeAlerts();

    return { errorReports, alerts };
}

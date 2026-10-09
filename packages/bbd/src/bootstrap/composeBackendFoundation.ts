import { createSafeFastifyFrameworkErrors } from "../api/frameworkErrors";
import {
    composeApplicationConfig,
    type ApplicationConfigComposition,
    type ApplicationConfigCompositionOptions
} from "../config/composeApplicationConfig";
import type { BackupExcluder } from "../host-platform/backupExclusion";
import {
    composeBackendCompositionGuard,
    type BackendCompositionGuard
} from "./composeBackendCompositionGuard";
import {
    composeBackendEnvironment,
    type BackendEnvironmentComposition,
    type BackendEnvironmentOptions
} from "./composeBackendEnvironment";
import {
    composeBackendLogging,
    type BackendLoggingComposition,
    type BackendLoggingCompositionOptions,
    type BackendRendererLogEntry
} from "./composeBackendLogging";

export interface BackendFoundationRuntimeOptions extends BackendEnvironmentOptions {
    logBuffer?: BackendLoggingCompositionOptions["logBuffer"];
    logger?: BackendLoggingCompositionOptions["logger"];
    onRendererLog?: (entry: BackendRendererLogEntry) => void;
    backupExcluder?: BackupExcluder;
    secretStore?: ApplicationConfigCompositionOptions["secretStore"];
}

export interface BackendFoundationOptions {
    /** The original live runtime-options object; individual fields retain their former read points. */
    runtimeOptions: BackendFoundationRuntimeOptions;
}

interface BackendFoundationBase {
    backendLogging: BackendLoggingComposition;
    logBuffer: BackendLoggingComposition["logBuffer"];
    logger: BackendLoggingComposition["logger"];
    frameworkErrors: ReturnType<typeof createSafeFastifyFrameworkErrors>;
    environment: BackendEnvironmentComposition;
    fileLog: ReturnType<BackendLoggingComposition["attachDurableSink"]>;
}

export interface BackendFoundationPreparation extends BackendFoundationBase {
    /** Called only when the root's live optional check admits the existing awaited side effect. */
    runBackupExclusion(): Promise<void>;
    /** Return the application-config owner's exact promise without adding an async boundary. */
    composeApplicationConfig(): Promise<ApplicationConfigComposition>;
    /** Attach rollback synchronously after config composition and before later option reads. */
    complete(applicationConfig: ApplicationConfigComposition): BackendFoundationComposition;
}

export interface BackendFoundationComposition extends BackendFoundationBase {
    applicationConfig: ApplicationConfigComposition;
    applicationDatabaseConnection: ApplicationConfigComposition["connection"];
    configStore: ApplicationConfigComposition["configStore"];
    configBus: ApplicationConfigComposition["configBus"];
    configService: ApplicationConfigComposition["configService"];
    compositionGuard: BackendCompositionGuard;
}

/** Compose the ordered logging, filesystem, application-config, and rollback foundation. */
export function composeBackendFoundation(
    options: BackendFoundationOptions
): BackendFoundationPreparation {
    const runtimeOptions = options.runtimeOptions;
    const backendLogging = composeBackendLogging({
        logBuffer: runtimeOptions.logBuffer,
        logger: runtimeOptions.logger,
        getOnRendererLog: () => runtimeOptions.onRendererLog
    });
    const { logBuffer, logger } = backendLogging;
    const frameworkErrors = createSafeFastifyFrameworkErrors(logger);
    // Electron's log folder (~/Library/Logs/Gator) is outside the data folder, so attach it first:
    // then a failed data-folder check below still reaches bbd.log.
    const earlyFileLog = runtimeOptions.logsDir ? backendLogging.attachDurableSink(runtimeOptions.logsDir) : undefined;
    const environment = composeBackendEnvironment(runtimeOptions);

    // Durable warnings must exist before backup exclusion or secret/config composition can fail.
    // Without a separate log folder, the default one lives inside the data folder checked above.
    const fileLog = earlyFileLog ?? backendLogging.attachDurableSink(environment.effectiveLogsDir);

    return {
        backendLogging,
        logBuffer,
        logger,
        frameworkErrors,
        environment,
        fileLog,
        runBackupExclusion: () =>
            runtimeOptions.backupExcluder!(environment.backupExclusionRoots, logger),
        composeApplicationConfig: () =>
            composeApplicationConfig({
                directory: environment.userDataPath,
                secretStore: runtimeOptions.secretStore,
                logger
            }),
        complete(applicationConfig) {
            const {
                connection: applicationDatabaseConnection,
                configStore,
                configBus,
                configService
            } = applicationConfig;
            // Begin outer rollback only after config composition completes successfully.
            const compositionGuard = composeBackendCompositionGuard({
                initialResource: {
                    name: applicationConfig.databaseService.name,
                    close: applicationConfig.close
                },
                logger
            });
            return {
                backendLogging,
                logBuffer,
                logger,
                frameworkErrors,
                environment,
                fileLog,
                applicationConfig,
                applicationDatabaseConnection,
                configStore,
                configBus,
                configService,
                compositionGuard
            };
        }
    };
}

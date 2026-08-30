import type { RendererLogEntry } from "@bluebubbles/admin-contract/shell";
import { createFileLogSink, type FileLogSink } from "../core/fileLogSink";
import { LogBuffer, bufferedConsoleSink } from "../core/logBuffer";
import { createConsoleLogger, type Logger, type LogLevel } from "../core/logger";

export interface BackendRendererLogEntry extends RendererLogEntry {
    type: LogLevel;
}

export interface BackendLoggingCompositionOptions {
    logBuffer?: LogBuffer;
    logger?: Logger;
    getOnRendererLog: () => ((entry: BackendRendererLogEntry) => void) | undefined;
}

export interface BackendLoggingComposition {
    logBuffer: LogBuffer;
    logger: Logger;
    attachDurableSink(directory: string): FileLogSink;
    activateRuntime(persistAllLogs: boolean): void;
}

/** Owns the backend's in-memory, durable-file, and renderer logging phases. */
export function composeBackendLogging(
    options: BackendLoggingCompositionOptions
): BackendLoggingComposition {
    const logBuffer = options.logBuffer ?? new LogBuffer(500);
    const logger = options.logger ?? createConsoleLogger("bbd", {
        sink: bufferedConsoleSink(logBuffer)
    });
    const persistedLevels = new Set<LogLevel>(["warn", "error", "fatal"]);
    let fileLog: FileLogSink | undefined;
    let persistAll = false;

    return {
        logBuffer,
        logger,
        attachDurableSink(directory) {
            fileLog = createFileLogSink(directory, {
                additionalPurgeFiles: ["startup-error.log"]
            });
            // Replace, rather than chain, any prior subscriber exactly as the root historically did.
            logBuffer.onPush = entry => {
                if (persistAll || persistedLevels.has(entry.level)) fileLog?.write(entry);
            };
            return fileLog;
        },
        activateRuntime(persistAllLogs) {
            persistAll = persistAllLogs;
            // The renderer callback stays a live option read and remains sequenced after disk output.
            logBuffer.onPush = entry => {
                if (persistAll || persistedLevels.has(entry.level)) fileLog?.write(entry);
                options.getOnRendererLog()?.({ message: entry.line, type: entry.level });
            };
        }
    };
}

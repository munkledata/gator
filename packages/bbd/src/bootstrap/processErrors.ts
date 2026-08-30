import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata, writeSafeConsoleError } from "../core/safeError";

export interface FatalProcessErrorDeps {
    /** Production uses the durable logger; tests inject a recorder. */
    logger: Pick<Logger, "fatal">;
    /** Production delegates to process.exit; injected so tests never terminate their runner. */
    exit: (code: number) => void;
}

export interface FatalProcessErrorHandlers {
    unhandledRejection(reason: unknown): void;
    uncaughtException(error: Error): void;
}

/**
 * Build the daemon's last-resort process handlers.
 *
 * Known background failures belong at their originating service and are caught
 * there. Reaching either global handler means the process is in an unknown state,
 * so log synchronously to the durable sink and exit for the watchdog to restart.
 */
export function createFatalProcessErrorHandlers(deps: FatalProcessErrorDeps): FatalProcessErrorHandlers {
    let exiting = false;

    const fatal = (kind: "unhandled rejection" | "uncaught exception", error: unknown): void => {
        if (exiting) return;
        exiting = true;
        try {
            deps.logger.fatal(
                `fatal ${kind}; exiting because process state is unknown; ${formatSafeErrorMetadata(error)}`
            );
        } catch (loggingError) {
            // The normal logger writes synchronously. If even it fails, make one
            // best-effort stderr attempt. Never copy either arbitrary Error there.
            writeSafeConsoleError(
                kind === "unhandled rejection" ? "fatal-rejection-logging-failed" : "fatal-exception-logging-failed",
                loggingError
            );
        }
        deps.exit(1);
    };

    return {
        unhandledRejection: (reason) => fatal("unhandled rejection", reason),
        uncaughtException: (error) => fatal("uncaught exception", error)
    };
}

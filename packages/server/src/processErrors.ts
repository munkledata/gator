export interface ShellFatalProcessErrorDeps {
    /** Synchronously append to the shell's startup-error.log. */
    log: (message: string) => void;
    /** Production delegates to process.exit; injected for isolated tests. */
    exit: (code: number) => void;
}

export interface ShellFatalProcessErrorHandlers {
    unhandledRejection(reason: unknown): void;
    uncaughtException(error: Error): void;
}

const SAFE_ERROR_CODES = new Set([
    "ABORT_ERR",
    "EACCES",
    "EADDRINUSE",
    "EADDRNOTAVAIL",
    "ECONNREFUSED",
    "ECONNRESET",
    "EIO",
    "EMFILE",
    "ENOENT",
    "ENOMEM",
    "ENOSPC",
    "ENOTFOUND",
    "EPERM",
    "EPIPE",
    "ETIMEDOUT",
    "ERR_MODULE_NOT_FOUND",
    "ERR_REQUIRE_ESM",
    "MODULE_NOT_FOUND"
]);

function readField(value: unknown, key: string): unknown {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") return undefined;
    try {
        return (value as Record<string, unknown>)[key];
    } catch {
        return undefined;
    }
}

function safeInteger(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/** Preserve only reviewed machine-readable fields; never Error message, stack, or string coercion. */
function formatSafeErrorMetadata(error: unknown): string {
    const fields: string[] = [];
    const rawCode = readField(error, "code");
    if (typeof rawCode === "string" && SAFE_ERROR_CODES.has(rawCode)) fields.push(`code=${rawCode}`);
    else {
        const code = safeInteger(rawCode);
        if (code !== undefined) fields.push(`code=${code}`);
    }
    for (const key of ["errno", "status", "exitCode"] as const) {
        const value = safeInteger(readField(error, key));
        if (value !== undefined) fields.push(`${key}=${value}`);
    }
    return fields.length > 0 ? fields.join(" ") : "details=omitted";
}

export type SafeShellErrorContext =
    | "unhandledRejection"
    | "uncaughtException"
    | "autoLockFailed"
    | "backendRespawnFailed"
    | "backendStartupFailed";

const CONTEXT_LABELS: Record<SafeShellErrorContext, string> = {
    unhandledRejection: "unhandledRejection",
    uncaughtException: "uncaughtException",
    autoLockFailed: "auto-lock failed",
    backendRespawnFailed: "backend respawn failed",
    backendStartupFailed: "backend failed to start"
};

/** Fixed shell context plus allowlisted metadata, safe for the retained startup-error.log. */
export function formatSafeShellError(context: SafeShellErrorContext, error: unknown): string {
    return `${CONTEXT_LABELS[context]}; ${formatSafeErrorMetadata(error)}`;
}

/** Last-resort Electron-main policy: persist one fatal error, then terminate once. */
export function createShellFatalProcessErrorHandlers(deps: ShellFatalProcessErrorDeps): ShellFatalProcessErrorHandlers {
    let exiting = false;
    const fatal = (kind: "unhandledRejection" | "uncaughtException", error: unknown): void => {
        if (exiting) return;
        exiting = true;
        try {
            deps.log(formatSafeShellError(kind, error));
        } catch {
            // The startup log is the shell's last durable sink. If it is unavailable,
            // termination still takes priority over throwing again inside a fatal handler.
        } finally {
            deps.exit(1);
        }
    };

    return {
        unhandledRejection: reason => fatal("unhandledRejection", reason),
        uncaughtException: error => fatal("uncaughtException", error)
    };
}

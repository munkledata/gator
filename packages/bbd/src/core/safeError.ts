import { sanitizeLogText } from "./logger";

/** Fixed contexts allowed at last-resort stderr boundaries. */
export type SafeConsoleErrorContext =
    | "backend-startup-failed"
    | "fatal-rejection-logging-failed"
    | "fatal-exception-logging-failed"
    | "event-listener-failed"
    | "event-error-handler-failed";

const CONTEXT_LABELS: Record<SafeConsoleErrorContext, string> = {
    "backend-startup-failed": "backend failed to start",
    "fatal-rejection-logging-failed": "fatal unhandled rejection; durable logging failed",
    "fatal-exception-logging-failed": "fatal uncaught exception; durable logging failed",
    "event-listener-failed": "EventBus listener failed",
    "event-error-handler-failed": "EventBus onError hook failed"
};

const SAFE_ERROR_CODES = new Set([
    "ABORT_ERR",
    "EACCES",
    "EADDRINUSE",
    "EADDRNOTAVAIL",
    "ECONNABORTED",
    "ECONNREFUSED",
    "ECONNRESET",
    "EEXIST",
    "EHOSTUNREACH",
    "EINTR",
    "EINVAL",
    "EIO",
    "EISDIR",
    "EMFILE",
    "ENETDOWN",
    "ENETUNREACH",
    "ENFILE",
    "ENOENT",
    "ENOMEM",
    "ENOSPC",
    "ENOTDIR",
    "ENOTEMPTY",
    "ENOTFOUND",
    "ENOTSUP",
    "EPERM",
    "EPIPE",
    "ETIMEDOUT",
    "ERR_IPC_CHANNEL_CLOSED",
    "ERR_MODULE_NOT_FOUND",
    "ERR_REQUIRE_ESM",
    "ERR_SOCKET_BAD_PORT",
    "ERR_UNHANDLED_ERROR",
    "ERR_WORKER_OUT_OF_MEMORY",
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

/**
 * Format only reviewed diagnostic fields from an arbitrary error-like value. Error names,
 * messages, stacks, and string coercion are deliberately excluded because they may contain
 * credentials, private paths, or unlabeled message text.
 */
export function formatSafeErrorMetadata(error: unknown): string {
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

/**
 * Let a fixed public error keep a reviewed code such as EACCES or ENOSPC for the log, never the
 * original message. Only a string code on the allowlist above is copied; `fixed` is returned.
 */
export function withSafeErrorCode<E extends Error>(fixed: E, cause: unknown): E {
    const code = readField(cause, "code");
    if (typeof code === "string" && SAFE_ERROR_CODES.has(code)) Object.assign(fixed, { code });
    return fixed;
}

/** Build a single sanitized stderr line without ever incorporating arbitrary error prose. */
export function formatSafeConsoleError(context: SafeConsoleErrorContext, error: unknown): string {
    return sanitizeLogText(`[bbd] ${CONTEXT_LABELS[context]}; ${formatSafeErrorMetadata(error)}`);
}

/** Last-resort stderr output. Console failure is intentionally contained. */
export function writeSafeConsoleError(context: SafeConsoleErrorContext, error: unknown): void {
    try {
        console.error(formatSafeConsoleError(context, error));
    } catch {
        // stderr is best-effort at a last-resort boundary.
    }
}

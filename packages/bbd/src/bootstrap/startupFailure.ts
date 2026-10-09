import type { DaemonStartupPart } from "@bluebubbles/admin-contract";
import { sanitizeLogText } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

/**
 * What startBbdBackend throws when startup fails. The message is fixed, `part` names the step of
 * startup that was running, and the standard `cause` keeps the original error. Logs never copy the
 * cause's message, because it can contain paths or secrets (see formatStartupCause).
 */
export class BackendStartupError extends Error {
    readonly part: DaemonStartupPart;

    constructor(part: DaemonStartupPart, cause: unknown) {
        super("bbd backend failed to start", { cause });
        this.name = "BackendStartupError";
        this.part = part;
    }
}

/** Split a startup failure into the part that failed and the original error. */
export function startupFailureDetails(error: unknown): { part: DaemonStartupPart; cause: unknown } {
    if (error instanceof BackendStartupError) return { part: error.part, cause: error.cause };
    return { part: "unknown", cause: error };
}

// A class name such as "Error" or "SqliteError". Anything else is logged as "unnamed".
const SAFE_ERROR_CLASS = /^(?:[A-Z][A-Za-z]{0,63})?Error$/;
// A real SQLite result code such as SQLITE_BUSY or SQLITE_IOERR_SHORT_READ, and nothing else.
const SAFE_SQLITE_CODE =
    /^SQLITE_(?:ERROR|INTERNAL|PERM|ABORT|BUSY|LOCKED|NOMEM|READONLY|INTERRUPT|IOERR|CORRUPT|NOTFOUND|FULL|CANTOPEN|PROTOCOL|EMPTY|SCHEMA|TOOBIG|CONSTRAINT|MISMATCH|MISUSE|NOLFS|AUTH|FORMAT|RANGE|NOTADB|NOTICE|WARNING)(?:_[A-Z]{1,24}){0,2}$/;

/**
 * Describe the original startup error with safe values only: its class name when it looks like one
 * (for example SqliteError), its SQLite code when it is a real one (for example SQLITE_BUSY), then
 * the reviewed codes and numbers from formatSafeErrorMetadata. The error's own name and message
 * are never read.
 */
export function formatStartupCause(cause: unknown): string {
    let errorClass = "unnamed";
    try {
        const name: unknown = (cause as { constructor?: { name?: unknown } } | null | undefined)?.constructor?.name;
        if (typeof name === "string" && SAFE_ERROR_CLASS.test(name)) errorClass = name;
    } catch {
        // An object that throws when read stays "unnamed".
    }
    let sqlite = "";
    try {
        const code: unknown = (cause as { code?: unknown } | null | undefined)?.code;
        if (typeof code === "string" && SAFE_SQLITE_CODE.test(code)) sqlite = `sqlite=${code}; `;
    } catch {
        // An object that throws when read has no SQLite code to show.
    }
    return `error=${errorClass}; ${sqlite}${formatSafeErrorMetadata(cause)}`;
}

/** Report a headless startup failure on stderr without copying arbitrary Error prose. */
export function handleBbdStartupFailure(
    error: unknown,
    exit: (code: number) => void = (code) => process.exit(code)
): void {
    try {
        const { part, cause } = startupFailureDetails(error);
        console.error(sanitizeLogText(`[bbd] backend failed to start; part=${part}; ${formatStartupCause(cause)}`));
    } catch {
        // stderr is best-effort at a last-resort boundary.
    }
    exit(1);
}

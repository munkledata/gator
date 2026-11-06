import fs from "node:fs";
import path from "node:path";

export const STARTUP_ERROR_LOG_FILE = "startup-error.log";
/** When an append would carry the log past this size, the file is rotated to `.1` first. */
export const STARTUP_ERROR_LOG_MAX_BYTES = 1024 * 1024;
/** A log untouched for this long is rotated before the next append so old and new errors stay apart. */
export const STARTUP_ERROR_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const STARTUP_ERROR_LOG_OMISSION_LINE = "[startup error entry omitted: input exceeded 1 MiB]\n";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

export interface StartupErrorLoggerOptions {
    /** Injectable wall clock for exact rotation-boundary tests. */
    now?: () => number;
}

function encodeEntry(message: unknown, now: number): Buffer {
    const omitted = Buffer.from(STARTUP_ERROR_LOG_OMISSION_LINE, "utf8");
    if (typeof message !== "string") return omitted;
    const entry = Buffer.from(`[${new Date(now).toISOString()}] ${message}\n`, "utf8");
    return entry.length > STARTUP_ERROR_LOG_MAX_BYTES ? omitted : entry;
}

/** Move a full or stale log aside to `<name>.1`, replacing any earlier `.1`. */
function rotateIfNeeded(logPath: string, incomingBytes: number, now: number): void {
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(logPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    if (!stats.isFile()) throw new Error("startup log is not a regular file");
    const full = stats.size + incomingBytes > STARTUP_ERROR_LOG_MAX_BYTES;
    const stale = now - stats.mtimeMs >= STARTUP_ERROR_LOG_MAX_AGE_MS;
    if (full || stale) fs.renameSync(logPath, `${logPath}.1`);
}

/**
 * Return a synchronous last-resort writer that appends one timestamped line per call to
 * `<directory>/startup-error.log`. Every failure is contained: logging can never replace the fatal
 * condition the shell is already handling.
 */
export function createStartupErrorLogger(
    directoryPath: string,
    options: StartupErrorLoggerOptions = {}
): (message: string) => void {
    const logPath = path.join(directoryPath, STARTUP_ERROR_LOG_FILE);
    return message => {
        try {
            const now = (options.now ?? Date.now)();
            const entry = encodeEntry(message, now);
            fs.mkdirSync(directoryPath, { recursive: true, mode: DIRECTORY_MODE });
            rotateIfNeeded(logPath, entry.length, now);
            const fd = fs.openSync(
                logPath,
                fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
                FILE_MODE
            );
            try {
                fs.writeSync(fd, entry);
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            // Best effort only; never throw from the final log sink of a fatal path.
        }
    };
}

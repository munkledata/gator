import { execFile } from "node:child_process";
import { minimalChildProcessEnv } from "../core/childProcessEnv";
import type { AppleScriptRunner } from "./appleScriptFallback";

/**
 * What a failed osascript run proves, as far as its exit status can tell:
 *  - `timeout`: the process was killed at the deadline, or AppleScript reported that Messages did
 *    not answer in time (-1712). The send command may already have reached Messages.
 *  - `script_error`: osascript ran and exited non-zero on its own (for example "Can't get chat id").
 *    Messages did not perform the send.
 *  - `spawn_error`: the process could not be started or fed its script. Nothing ran.
 */
export type OsascriptFailureKind = "timeout" | "script_error" | "spawn_error";

/** A failed osascript run. The message is local diagnostics only; callers never publish it. */
export class OsascriptError extends Error {
    readonly kind: OsascriptFailureKind;
    readonly exitCode: number | null;

    constructor(kind: OsascriptFailureKind, exitCode: number | null, message: string, cause?: unknown) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "OsascriptError";
        this.kind = kind;
        this.exitCode = exitCode;
    }
}

/** AppleScript's "Apple event timed out" error number, as osascript prints it on stderr. */
const APPLE_EVENT_TIMEOUT_MARKER = "(-1712)";

/** The fields Node's execFile error carries that decide the classification. */
export interface OsascriptExecFailure {
    killed?: boolean;
    signal?: string | null;
    code?: number | string | null;
}

/** Decide what a failed `execFile("osascript")` proves, from Node's error fields and stderr. */
export function classifyOsascriptFailure(
    error: OsascriptExecFailure,
    stderr: string
): { kind: OsascriptFailureKind; exitCode: number | null } {
    const exitCode = typeof error.code === "number" ? error.code : null;
    if (error.killed === true || (typeof error.signal === "string" && error.signal.length > 0)) {
        return { kind: "timeout", exitCode };
    }
    if (stderr.includes(APPLE_EVENT_TIMEOUT_MARKER)) return { kind: "timeout", exitCode };
    if (exitCode !== null) return { kind: "script_error", exitCode };
    return { kind: "spawn_error", exitCode: null };
}

const OSASCRIPT_TIMEOUT_MS = 30_000;

/**
 * Runs AppleScript via `osascript - <arg…>`: the script is fed on **stdin** and the
 * arguments are passed **positionally** (read from `argv` in the script). Nothing is
 * interpolated into the script text or a shell command line. The executable is
 * pinned to the reviewed macOS system path, and the legacy shell-requote path is gone.
 *
 * Every failure is an {@link OsascriptError} whose `kind` says whether the send may have
 * happened (`timeout`) or provably did not (`script_error`, `spawn_error`).
 */
export class OsascriptRunner implements AppleScriptRunner {
    run(script: string, args: readonly string[]): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            let child: ReturnType<typeof execFile>;
            try {
                child = execFile(
                    "/usr/bin/osascript",
                    ["-", ...args],
                    { timeout: OSASCRIPT_TIMEOUT_MS, env: minimalChildProcessEnv() },
                    (err, stdout, stderr) => {
                        if (err) {
                            const text = stderr?.trim() || err.message;
                            const classified = classifyOsascriptFailure(err, stderr ?? "");
                            reject(new OsascriptError(classified.kind, classified.exitCode, text, err));
                            return;
                        }
                        resolve(stdout);
                    }
                );
            } catch (error) {
                // execFile refuses some arguments synchronously (for example text containing NUL).
                // No process exists, so nothing was sent.
                const message = error instanceof Error ? error.message : String(error);
                reject(new OsascriptError("spawn_error", null, message, error));
                return;
            }
            // Writing the script to stdin can throw EPIPE if the child died before reading it
            // (e.g. osascript not found / killed). Without a listener that error is unhandled
            // and crashes the process; route it to reject() so the caller sees a normal failure.
            child.stdin?.on("error", error => {
                reject(new OsascriptError("spawn_error", null, error.message, error));
            });
            try {
                child.stdin?.end(script);
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                reject(new OsascriptError("spawn_error", null, message, e));
            }
        });
    }
}

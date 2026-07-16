/**
 * A bounded in-memory ring buffer of recent log lines, so the app's "Server Logs" screen
 * can fetch them read-only over the password-authed API (there is no on-disk log file).
 *
 * It plugs into {@link createConsoleLogger}'s `sink` option: wire {@link LogBuffer.sink} as
 * the logger sink (tee'd with the console write) and every emitted line is captured here.
 * The line text is already redacted by the logger's `stringify` (secret-keyed values are
 * replaced before the sink is called), so nothing sensitive is buffered.
 */

import type { LogLevel } from "./logger";

export interface LogBufferEntry {
    time: number;
    level: LogLevel;
    line: string;
}

export class LogBuffer {
    readonly #max: number;
    readonly #entries: LogBufferEntry[] = [];
    readonly #now: () => number;

    /**
     * Optional real-time subscriber, called with each entry as it lands. The backend sets this
     * to emit a `new-log` socket event so the app's Server Logs screen streams live (the screen
     * listens for `new-log`; without a producer it stayed empty). A throwing subscriber must never
     * break logging, so the call is guarded.
     */
    onPush?: (entry: LogBufferEntry) => void;

    constructor(max = 500, now: () => number = () => Date.now()) {
        this.#max = Math.max(1, max);
        this.#now = now;
    }

    /** Append a line, evicting the oldest once the cap is exceeded. */
    push(level: LogLevel, line: string): void {
        const entry: LogBufferEntry = { time: this.#now(), level, line };
        this.#entries.push(entry);
        const overflow = this.#entries.length - this.#max;
        if (overflow > 0) this.#entries.splice(0, overflow);
        if (this.onPush) {
            try {
                this.onPush(entry);
            } catch {
                // A broken subscriber (e.g. a socket mid-teardown) must not stop logging.
            }
        }
    }

    /** Most-recent-last entries, optionally limited to the last `limit`. */
    recent(limit?: number): LogBufferEntry[] {
        if (limit == null || limit >= this.#entries.length) return [...this.#entries];
        return this.#entries.slice(this.#entries.length - Math.max(0, limit));
    }

    /** Recent lines as a single newline-joined, ISO-timestamped string for display. */
    text(limit?: number): string {
        return this.recent(limit)
            .map(e => `${new Date(e.time).toISOString()} ${e.line}`)
            .join("\n");
    }

    /** A sink compatible with `createConsoleLogger({ sink })` — appends every line here. */
    sink(): (level: LogLevel, line: string) => void {
        return (level, line) => this.push(level, line);
    }
}

/**
 * A `createConsoleLogger({ sink })` sink that BOTH captures each already-redacted line into the
 * buffer AND writes it to the console (stdout/stderr) — i.e. a tee. Use this so wiring the buffer
 * doesn't silence the normal console output. Redaction happens upstream in the logger's
 * `stringify`, so only safe text reaches the buffer.
 */
export function bufferedConsoleSink(buffer: LogBuffer): (level: LogLevel, line: string) => void {
    return (level, line) => {
        buffer.push(level, line);
        const fn = level === "error" || level === "fatal" ? console.error : console.log;
        fn(line);
    };
}

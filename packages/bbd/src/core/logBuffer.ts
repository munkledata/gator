/**
 * A bounded in-memory ring buffer of recent log lines. The daemon uses one owned subscriber to
 * sequence rotating-file output and, in the packaged app, live delivery through the closed Electron
 * child/preload bridge. It is not a remote fetch or Socket.IO log channel.
 *
 * It plugs into {@link createConsoleLogger}'s `sink` option: wire {@link LogBuffer.sink} as
 * the logger sink (tee'd with the console write) and every emitted line is captured here.
 * The line text is already redacted by the logger's `stringify` (secret-keyed values are
 * replaced before the sink is called), so nothing sensitive is buffered.
 */

import { sanitizeLogText, type LogLevel } from "./logger";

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
     * Optional process-owned subscriber, called with each entry as it lands. Current composition
     * writes the durable file first and can then forward a safe entry to the packaged renderer's
     * closed bridge. A throwing subscriber must never break logging, so the call is guarded.
     */
    onPush?: (entry: LogBufferEntry) => void;

    constructor(max = 500, now: () => number = () => Date.now()) {
        this.#max = Math.max(1, max);
        this.#now = now;
    }

    /** Append a line, evicting the oldest once the cap is exceeded. */
    push(level: LogLevel, line: string): void {
        // Keep the sink safe even if a future caller bypasses createConsoleLogger and pushes a
        // preformatted line directly. The sanitizer is idempotent, so normal logger traffic is
        // unchanged apart from defense in depth.
        const entry: LogBufferEntry = { time: this.#now(), level, line: sanitizeLogText(line) };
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

    /** Remove every retained entry and report the exact count. Clearing is not a new log event. */
    clear(): number {
        const removed = this.#entries.length;
        this.#entries.splice(0, removed);
        return removed;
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

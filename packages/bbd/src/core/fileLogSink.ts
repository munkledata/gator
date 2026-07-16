import fs from "node:fs";
import path from "node:path";
import type { LogBufferEntry } from "./logBuffer";

/**
 * An opt-in on-disk log sink with size-based rotation. The daemon otherwise keeps logs only in a
 * bounded in-memory ring buffer (lost on restart), yet the dashboard ships an "Open Log Location"
 * button; when `persistLogs` is on, this writes a real rolling log file into that exact folder so
 * the button surfaces something useful for support/debugging.
 *
 * Rotation is size-bounded (not time-bounded) so total disk use is capped regardless of log volume:
 * once `bbd.log` passes `maxBytes` it becomes `bbd.log.1`, the prior `.1` shifts to `.2`, and the
 * oldest beyond `maxFiles` is deleted. Every filesystem call is guarded — a disk error must never
 * break logging (the same contract as {@link LogBuffer}'s `onPush`). No external dependency.
 */
export interface FileLogSinkOptions {
    /** Rotate once the active file would exceed this many bytes. Default 5 MB. */
    maxBytes?: number;
    /** Rotated backups to keep (`bbd.log.1` … `bbd.log.N`). Default 4 (≈25 MB total with the default size). */
    maxFiles?: number;
    /** Active log file name. Default "bbd.log". */
    fileName?: string;
}

export interface FileLogSink {
    /** Append one already-redacted log entry, rotating first if the file is full. */
    write(entry: LogBufferEntry): void;
}

export function createFileLogSink(dir: string, opts?: FileLogSinkOptions): FileLogSink {
    const maxBytes = Math.max(1, opts?.maxBytes ?? 5 * 1024 * 1024);
    const maxFiles = Math.max(0, opts?.maxFiles ?? 4);
    const fileName = opts?.fileName ?? "bbd.log";
    const active = path.join(dir, fileName);
    const rotated = (i: number): string => path.join(dir, `${fileName}.${i}`);

    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch {
        // If the dir can't be created, every write() below no-ops (guarded) — logging never breaks.
    }

    // Track the active file's size in memory to avoid a stat() per line; seed it from any existing
    // file so appends across restarts still rotate at the right point.
    let currentSize = 0;
    try {
        currentSize = fs.statSync(active).size;
    } catch {
        currentSize = 0;
    }

    const rotate = (): boolean => {
        try {
            if (maxFiles === 0) {
                fs.rmSync(active, { force: true });
                return true;
            }
            fs.rmSync(rotated(maxFiles), { force: true }); // drop the oldest
            for (let i = maxFiles - 1; i >= 1; i--) {
                if (fs.existsSync(rotated(i))) fs.renameSync(rotated(i), rotated(i + 1));
            }
            fs.renameSync(active, rotated(1));
            return true;
        } catch {
            // Rotation failed (e.g. a locked file) — keep appending to the active file rather than losing lines.
            return false;
        }
    };

    return {
        write(entry: LogBufferEntry): void {
            try {
                const line = `${new Date(entry.time).toISOString()} [${entry.level}] ${entry.line}\n`;
                const bytes = Buffer.byteLength(line);
                if (currentSize > 0 && currentSize + bytes > maxBytes && rotate()) currentSize = 0;
                fs.appendFileSync(active, line);
                currentSize += bytes;
            } catch {
                // A disk/permission error must never break the log pipeline.
            }
        }
    };
}

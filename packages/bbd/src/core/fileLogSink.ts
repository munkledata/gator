import fs from "node:fs";
import path from "node:path";
import type { LogBufferEntry } from "./logBuffer";
import { sanitizeLogText } from "./logger";
import {
    appendOwnerOnlyFile,
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileSize,
    ownerOnlyFileStats,
    removeOwnerOnlyFile,
    renameOwnerOnlyFile,
    type OwnerOnlyDirectory
} from "./ownerOnlyFs";

export const DEFAULT_FILE_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_FILE_LOG_MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
export const FILE_LOG_OMISSION_LINE = "[log entry omitted: exceeded per-file size limit]\n";

/**
 * The daemon's on-disk log sink with size-based rotation. Warnings and above always reach this
 * sink; `persistLogs` additionally includes lower-level entries that reach the log buffer. The
 * dashboard's "Open Log Location" button opens the folder containing this rolling file.
 *
 * Rotation plus startup and recurring maintenance bound both retained bytes and age. Every
 * filesystem call is guarded — a disk error must never break logging (the same contract as
 * {@link LogBuffer}'s `onPush`). No external dependency.
 */
export interface FileLogSinkOptions {
    /** Rotate once the active file would exceed this many bytes. Default 5 MB. */
    maxBytes?: number;
    /** Rotated backups to keep (`bbd.log.1` … `bbd.log.N`). Default 4 (≈25 MB total with the default size). */
    maxFiles?: number;
    /** Active log file name. Default "bbd.log". */
    fileName?: string;
    /** Delete retained files at or beyond this age. Default 30 days. */
    retentionMs?: number;
    /** Injectable wall clock for exact retention-boundary tests. */
    now?: () => number;
    /** Maximum time between age-retention passes while logs are being written. Default 15 minutes. */
    maintenanceIntervalMs?: number;
    /** Exact, direct app-owned filenames that purge() should also remove. */
    additionalPurgeFiles?: readonly string[];
}

export interface FileLogPurgeResult {
    filesRemoved: number;
    bytesRemoved: number;
    /** True only when storage was available and every exact target was absent or safely removed. */
    complete: boolean;
}

export interface FileLogSink {
    /** Append one already-redacted log entry, rotating first if the file is full. */
    write(entry: LogBufferEntry): void;
    /** Remove the active file, every numeric generation, and configured exact app-owned files. */
    purge(): FileLogPurgeResult;
}

function isDirectFileName(fileName: string): boolean {
    return Boolean(fileName) && fileName !== "." && fileName !== ".." && path.basename(fileName) === fileName;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function generationSuffix(fileName: string, candidate: string): string | null {
    const prefix = `${fileName}.`;
    if (!candidate.startsWith(prefix)) return null;
    const suffix = candidate.slice(prefix.length);
    return /^\d+$/.test(suffix) ? suffix : null;
}

interface ManagedDirectoryEntry {
    name: string;
    isFile: boolean;
    isSymbolicLink: boolean;
}

function readMatchingDirectoryEntries(
    storage: OwnerOnlyDirectory,
    matches: (name: string) => boolean
): ManagedDirectoryEntry[] {
    assertOwnerOnlyDirectory(storage);
    const directory = fs.opendirSync(storage.path, { bufferSize: 1 });
    const entries: ManagedDirectoryEntry[] = [];
    let readFailure: unknown;
    let readFailed = false;
    try {
        while (true) {
            const entry = directory.readSync();
            if (!entry) break;
            if (!matches(entry.name)) continue;
            entries.push({
                name: entry.name,
                isFile: entry.isFile(),
                isSymbolicLink: entry.isSymbolicLink()
            });
        }
    } catch (error) {
        readFailure = error;
        readFailed = true;
    }
    try {
        directory.closeSync();
    } catch (error) {
        if (!readFailed) throw error;
    }
    if (readFailed) throw readFailure;
    assertOwnerOnlyDirectory(storage);
    return entries;
}

/** Pre-screen special files before ownerOnlyFileStats opens them (opening a FIFO could block). */
function candidateExistsAsRegularFile(directory: OwnerOnlyDirectory, fileName: string): boolean | null {
    try {
        const stats = fs.lstatSync(path.join(directory.path, fileName));
        return stats.isFile() && !stats.isSymbolicLink();
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
}

export function createFileLogSink(dir: string, opts?: FileLogSinkOptions): FileLogSink {
    const maxBytes = Math.max(1, Math.floor(opts?.maxBytes ?? 5 * 1024 * 1024));
    const maxFiles = Math.max(0, Math.floor(opts?.maxFiles ?? 4));
    const retentionMs = Math.max(0, Math.floor(opts?.retentionMs ?? DEFAULT_FILE_LOG_RETENTION_MS));
    const requestedMaintenanceIntervalMs = Math.floor(
        opts?.maintenanceIntervalMs ?? DEFAULT_FILE_LOG_MAINTENANCE_INTERVAL_MS
    );
    // Never let a custom short retention period wait longer than its own duration for the next
    // pass. A zero-retention test/config still gets a finite one-millisecond write cadence.
    const maintenanceIntervalMs = Math.min(
        Math.max(1, requestedMaintenanceIntervalMs),
        Math.max(1, retentionMs)
    );
    const fileName = opts?.fileName ?? "bbd.log";
    const now = opts?.now ?? Date.now;
    const noOp: FileLogSink = {
        write: () => undefined,
        purge: () => ({ filesRemoved: 0, bytesRemoved: 0, complete: false })
    };
    const additionalPurgeFiles = [...new Set(opts?.additionalPurgeFiles ?? [])];
    if (
        !Number.isFinite(maxBytes) ||
        !Number.isFinite(maxFiles) ||
        !Number.isFinite(retentionMs) ||
        !Number.isFinite(maintenanceIntervalMs) ||
        !isDirectFileName(fileName) ||
        additionalPurgeFiles.some(candidate => !isDirectFileName(candidate))
    )
        return noOp;
    const rotated = (i: number): string => `${fileName}.${i}`;

    let directory: OwnerOnlyDirectory;
    try {
        directory = ensureOwnerOnlyDirectory(dir);
    } catch {
        // Unsafe/unavailable log storage disables only the disk sink; logging itself never breaks.
        return noOp;
    }

    const maintainRetainedFiles = (currentTime: number): boolean => {
        if (!Number.isFinite(currentTime)) return false;
        try {
            // Validate every exact managed file before deleting anything. A symlink, hardlink,
            // FIFO, or foreign-owner file disables the pass without following or modifying it.
            const retained: { name: string; suffix: string | null; size: number; mtimeMs: number }[] = [];
            const entries = readMatchingDirectoryEntries(directory, name =>
                name === fileName || generationSuffix(fileName, name) !== null
            );
            for (const entry of entries) {
                const suffix = generationSuffix(fileName, entry.name);
                if (!entry.isFile || entry.isSymbolicLink) throw new Error("unsafe retained log target");
                const stats = ownerOnlyFileStats(directory, entry.name);
                if (!stats) continue;
                retained.push({
                    name: entry.name,
                    suffix,
                    size: Number(stats.size),
                    mtimeMs: Number(stats.mtimeMs)
                });
            }
            for (const candidate of retained) {
                const generation = candidate.suffix === null ? null : BigInt(candidate.suffix);
                const canonicalGeneration = generation === null || candidate.suffix === generation.toString();
                const generationAllowed =
                    generation === null ||
                    (canonicalGeneration && generation >= 1n && generation <= BigInt(maxFiles));
                const expired = currentTime - candidate.mtimeMs >= retentionMs;
                if (!generationAllowed || expired || candidate.size > maxBytes) {
                    removeOwnerOnlyFile(directory, candidate.name);
                }
            }
            return true;
        } catch {
            return false;
        }
    };

    const initialMaintenanceAt = now();
    if (!maintainRetainedFiles(initialMaintenanceAt)) return noOp;
    let lastMaintenanceAt = initialMaintenanceAt;

    // Track the active size for purge/rotation state and seed it from an existing file. write()
    // refreshes it before each append so a second sink instance cannot bypass the strict cap.
    let currentSize = 0;
    try {
        currentSize = ownerOnlyFileSize(directory, fileName) ?? 0;
    } catch {
        return noOp;
    }

    const rotate = (): boolean => {
        try {
            if (maxFiles === 0) {
                removeOwnerOnlyFile(directory, fileName);
                return true;
            }
            removeOwnerOnlyFile(directory, rotated(maxFiles)); // drop the oldest
            for (let i = maxFiles - 1; i >= 1; i--) {
                if (ownerOnlyFileSize(directory, rotated(i)) !== null) {
                    renameOwnerOnlyFile(directory, rotated(i), rotated(i + 1));
                }
            }
            renameOwnerOnlyFile(directory, fileName, rotated(1));
            return true;
        } catch {
            // Skipping this entry is safer than exceeding the strict per-file cap.
            return false;
        }
    };

    return {
        write(entry: LogBufferEntry): void {
            try {
                const currentTime = now();
                if (!Number.isFinite(currentTime)) return;
                if (
                    currentTime < lastMaintenanceAt ||
                    currentTime - lastMaintenanceAt >= maintenanceIntervalMs
                ) {
                    // A long-lived daemon must not rely on a restart to enforce the age boundary.
                    // The cadence avoids a directory scan on every individual log line.
                    if (!maintainRetainedFiles(currentTime)) return;
                    lastMaintenanceAt = currentTime;
                }

                // Treat disk as a final trust boundary too: FileLogSink is public and tests/tools
                // can write entries directly instead of arriving through createConsoleLogger.
                const normalLine = `${new Date(entry.time).toISOString()} [${entry.level}] ${sanitizeLogText(
                    entry.line
                )}\n`;
                const normalBytes = Buffer.byteLength(normalLine);
                const line = normalBytes <= maxBytes ? normalLine : FILE_LOG_OMISSION_LINE;
                const bytes = Buffer.byteLength(line);
                if (bytes > maxBytes) return;

                // Refresh before each append so another sink instance cannot make the cached size
                // understate the file. Never append when rotation fails: every retained file stays
                // at or below maxBytes, including for a single huge sanitized entry.
                currentSize = ownerOnlyFileSize(directory, fileName) ?? 0;
                if (currentSize + bytes > maxBytes) {
                    if (!rotate()) return;
                    currentSize = 0;
                }
                appendOwnerOnlyFile(directory, fileName, line);
                currentSize += bytes;
            } catch {
                // A disk/permission error must never break the log pipeline.
            }
        },
        purge(): FileLogPurgeResult {
            let filesRemoved = 0;
            let bytesRemoved = 0;
            let complete = true;
            const targets = new Set<string>([fileName, ...additionalPurgeFiles]);

            try {
                const entries = readMatchingDirectoryEntries(
                    directory,
                    name => generationSuffix(fileName, name) !== null
                );
                for (const entry of entries) {
                    targets.add(entry.name);
                }
            } catch {
                // Known exact targets can still be attempted, but unknown generations may remain.
                complete = false;
            }

            for (const target of targets) {
                try {
                    const regular = candidateExistsAsRegularFile(directory, target);
                    if (regular === null) continue;
                    if (!regular) {
                        complete = false;
                        continue;
                    }
                    const stats = ownerOnlyFileStats(directory, target);
                    if (!stats) continue;
                    const removed = removeOwnerOnlyFile(directory, target);
                    if (!removed) continue;
                    filesRemoved += 1;
                    bytesRemoved += Number(stats.size);
                    if (target === fileName) currentSize = 0;
                } catch {
                    // One unsafe or unavailable file must not prevent independent safe removals.
                    complete = false;
                }
            }

            try {
                assertOwnerOnlyDirectory(directory);
            } catch {
                complete = false;
            }

            return { filesRemoved, bytesRemoved, complete };
        }
    };
}

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { abortReason, UploadFileSizeLimitError } from "./multipartUpload";

/** One cleanup tick/request handles a finite number of directories without parallel removals. */
export const DEFAULT_STAGING_SWEEP_BATCH_SIZE = 64;

// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component. Node 24 exposes O_NOFOLLOW
// but not this macOS SDK flag, so use the documented numeric value on Darwin only.
const MACOS_O_NOFOLLOW_ANY = 0x20000000;

export type StagingPrefix = "gator-upload-" | "gator-icon-";

/** The configured staging folder, with macOS aliases (`/var` -> `/private/var`) resolved once. */
export interface SecureStagingRoot {
    readonly path: string;
}

/** One upload's private folder directly under the root. */
export interface SecureStagingDirectory {
    readonly path: string;
}

export interface StagedUploadFile {
    readonly size: number;
    /** Present when the default streaming writer observed every byte in order. */
    readonly sha256?: string;
}

export function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

export function nonNegativeSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
    return value;
}

export function isErrno(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function noFollowFlags(flags: number): number {
    if (typeof fsConstants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for secure upload staging");
    }
    // Darwin rejects combining O_NOFOLLOW with O_NOFOLLOW_ANY (EINVAL). The latter is strictly
    // stronger and covers the final component as well; other platforms retain ordinary NOFOLLOW.
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW);
}

/**
 * Create the configured root when it is missing and resolve accepted parent aliases (notably macOS
 * `/var` -> `/private/var`) once, so every later path is canonical. The configured final component
 * itself may never be a symlink.
 */
export async function prepareSecureStagingRoot(directory: string): Promise<SecureStagingRoot> {
    const requestedPath = path.resolve(directory);
    await fs.mkdir(requestedPath, { recursive: true });
    const stats = await fs.lstat(requestedPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error("configured upload staging root is not a real directory");
    }
    return { path: await fs.realpath(requestedPath) };
}

/** One private (0700) folder per upload, named with a fresh UUID so two uploads never collide. */
export async function createSecureStagingDirectory(
    root: SecureStagingRoot,
    prefix: StagingPrefix
): Promise<SecureStagingDirectory> {
    const stagingPath = path.join(root.path, `${prefix}${randomUUID()}`);
    await fs.mkdir(stagingPath, { mode: 0o700 });
    return { path: stagingPath };
}

/** Remove one upload's folder and whatever it holds. Something already gone counts as removed. */
export async function removeSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: SecureStagingDirectory
): Promise<void> {
    const candidate = path.resolve(stagingDirectory.path);
    if (path.dirname(candidate) !== root.path) {
        throw new Error("staging path is outside the configured staging directory");
    }
    await fs.rm(candidate, { recursive: true, force: true });
}

/**
 * Restart a folder's retention clock. The sweep ages folders by mtime, which a file write inside
 * does not advance, and Messages reads a handed-off folder after the response.
 */
export async function touchStagingDirectory(stagingDirectory: SecureStagingDirectory, when: Date): Promise<void> {
    await fs.utimes(stagingDirectory.path, when, when);
}

/** Open a staged file for reading without following a symlink anywhere in its path. */
export function openStagedUploadFile(filePath: string): ReturnType<typeof fs.open> {
    return fs.open(filePath, noFollowFlags(fsConstants.O_RDONLY));
}

/** Read one staged file whole, refusing a file larger than `maxBytes` before reading any of it. */
export async function readStagedUploadFile(filePath: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    nonNegativeSafeInteger(maxBytes, "maxBytes");
    if (signal?.aborted) throw abortReason(signal);
    const handle = await openStagedUploadFile(filePath);
    try {
        const { size } = await handle.stat();
        if (size > maxBytes) throw new UploadFileSizeLimitError(maxBytes);
        return await handle.readFile({ signal });
    } catch (error) {
        if (signal?.aborted) throw abortReason(signal);
        throw error;
    } finally {
        await handle.close();
    }
}

/**
 * Remove staging folders older than `maxAgeMs`. iMessage handoffs outlive the HTTP response while
 * imagent copies the file to MMCS, so the age is generous and nothing younger is ever touched.
 * Only entries with the given prefix are considered; a symlink is unlinked, never followed.
 *
 * `onAged` runs for every folder past its window, whether or not it could be removed, so a
 * handed-off folder's reserved bytes are given back even when the folder itself has to wait for a
 * later sweep. Before that, a folder the sweep could not inspect kept its bytes reserved until the
 * next restart.
 */
export async function sweepOldStagingDirs(
    dir: string,
    prefix: StagingPrefix,
    maxAgeMs: number,
    onAged?: (path: string) => Promise<void> | void,
    removePath?: (path: string) => Promise<void>,
    maxEntries = DEFAULT_STAGING_SWEEP_BATCH_SIZE
): Promise<{ removed: number; failed: number }> {
    const root = await prepareSecureStagingRoot(dir);
    const removalLimit = positiveSafeInteger(maxEntries, "maxEntries");
    let names: string[];
    try {
        names = await fs.readdir(root.path);
    } catch (error) {
        return { removed: 0, failed: isErrno(error, "ENOENT") ? 0 : 1 };
    }
    const now = Date.now();
    let removed = 0;
    let failed = 0;
    // Young entries cost nothing against the per-sweep budget, so they cannot hide an old folder.
    for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        if (removed + failed >= removalLimit) break;
        const stagingPath = path.join(root.path, name);
        let aged = true;
        try {
            const stats = await fs.lstat(stagingPath);
            aged = now - stats.mtimeMs > maxAgeMs;
        } catch (error) {
            // Gone between the listing and the stat: nothing to do. Anything else cannot be
            // inspected, so treat it as aged and let the removal attempt report the problem.
            if (isErrno(error, "ENOENT")) continue;
        }
        if (!aged) continue;
        let cleaned = true;
        try {
            if (removePath) {
                await removePath(stagingPath);
            } else {
                await fs.rm(stagingPath, { recursive: true, force: true });
            }
        } catch {
            cleaned = false;
        }
        try {
            await onAged?.(stagingPath);
        } catch {
            cleaned = false;
        }
        if (cleaned) removed += 1;
        else failed += 1;
    }
    return { removed, failed };
}

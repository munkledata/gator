import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { ensureOwnerOnlyDirectory } from "../core/ownerOnlyFs";
import { withSafeErrorCode } from "../core/safeError";
import {
    assertDirectChildName,
    copyExactly,
    handleReader,
    isMissing,
    openForRead,
    removeQuietly,
    withFile,
    writeFileAtomically,
    WriteOutcomeUnknownError
} from "./destinationFs";

/**
 * Produces a consistent standalone snapshot of the live Apple chat.db.
 *
 * Uses SQLite's Online Backup API (better-sqlite3 `db.backup()`) on a fresh dedicated
 * read-only connection: the backup only reads source pages and transparently restarts
 * if Messages.app writes mid-copy, so the result is a single valid .db file with the
 * WAL merged in. A raw `cp` of a live WAL database can be torn — never do that.
 *
 * The snapshot is always written to LOCAL scratch space first, checked with SQLite's
 * `PRAGMA quick_check`, then copied into a random partial file at the destination and renamed
 * into place (destinationFs.ts). SQLite never writes pages directly over a network mount (slow,
 * and backup restarts would amplify it), a half-copied file on the destination never looks like
 * a valid snapshot, and a snapshot that fails its check never reaches the destination.
 */
export class ChatDbSnapshotter {
    readonly #chatDbPath: string;
    readonly #tmpDir: string;

    /** @param tmpDir Local scratch dir (under userData) for the intermediate snapshot. */
    constructor(chatDbPath: string, tmpDir: string) {
        this.#chatDbPath = chatDbPath;
        this.#tmpDir = tmpDir;
    }

    /**
     * Snapshot chat.db into `destDir/<name>` and return the bytes written.
     * Throws a friendly error when chat.db is unreadable (usually missing Full Disk Access).
     */
    async snapshot(destDir: string, name: string): Promise<{ name: string; bytes: number }> {
        let localCopy = "";
        let bytes: number;
        try {
            assertDirectChildName(name);
            // Keep SQLite away from a predictable pathname: better-sqlite3's backup follows an
            // existing symbolic link. The scratch folder is the owner's alone (mode 0700).
            const scratch = ensureOwnerOnlyDirectory(this.#tmpDir);
            localCopy = path.join(scratch.path, `.chat-db-snapshot.${process.pid}.${randomUUID()}.tmp`);
            await backupChatDb(this.#chatDbPath, localCopy);
            bytes = await copySnapshotFile(localCopy, destDir, name);
        } catch (error) {
            if (localCopy) {
                await removeQuietly(localCopy);
                await removeQuietly(`${localCopy}-wal`);
                await removeQuietly(`${localCopy}-shm`);
            }
            throw publicSnapshotError(error);
        }
        // The snapshot is saved; a local copy that cannot be removed is reported on its own.
        try {
            await fsp.unlink(localCopy);
        } catch (error) {
            if (!isMissing(error)) throw withSafeErrorCode(new Error(SNAPSHOT_CLEANUP_OUTCOME_UNKNOWN_ERROR), error);
        }
        return { name, bytes };
    }
}

const SNAPSHOT_SAVE_ERROR = "Messages database snapshot could not be safely saved.";
const SNAPSHOT_OUTCOME_UNKNOWN_ERROR = "Messages database snapshot save outcome could not be confirmed.";
const SNAPSHOT_CLEANUP_OUTCOME_UNKNOWN_ERROR =
    "Messages database snapshot was saved, but temporary-file cleanup could not be confirmed.";
const SNAPSHOT_SOURCE_ENDED_ERROR = "Snapshot source ended before its size.";
const SNAPSHOT_INTEGRITY_ERROR =
    "The Messages database snapshot failed its integrity check, so it was not saved.";

/** Gator could not open the Messages database, usually because Full Disk Access is missing. */
export class SourceAccessError extends Error {}

/** The fresh snapshot is not a sound SQLite database; nothing was written to the destination. */
export class SnapshotIntegrityError extends Error {}

async function backupChatDb(chatDbPath: string, localCopy: string): Promise<void> {
    let db: InstanceType<typeof Database>;
    try {
        db = new Database(chatDbPath, { readonly: true, fileMustExist: true });
    } catch {
        throw new SourceAccessError("Cannot open the Messages database — is Full Disk Access granted?");
    }
    try {
        await db.backup(localCopy);
    } finally {
        db.close();
    }
    assertSnapshotIntact(localCopy);
}

/**
 * Re-open the fresh local snapshot and run `PRAGMA quick_check` before anything reaches the
 * destination, so a backup that reports success always holds a database that opens. The copy is
 * in WAL mode like chat.db. This private scratch file is opened read-write on purpose: closing
 * that connection removes the -wal/-shm companions a read-only open would leave behind, and
 * quick_check itself writes nothing, so the bytes copied afterwards are the backup's own.
 */
function assertSnapshotIntact(localCopy: string): void {
    let verdict: unknown;
    try {
        const copy = new Database(localCopy, { fileMustExist: true });
        try {
            verdict = copy.pragma("quick_check", { simple: true });
        } finally {
            copy.close();
        }
    } catch (error) {
        throw withSafeErrorCode(new SnapshotIntegrityError(SNAPSHOT_INTEGRITY_ERROR), error);
    }
    if (verdict !== "ok") throw new SnapshotIntegrityError(SNAPSHOT_INTEGRITY_ERROR);
}

/** Copy the local snapshot into `destDir/name` through a partial file and return its size. */
async function copySnapshotFile(localCopy: string, destDir: string, name: string): Promise<number> {
    await fsp.mkdir(destDir, { recursive: true });
    // The configured destination may pass through links or aliases such as /var -> /private/var;
    // the files below it are opened without following links.
    const directoryPath = await fsp.realpath(destDir);
    return withFile(await openForRead(localCopy), async source => {
        const size = safeFileSize((await source.stat({ bigint: true })).size);
        await writeFileAtomically(directoryPath, name, stage =>
            copyExactly(handleReader(source), stage, size, SNAPSHOT_SOURCE_ENDED_ERROR)
        );
        return size;
    });
}

function safeFileSize(size: bigint): number {
    if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("Snapshot size is outside the supported range.");
    }
    return Number(size);
}

function publicSnapshotError(error: unknown): Error {
    if (error instanceof SourceAccessError || error instanceof SnapshotIntegrityError) return error;
    if (error instanceof WriteOutcomeUnknownError) {
        return withSafeErrorCode(new Error(SNAPSHOT_OUTCOME_UNKNOWN_ERROR), error);
    }
    return withSafeErrorCode(new Error(SNAPSHOT_SAVE_ERROR), error);
}

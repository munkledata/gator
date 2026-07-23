import Database from "better-sqlite3";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Produces a consistent standalone snapshot of the live Apple chat.db.
 *
 * Uses SQLite's Online Backup API (better-sqlite3 `db.backup()`) on a fresh dedicated
 * read-only connection: the backup only reads source pages and transparently restarts
 * if Messages.app writes mid-copy, so the result is a single valid .db file with the
 * WAL merged in. A raw `cp` of a live WAL database can be torn — never do that.
 *
 * The snapshot is always written to LOCAL temp space first, then stream-copied to the
 * destination as `<name>.partial` and renamed into place. SQLite never writes pages
 * directly over a network mount (slow, and backup restarts would amplify it), and a
 * half-copied file on the destination never looks like a valid snapshot.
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
        await fsp.mkdir(this.#tmpDir, { recursive: true });
        await fsp.mkdir(destDir, { recursive: true });
        const localTmp = path.join(this.#tmpDir, `${name}.tmp`);

        let db: InstanceType<typeof Database> | null = null;
        try {
            try {
                db = new Database(this.#chatDbPath, { readonly: true, fileMustExist: true });
            } catch (e) {
                throw new Error(
                    `Cannot open the Messages database at ${this.#chatDbPath} — is Full Disk Access granted? (${(e as Error).message})`
                );
            }
            await db.backup(localTmp);
        } finally {
            db?.close();
        }

        try {
            const { size } = await fsp.stat(localTmp);
            const partial = path.join(destDir, `${name}.partial`);
            await copyFileStreaming(localTmp, partial);
            await fsp.rename(partial, path.join(destDir, name));
            return { name, bytes: size };
        } finally {
            await fsp.rm(localTmp, { force: true });
        }
    }
}

/** Stream copy (constant memory) — attachment files and snapshots can be huge. */
export async function copyFileStreaming(src: string, dest: string): Promise<void> {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await new Promise<void>((resolve, reject) => {
        const read = fs.createReadStream(src);
        const write = fs.createWriteStream(dest);
        read.on("error", err => {
            write.destroy();
            reject(err);
        });
        write.on("error", err => {
            read.destroy();
            reject(err);
        });
        write.on("finish", () => resolve());
        read.pipe(write);
    });
}

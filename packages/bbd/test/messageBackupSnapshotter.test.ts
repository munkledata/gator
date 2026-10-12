import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import fs, {
    appendFileSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    truncateSync,
    writeFileSync
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatDbSnapshotter } from "../src/message-backup/ChatDbSnapshotter";

const SNAPSHOT_SAVE_ERROR = "Messages database snapshot could not be safely saved.";
const SNAPSHOT_OUTCOME_UNKNOWN_ERROR =
    "Messages database snapshot save outcome could not be confirmed.";
const SNAPSHOT_CLEANUP_UNKNOWN_ERROR =
    "Messages database snapshot was saved, but temporary-file cleanup could not be confirmed.";

function makeDirs() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-snapshot-"));
    return {
        root,
        src: path.join(root, "chat.db"),
        tmp: path.join(root, "tmp"),
        dest: path.join(root, "dest"),
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

/** Build a WAL-mode source DB like the real chat.db. */
function seedSource(srcPath: string, rows: number): void {
    const db = new Database(srcPath);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT)");
    const insert = db.prepare("INSERT INTO message (text) VALUES (?)");
    for (let i = 0; i < rows; i++) insert.run(`msg ${i}`);
    db.close();
}

function randomSnapshotTemps(directory: string, finalName: string): string[] {
    if (!existsSync(directory)) return [];
    const prefix = `.${finalName}.`;
    return readdirSync(directory).filter(
        entry => entry.startsWith(prefix) && entry.endsWith(".partial")
    );
}

function isRandomSnapshotTemp(filePath: unknown, finalName: string): boolean {
    if (typeof filePath !== "string") return false;
    const base = path.basename(filePath);
    return base.startsWith(`.${finalName}.`) && base.endsWith(".partial");
}

function isRandomLocalSnapshotTemp(filePath: unknown): boolean {
    if (typeof filePath !== "string") return false;
    return /^\.chat-db-snapshot\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(
        path.basename(filePath)
    );
}

function assertFixedError(error: unknown, message: string, canary?: string): boolean {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    if (canary) assert.equal(error.message.includes(canary), false);
    return true;
}

async function completesWithin<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("operation did not settle within the test bound")), timeoutMs);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function terminateChild(child: ReturnType<typeof spawn>): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await completesWithin(exited);
}

test("snapshot produces a standalone, valid copy with all rows", async () => {
    const d = makeDirs();
    try {
        seedSource(d.src, 25);
        const snap = new ChatDbSnapshotter(d.src, d.tmp);
        const result = await snap.snapshot(d.dest, "chat-test.db");

        assert.equal(result.name, "chat-test.db");
        assert.ok(result.bytes > 0);

        // No .partial or temp leftovers (checked BEFORE opening the copy — opening a
        // WAL-mode DB creates -wal/-shm side files even read-only).
        assert.deepEqual(readdirSync(d.dest), ["chat-test.db"]);
        assert.equal(readdirSync(d.tmp).length, 0);

        const copy = new Database(path.join(d.dest, "chat-test.db"), { readonly: true });
        const { n } = copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number };
        copy.close();
        assert.equal(n, 25);
    } finally {
        d.cleanup();
    }
});

test("snapshot succeeds while the source has uncheckpointed WAL writes", async () => {
    const d = makeDirs();
    try {
        seedSource(d.src, 10);
        // Reopen and write WITHOUT closing (live writer with pending WAL frames).
        const writer = new Database(d.src);
        writer.pragma("journal_mode = WAL");
        writer.prepare("INSERT INTO message (text) VALUES (?)").run("in-wal-only");
        assert.ok(existsSync(`${d.src}-wal`), "test setup: WAL file should exist");

        const snap = new ChatDbSnapshotter(d.src, d.tmp);
        await snap.snapshot(d.dest, "chat-live.db");
        writer.close();

        // The snapshot is one standalone file that includes the WAL-only row
        // (checked before opening, which would itself create -wal/-shm side files).
        assert.equal(existsSync(path.join(d.dest, "chat-live.db-wal")), false);
        const copy = new Database(path.join(d.dest, "chat-live.db"), { readonly: true });
        const { n } = copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number };
        copy.close();
        assert.equal(n, 11);
    } finally {
        d.cleanup();
    }
});

test("a missing chat.db fails fast with one path-free Full Disk Access message", async () => {
    const d = makeDirs();
    const privateCanary = "PRIVATE_CHAT_DB_PATH_CANARY";
    try {
        const snap = new ChatDbSnapshotter(path.join(d.root, privateCanary, "chat.db"), d.tmp);
        await assert.rejects(
            () => snap.snapshot(d.dest, "chat-x.db"),
            error => {
                assert.ok(error instanceof Error);
                assert.equal(error.message, "Cannot open the Messages database — is Full Disk Access granted?");
                assert.equal(error.message.includes(privateCanary), false);
                return true;
            }
        );
        // Nothing half-written at the destination.
        assert.equal(existsSync(path.join(d.dest, "chat-x.db")), false);
    } finally {
        d.cleanup();
    }
});

test("legacy deterministic local scratch links and FIFOs remain inert", async t => {
    for (const kind of ["symlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const d = makeDirs();
            const name = `chat-local-legacy-${kind}.db`;
            const legacyLocal = path.join(d.tmp, `${name}.tmp`);
            const outside = path.join(d.root, `local-legacy-${kind}-outside`);
            const canary = `PRIVATE_LOCAL_LEGACY_${kind.toUpperCase()}_CANARY`;
            try {
                seedSource(d.src, 3);
                mkdirSync(d.tmp, { recursive: true, mode: 0o700 });
                if (kind === "symlink") {
                    writeFileSync(outside, canary);
                    symlinkSync(outside, legacyLocal);
                } else {
                    const result = spawn("mkfifo", [legacyLocal]);
                    await completesWithin(new Promise<void>((resolve, reject) => {
                        result.once("exit", code => code === 0 ? resolve() : reject(new Error("mkfifo failed")));
                        result.once("error", reject);
                    }));
                }

                await completesWithin(new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name));

                if (kind === "symlink") {
                    assert.equal(lstatSync(legacyLocal).isSymbolicLink(), true);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else {
                    assert.equal(lstatSync(legacyLocal).isFIFO(), true);
                }
                const copy = new Database(path.join(d.dest, name), { readonly: true });
                assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 3);
                copy.close();
            } finally {
                d.cleanup();
            }
        });
    }
});

test("legacy predictable partial objects remain inert while a random stage commits", async t => {
    for (const kind of ["symlink", "hardlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const d = makeDirs();
            const name = `chat-legacy-${kind}.db`;
            const finalPath = path.join(d.dest, name);
            const legacyPartial = `${finalPath}.partial`;
            const outside = path.join(d.root, `outside-${kind}`);
            const canary = `PRIVATE_SNAPSHOT_LEGACY_${kind.toUpperCase()}_CANARY`;
            let fifoReader: ReturnType<typeof spawn> | undefined;
            try {
                seedSource(d.src, 3);
                mkdirSync(d.dest, { recursive: true });
                if (kind === "symlink") {
                    writeFileSync(outside, canary);
                    symlinkSync(outside, legacyPartial);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary);
                    linkSync(outside, legacyPartial);
                } else {
                    const result = spawn("mkfifo", [legacyPartial]);
                    await completesWithin(new Promise<void>((resolve, reject) => {
                        result.once("exit", code => code === 0 ? resolve() : reject(new Error("mkfifo failed")));
                        result.once("error", reject);
                    }));
                    // The reader keeps the vulnerable baseline finite; the hardened path never
                    // opens this FIFO, so cleanup terminates the still-blocked child.
                    fifoReader = spawn("cat", [legacyPartial], { stdio: "ignore" });
                }

                const result = await completesWithin(
                    new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name)
                );

                assert.equal(result.name, name);
                if (kind === "symlink") assert.equal(lstatSync(legacyPartial).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(legacyPartial).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(legacyPartial).isFIFO(), true);
                if (kind !== "fifo") assert.equal(readFileSync(outside, "utf8"), canary);
                assert.equal(lstatSync(finalPath).isFile(), true);
                assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
            } finally {
                if (fifoReader) await terminateChild(fifoReader);
                d.cleanup();
            }
        });
    }
});

test("unsafe existing final snapshot objects reject without replacement or disclosure", async t => {
    for (const kind of ["symlink", "hardlink", "fifo", "directory"] as const) {
        await t.test(kind, async () => {
            const d = makeDirs();
            const name = `chat-unsafe-${kind}.db`;
            const finalPath = path.join(d.dest, name);
            const outside = path.join(d.root, `outside-final-${kind}`);
            const canary = `PRIVATE_SNAPSHOT_FINAL_${kind.toUpperCase()}_CANARY`;
            try {
                seedSource(d.src, 2);
                mkdirSync(d.dest, { recursive: true });
                if (kind === "symlink") {
                    writeFileSync(outside, canary);
                    symlinkSync(outside, finalPath);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary);
                    linkSync(outside, finalPath);
                } else if (kind === "fifo") {
                    const result = spawn("mkfifo", [finalPath]);
                    await completesWithin(new Promise<void>((resolve, reject) => {
                        result.once("exit", code => code === 0 ? resolve() : reject(new Error("mkfifo failed")));
                        result.once("error", reject);
                    }));
                } else {
                    mkdirSync(finalPath);
                    writeFileSync(path.join(finalPath, "canary"), canary);
                }

                await assert.rejects(
                    () => completesWithin(new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name)),
                    error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, canary)
                );
                if (kind === "symlink") assert.equal(lstatSync(finalPath).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(finalPath).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(finalPath).isFIFO(), true);
                if (kind === "directory") assert.equal(lstatSync(finalPath).isDirectory(), true);
                if (kind === "symlink" || kind === "hardlink") {
                    assert.equal(readFileSync(outside, "utf8"), canary);
                }
                if (kind === "directory") assert.equal(readFileSync(path.join(finalPath, "canary"), "utf8"), canary);
                assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
            } finally {
                d.cleanup();
            }
        });
    }
});

test("snapshot name must remain one direct destination child", async () => {
    const d = makeDirs();
    const outside = path.join(d.root, "escaped.db");
    try {
        seedSource(d.src, 1);
        await assert.rejects(
            () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, "../escaped.db"),
            error => assertFixedError(error, SNAPSHOT_SAVE_ERROR)
        );
        assert.equal(existsSync(outside), false);
    } finally {
        d.cleanup();
    }
});

test("descriptor copy completes short writes and rejects zero progress without replacing the prior snapshot", async t => {
    await t.test("short positive write", async () => {
        const d = makeDirs();
        const name = "chat-short-write.db";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let writeCalls = 0;
        try {
            seedSource(d.src, 8);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomSnapshotTemp(args[0], name)) {
                    const originalWrite = handle.write.bind(handle);
                    Object.defineProperty(handle, "write", {
                        configurable: true,
                        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                            writeCalls += 1;
                            const bounded = writeCalls === 1 ? Math.max(1, Math.floor(length / 2)) : length;
                            return originalWrite(buffer, offset, bounded, position);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name);

            assert.ok(writeCalls >= 2, "a short positive write is completed by another descriptor write");
            const copy = new Database(path.join(d.dest, name), { readonly: true });
            assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 8);
            copy.close();
            assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("zero write", async () => {
        const d = makeDirs();
        const name = "chat-zero-write.db";
        const finalPath = path.join(d.dest, name);
        const prior = "prior-snapshot-canary";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let temporaryCloseCalls = 0;
        try {
            seedSource(d.src, 4);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomSnapshotTemp(args[0], name)) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        write: {
                            configurable: true,
                            value: async (buffer: Uint8Array) => ({ bytesWritten: 0, buffer })
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                temporaryCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_SAVE_ERROR)
            );
            assert.equal(readFileSync(finalPath, "utf8"), prior);
            assert.equal(temporaryCloseCalls, 1);
            assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("a rejecting staged-file close is owned exactly once and preserves the prior snapshot", async () => {
    const d = makeDirs();
    const name = "chat-close-reject.db";
    const finalPath = path.join(d.dest, name);
    const prior = "prior-close-canary";
    const privateCanary = "PRIVATE_SNAPSHOT_CLOSE_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let temporaryCloseCalls = 0;
    try {
        seedSource(d.src, 4);
        mkdirSync(d.dest, { recursive: true });
        writeFileSync(finalPath, prior);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (isRandomSnapshotTemp(args[0], name)) {
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        temporaryCloseCalls += 1;
                        await originalClose();
                        throw new Error(privateCanary);
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
            error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, privateCanary)
        );
        assert.equal(temporaryCloseCalls, 1);
        assert.equal(readFileSync(finalPath, "utf8"), prior);
        assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
});

test("pre-commit sync and destination identity failures preserve the prior snapshot", async t => {
    await t.test("staged file sync failure", async () => {
        const d = makeDirs();
        const name = "chat-file-sync.db";
        const finalPath = path.join(d.dest, name);
        const prior = "prior-file-sync-canary";
        const privateCanary = "PRIVATE_SNAPSHOT_FILE_SYNC_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        try {
            seedSource(d.src, 4);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomSnapshotTemp(args[0], name)) {
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            throw new Error(privateCanary);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, privateCanary)
            );
            assert.equal(readFileSync(finalPath, "utf8"), prior);
            assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("destination root swap", async () => {
        const d = makeDirs();
        const name = "chat-root-swap.db";
        const movedRoot = `${d.dest}.owned`;
        const finalPath = path.join(d.dest, name);
        const prior = "prior-root-swap-canary";
        const replacementCanary = "PRIVATE_SNAPSHOT_REPLACEMENT_ROOT_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let swapped = false;
        try {
            seedSource(d.src, 4);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomSnapshotTemp(args[0], name)) {
                    const originalSync = handle.sync.bind(handle);
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (!swapped) {
                                swapped = true;
                                renameSync(d.dest, movedRoot);
                                mkdirSync(d.dest);
                                writeFileSync(path.join(d.dest, "canary"), replacementCanary);
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, replacementCanary)
            );
            assert.equal(swapped, true);
            assert.equal(readFileSync(path.join(movedRoot, name), "utf8"), prior);
            assert.equal(existsSync(path.join(d.dest, name)), false);
            assert.equal(readFileSync(path.join(d.dest, "canary"), "utf8"), replacementCanary);
            assert.equal(
                randomSnapshotTemps(movedRoot, name).length,
                1,
                "without descriptor-relative unlink, the owned stage remains in the renamed root"
            );
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
            rmSync(movedRoot, { recursive: true, force: true });
        }
    });

    await t.test("same-size staged path swap", async () => {
        const d = makeDirs();
        const name = "chat-temp-swap.db";
        const finalPath = path.join(d.dest, name);
        const prior = "prior-temp-swap-canary";
        const decoyCanary = "PRIVATE_SNAPSHOT_TEMP_SWAP_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let movedTemporary = "";
        let decoyTemporary = "";
        try {
            seedSource(d.src, 4);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? args[0] : "";
                if (isRandomSnapshotTemp(openedPath, name)) {
                    const originalSync = handle.sync.bind(handle);
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (!movedTemporary) {
                                movedTemporary = `${openedPath}.owned`;
                                decoyTemporary = openedPath;
                                renameSync(openedPath, movedTemporary);
                                const originalSize = lstatSync(movedTemporary).size;
                                const decoy = Buffer.alloc(originalSize, 0x78);
                                decoy.write(decoyCanary, 0, "utf8");
                                writeFileSync(decoyTemporary, decoy, { mode: 0o600 });
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, decoyCanary)
            );
            assert.equal(readFileSync(finalPath, "utf8"), prior);
            assert.ok(movedTemporary && existsSync(movedTemporary), "the opened inode is not removed through another name");
            assert.ok(readFileSync(decoyTemporary).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)));
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("same-size existing final replacement before rename", async () => {
        const d = makeDirs();
        const name = "chat-existing-final-swap.db";
        const finalPath = path.join(d.dest, name);
        const movedPrior = path.join(d.dest, `${name}.prior`);
        const prior = "prior-existing-final-canary";
        const decoyCanary = "PRIVATE_SNAPSHOT_EXISTING_FINAL_SWAP_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let swapped = false;
        try {
            seedSource(d.src, 4);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            const canonicalFinalPath = path.join(realpathSync(d.dest), name);
            const canonicalMovedPrior = path.join(realpathSync(d.dest), `${name}.prior`);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomSnapshotTemp(args[0], name)) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperty(handle, "close", {
                        configurable: true,
                        value: async () => {
                            await originalClose();
                            if (!swapped) {
                                swapped = true;
                                renameSync(canonicalFinalPath, canonicalMovedPrior);
                                const decoy = Buffer.alloc(Buffer.byteLength(prior), 0x71);
                                decoy.write(decoyCanary.slice(0, decoy.length), 0, "utf8");
                                writeFileSync(canonicalFinalPath, decoy, { mode: 0o600 });
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, decoyCanary)
            );
            assert.equal(swapped, true);
            assert.equal(readFileSync(movedPrior, "utf8"), prior);
            assert.ok(readFileSync(finalPath).equals(Buffer.from(decoyCanary.slice(0, Buffer.byteLength(prior)).padEnd(Buffer.byteLength(prior), "q"))));
            assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("rename and post-commit verification failures report outcome-not-confirmed", async t => {
    await t.test("rename committed then rejected", async () => {
        const d = makeDirs();
        const name = "chat-rename-unknown.db";
        const finalPath = path.join(d.dest, name);
        const prior = "prior-rename-canary";
        const privateCanary = "PRIVATE_SNAPSHOT_RENAME_CANARY";
        const originalRename = fsp.rename;
        const mutableFsp = fsp as { rename: typeof fsp.rename };
        let committedTemporary = "";
        try {
            seedSource(d.src, 6);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
                committedTemporary = String(args[0]);
                await Reflect.apply(originalRename, fsp, args);
                throw new Error(privateCanary);
            }) as typeof fsp.rename;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_OUTCOME_UNKNOWN_ERROR, privateCanary)
            );
            const copy = new Database(finalPath, { readonly: true });
            assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 6);
            copy.close();
            assert.equal(existsSync(committedTemporary), false);
            assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
        } finally {
            mutableFsp.rename = originalRename;
            d.cleanup();
        }
    });

    await t.test("final path swapped after rename", async () => {
        const d = makeDirs();
        const name = "chat-final-swap.db";
        const finalPath = path.join(d.dest, name);
        const committedPath = path.join(d.dest, `${name}.committed`);
        const prior = "prior-final-swap-canary";
        const decoyCanary = "PRIVATE_SNAPSHOT_FINAL_SWAP_CANARY";
        const originalRename = fsp.rename;
        const mutableFsp = fsp as { rename: typeof fsp.rename };
        let swapped = false;
        try {
            seedSource(d.src, 6);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            const canonicalFinalPath = path.join(realpathSync(d.dest), name);
            const canonicalCommittedPath = path.join(realpathSync(d.dest), `${name}.committed`);
            mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
                await Reflect.apply(originalRename, fsp, args);
                if (!swapped && String(args[1]) === canonicalFinalPath) {
                    swapped = true;
                    renameSync(canonicalFinalPath, canonicalCommittedPath);
                    const size = lstatSync(canonicalCommittedPath).size;
                    const decoy = Buffer.alloc(size, 0x79);
                    decoy.write(decoyCanary, 0, "utf8");
                    writeFileSync(canonicalFinalPath, decoy, { mode: 0o600 });
                }
            }) as typeof fsp.rename;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_OUTCOME_UNKNOWN_ERROR, decoyCanary)
            );
            assert.equal(swapped, true);
            assert.ok(readFileSync(finalPath).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)));
            const committed = new Database(committedPath, { readonly: true });
            assert.equal((committed.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 6);
            committed.close();
        } finally {
            mutableFsp.rename = originalRename;
            d.cleanup();
        }
    });

    await t.test("destination directory sync failure", async () => {
        const d = makeDirs();
        const name = "chat-directory-sync.db";
        const finalPath = path.join(d.dest, name);
        const prior = "prior-directory-sync-canary";
        const privateCanary = "PRIVATE_SNAPSHOT_DIRECTORY_SYNC_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let rootCloseCalls = 0;
        try {
            seedSource(d.src, 6);
            mkdirSync(d.dest, { recursive: true });
            writeFileSync(finalPath, prior);
            const canonicalRoot = realpathSync(d.dest);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
                if (openedPath === canonicalRoot) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        sync: {
                            configurable: true,
                            value: async () => {
                                throw new Error(privateCanary);
                            }
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                rootCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
                error => assertFixedError(error, SNAPSHOT_OUTCOME_UNKNOWN_ERROR, privateCanary)
            );
            const copy = new Database(finalPath, { readonly: true });
            assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 6);
            copy.close();
            assert.equal(rootCloseCalls, 1);
            assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("confirmed destination plus uncertain exact scratch cleanup has its own truthful outcome", async () => {
    const d = makeDirs();
    const name = "chat-cleanup-unknown.db";
    const finalPath = path.join(d.dest, name);
    const privateCanary = "PRIVATE_SNAPSHOT_CLEANUP_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let localSnapshotPath = "";
    let movedSnapshotPath = "";
    let cleanupReplacement = "";
    try {
        seedSource(d.src, 7);
        mkdirSync(d.dest, { recursive: true });
        const canonicalDestination = realpathSync(d.dest);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (
                existsSync(d.tmp) &&
                path.dirname(openedPath) === realpathSync(d.tmp) &&
                isRandomLocalSnapshotTemp(openedPath)
            ) {
                localSnapshotPath = openedPath;
            }
            if (openedPath === canonicalDestination) {
                const originalSync = handle.sync.bind(handle);
                Object.defineProperty(handle, "sync", {
                    configurable: true,
                    value: async () => {
                        await originalSync();
                        assert.ok(localSnapshotPath, "the committed copy opened its local source descriptor");
                        if (!movedSnapshotPath) {
                            movedSnapshotPath = `${localSnapshotPath}.owned`;
                            cleanupReplacement = localSnapshotPath;
                            renameSync(localSnapshotPath, movedSnapshotPath);
                            const sourceSize = lstatSync(movedSnapshotPath).size;
                            const decoy = Buffer.alloc(sourceSize, 0x72);
                            decoy.write(privateCanary, 0, "utf8");
                            writeFileSync(cleanupReplacement, decoy, { mode: 0o600 });
                        }
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
            error => assertFixedError(error, SNAPSHOT_CLEANUP_UNKNOWN_ERROR, privateCanary)
        );
        const final = new Database(finalPath, { readonly: true });
        assert.equal((final.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 7);
        final.close();
        assert.ok(
            readFileSync(cleanupReplacement).subarray(0, privateCanary.length).equals(Buffer.from(privateCanary)),
            "the cleanup replacement remains untouched"
        );
        const originalSnapshot = new Database(movedSnapshotPath, { readonly: true });
        assert.equal((originalSnapshot.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 7);
        originalSnapshot.close();
        assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
});

test("successful snapshot uses bounded descriptor I/O, exclusive staging, sync, and exact closure", async () => {
    const d = makeDirs();
    const name = "chat-descriptor-success.db";
    const aliasDestination = `${d.dest}-alias`;
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const opened: Array<{
        path: string;
        flags: unknown;
        mode: unknown;
        closeCalls: number;
        syncCalls: number;
        readLengths: number[];
    }> = [];
    try {
        seedSource(d.src, 1);
        const writer = new Database(d.src);
        writer.prepare("INSERT INTO message (text) VALUES (?)").run("x".repeat(2_500_000));
        writer.close();
        mkdirSync(d.dest, { recursive: true });
        symlinkSync(d.dest, aliasDestination);
        const canonicalRoot = realpathSync(d.dest);

        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            const record = {
                path: openedPath,
                flags: args[1],
                mode: args[2],
                closeCalls: 0,
                syncCalls: 0,
                readLengths: [] as number[]
            };
            opened.push(record);
            const originalClose = handle.close.bind(handle);
            const originalSync = handle.sync.bind(handle);
            const originalRead = handle.read.bind(handle);
            Object.defineProperties(handle, {
                close: {
                    configurable: true,
                    value: async () => {
                        record.closeCalls += 1;
                        await originalClose();
                    }
                },
                sync: {
                    configurable: true,
                    value: async () => {
                        record.syncCalls += 1;
                        await originalSync();
                    }
                },
                read: {
                    configurable: true,
                    value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                        record.readLengths.push(length);
                        return originalRead(buffer, offset, length, position);
                    }
                }
            });
            return handle;
        }) as typeof fsp.open;

        const result = await new ChatDbSnapshotter(d.src, d.tmp).snapshot(aliasDestination, name);

        const finalPath = path.join(d.dest, name);
        assert.equal(result.bytes, lstatSync(finalPath).size);
        assert.equal(lstatSync(finalPath).mode & 0o777, 0o600, "the local committed copy remains private");
        const temporaryHandles = opened.filter(record => isRandomSnapshotTemp(record.path, name));
        assert.equal(temporaryHandles.length, 1, "exactly one random staging descriptor is opened");
        const temporary = temporaryHandles[0]!;
        assert.equal(path.dirname(temporary.path), canonicalRoot, "the stage is a direct child of the pinned root");
        const flags = Number(temporary.flags);
        assert.equal((flags & fs.constants.O_CREAT) !== 0, true);
        assert.equal((flags & fs.constants.O_EXCL) !== 0, true);
        assert.equal((flags & fs.constants.O_NONBLOCK) !== 0, true);
        const expectedNoFollow = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
        assert.equal((flags & expectedNoFollow) !== 0, true);
        assert.equal(temporary.mode, 0o600);
        assert.equal(temporary.syncCalls, 1, "the complete staged file is synced before rename");

        const rootHandle = opened.find(record => record.path === canonicalRoot);
        assert.equal(rootHandle?.syncCalls, 1, "the destination directory is synced after rename");
        const sourceHandles = opened.filter(record => isRandomLocalSnapshotTemp(record.path));
        assert.equal(sourceHandles.length, 1, "exactly one random local scratch descriptor is opened");
        const sourceHandle = sourceHandles[0];
        assert.equal(path.dirname(sourceHandle!.path), realpathSync(d.tmp));
        assert.equal(path.basename(sourceHandle!.path).includes(name), false);
        assert.ok(sourceHandle && sourceHandle.readLengths.length >= 3, "the large snapshot is read in bounded chunks");
        assert.ok(sourceHandle.readLengths.every(length => length > 0 && length <= 1024 * 1024));
        assert.ok(opened.every(record => record.closeCalls === 1), "every opened descriptor closes exactly once");
        assert.deepEqual(randomSnapshotTemps(d.dest, name), []);

        const copy = new Database(finalPath, { readonly: true });
        assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 2);
        copy.close();
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
});

test("an early zero-byte source read fails closed and preserves the prior snapshot", async () => {
    const d = makeDirs();
    const name = "chat-zero-read.db";
    const finalPath = path.join(d.dest, name);
    const prior = "prior-zero-read-canary";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let sourceCloseCalls = 0;
    try {
        seedSource(d.src, 4);
        mkdirSync(d.dest, { recursive: true });
        writeFileSync(finalPath, prior);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? args[0] : "";
            if (isRandomLocalSnapshotTemp(openedPath)) {
                const originalClose = handle.close.bind(handle);
                Object.defineProperties(handle, {
                    read: {
                        configurable: true,
                        value: async (buffer: Uint8Array) => ({ bytesRead: 0, buffer })
                    },
                    close: {
                        configurable: true,
                        value: async () => {
                            sourceCloseCalls += 1;
                            await originalClose();
                        }
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
            error => assertFixedError(error, SNAPSHOT_SAVE_ERROR)
        );
        assert.equal(sourceCloseCalls, 1);
        assert.equal(readFileSync(finalPath, "utf8"), prior);
        assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
});

test("a same-size local snapshot replacement cannot become the committed source", async () => {
    const d = makeDirs();
    const name = "chat-local-source-swap.db";
    const finalPath = path.join(d.dest, name);
    const prior = "prior-local-source-swap-canary";
    const decoyCanary = "PRIVATE_SNAPSHOT_LOCAL_SOURCE_SWAP_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let localSnapshotPath = "";
    let movedSnapshotPath = "";
    let swapped = false;
    try {
        seedSource(d.src, 5);
        mkdirSync(d.dest, { recursive: true });
        writeFileSync(finalPath, prior);
        const canonicalDestination = realpathSync(d.dest);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (!swapped && openedPath === canonicalDestination) {
                swapped = true;
                const canonicalScratch = realpathSync(d.tmp);
                const candidates = readdirSync(canonicalScratch).filter(entry =>
                    isRandomLocalSnapshotTemp(entry)
                );
                assert.equal(candidates.length, 1, "one exact random local snapshot owns the copy");
                localSnapshotPath = path.join(canonicalScratch, candidates[0]!);
                movedSnapshotPath = `${localSnapshotPath}.owned`;
                renameSync(localSnapshotPath, movedSnapshotPath);
                const sourceSize = lstatSync(movedSnapshotPath).size;
                const decoy = Buffer.alloc(sourceSize, 0x7a);
                decoy.write(decoyCanary, 0, "utf8");
                writeFileSync(localSnapshotPath, decoy, { mode: 0o640 });
                fs.chmodSync(localSnapshotPath, 0o640);
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
            error => assertFixedError(error, SNAPSHOT_SAVE_ERROR, decoyCanary)
        );
        assert.equal(swapped, true);
        assert.equal(readFileSync(finalPath, "utf8"), prior);
        assert.ok(
            readFileSync(localSnapshotPath).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)),
            "cleanup does not delete or rewrite a replacement it never owned"
        );
        assert.equal(
            lstatSync(localSnapshotPath).mode & 0o777,
            0o640,
            "cleanup does not chmod a replacement it never owned"
        );
        const originalSnapshot = new Database(movedSnapshotPath, { readonly: true });
        assert.equal((originalSnapshot.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n, 5);
        originalSnapshot.close();
        assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
});

/**
 * Take a snapshot while the local snapshot grows by one byte, and expect it to fail closed with
 * the prior snapshot kept. The local snapshot is checked again right after the copy and again
 * after the staged-file sync, and each case can be seen by only one of those checks: "copy" grows
 * it after the first staged write and cuts it back to its old size during the sync; "sync" grows
 * it during the sync.
 */
async function snapshotWhileLocalSnapshotGrows(when: "copy" | "sync"): Promise<void> {
    const d = makeDirs();
    const name = `chat-source-grows-${when}.db`;
    const finalPath = path.join(d.dest, name);
    const prior = "prior-source-grows-canary";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let localSnapshotPath = "";
    let localSnapshotSize = 0;
    let grown = false;
    try {
        seedSource(d.src, 4);
        mkdirSync(d.dest, { recursive: true });
        writeFileSync(finalPath, prior);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? args[0] : "";
            if (isRandomLocalSnapshotTemp(openedPath)) {
                localSnapshotPath = openedPath;
                localSnapshotSize = lstatSync(openedPath).size;
            }
            if (isRandomSnapshotTemp(openedPath, name)) {
                const originalWrite = handle.write.bind(handle);
                const originalSync = handle.sync.bind(handle);
                Object.defineProperties(handle, {
                    write: {
                        configurable: true,
                        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                            const written = await originalWrite(buffer, offset, length, position);
                            if (when === "copy" && !grown) {
                                grown = true;
                                appendFileSync(localSnapshotPath, "x");
                            }
                            return written;
                        }
                    },
                    sync: {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (when === "copy") {
                                truncateSync(localSnapshotPath, localSnapshotSize);
                            } else if (!grown) {
                                grown = true;
                                appendFileSync(localSnapshotPath, "x");
                            }
                        }
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ChatDbSnapshotter(d.src, d.tmp).snapshot(d.dest, name),
            error => assertFixedError(error, SNAPSHOT_SAVE_ERROR)
        );
        assert.equal(grown, true);
        assert.equal(readFileSync(finalPath, "utf8"), prior);
        assert.deepEqual(randomSnapshotTemps(d.dest, name), []);
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
}

test("a local snapshot that changes while it is copied fails closed and preserves the prior snapshot", async t => {
    await t.test("grows during the copy", () => snapshotWhileLocalSnapshotGrows("copy"));
    await t.test("grows during the sync", () => snapshotWhileLocalSnapshotGrows("sync"));
});

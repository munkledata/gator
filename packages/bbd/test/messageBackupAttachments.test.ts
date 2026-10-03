import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import fsp from "node:fs/promises";
import {
    appendFileSync,
    closeSync,
    existsSync,
    fstatSync,
    lstatSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    truncateSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AttachmentCopier } from "../src/message-backup/AttachmentCopier";
import type { OpenAttachmentLocation } from "../src/data/imessage/AttachmentStreamer";
import { MANIFEST_NAME, emptyManifest, loadManifest, saveManifest } from "../src/message-backup/manifest";

/** Fixture: an attachments root with real files + a chat.db-shaped attachment table. */
function makeFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-att-"));
    const attRoot = path.join(root, "Attachments");
    const backupRoot = path.join(root, "backup");
    mkdirSync(path.join(attRoot, "ab", "cd"), { recursive: true });
    writeFileSync(path.join(attRoot, "ab", "cd", "photo.heic"), "heic-bytes");
    writeFileSync(path.join(attRoot, "ab", "movie.mov"), "mov-bytes-longer");

    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)"
    );
    const insert = db.prepare("INSERT INTO attachment (guid, filename, mime_type, transfer_name) VALUES (?, ?, ?, ?)");
    insert.run("g-photo", path.join(attRoot, "ab", "cd", "photo.heic"), "image/heic", "photo.heic");
    insert.run("g-movie", path.join(attRoot, "ab", "movie.mov"), "video/quicktime", "movie.mov");
    insert.run("g-gone", path.join(attRoot, "ab", "deleted.png"), "image/png", "deleted.png");

    return {
        root,
        attRoot,
        backupRoot,
        db,
        cleanup: () => {
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    };
}

function openFixtureSource(file: string, mutateAfterOpen?: (canonicalPath: string) => void): OpenAttachmentLocation {
    const canonicalPath = realpathSync(file);
    const fd = openSync(canonicalPath, "r");
    const size = fstatSync(fd).size;
    mutateAfterOpen?.(canonicalPath);
    return { path: canonicalPath, mimeType: null, transferName: path.basename(file), fd, size };
}

function assertDescriptorClosed(fd: number): void {
    assert.throws(
        () => fstatSync(fd),
        error => (error as NodeJS.ErrnoException).code === "EBADF",
        "the copier must close its verified source descriptor"
    );
}

function randomAttachmentTemps(directory: string): string[] {
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter(name => /^\.photo\.heic\.\d+\.[^.]+\.partial$/.test(name));
}

function randomManifestTemps(directory: string): string[] {
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter(name => /^\.attachments-manifest\.json\.\d+\.[a-f0-9]+\.partial$/.test(name));
}

function sha256(contents: string): string {
    return createHash("sha256").update(contents).digest("hex");
}

interface TrackedDestinationHandle {
    path: string;
    closeCalls: number;
}

async function withTrackedDestinationHandles<T>(destinationRoot: string, work: () => Promise<T>): Promise<T> {
    const originalOpen = fsp.open;
    const tracked: TrackedDestinationHandle[] = [];
    const normalizedRoot = existsSync(destinationRoot) ? realpathSync(destinationRoot) : path.resolve(destinationRoot);
    const mutableFsp = fsp as { open: typeof fsp.open };
    mutableFsp.open = (async (...args: unknown[]) => {
        const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
        const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
        if (openedPath === normalizedRoot || openedPath.startsWith(`${normalizedRoot}${path.sep}`)) {
            const record: TrackedDestinationHandle = { path: openedPath, closeCalls: 0 };
            tracked.push(record);
            const originalClose = handle.close.bind(handle);
            Object.defineProperty(handle, "close", {
                configurable: true,
                value: async (): Promise<void> => {
                    record.closeCalls += 1;
                    await originalClose();
                }
            });
        }
        return handle;
    }) as typeof fsp.open;

    try {
        return await work();
    } finally {
        mutableFsp.open = originalOpen;
        assert.ok(tracked.length > 0, "the skip decision must open and verify destination handles");
        for (const handle of tracked) {
            assert.equal(handle.closeCalls, 1, `destination handle must close exactly once: ${handle.path}`);
        }
    }
}

test("manifest: load of missing/corrupt file yields empty; save round-trips atomically", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-"));
    try {
        assert.deepEqual(await loadManifest(root), emptyManifest());

        writeFileSync(path.join(root, MANIFEST_NAME), "{not json!");
        assert.deepEqual(await loadManifest(root), emptyManifest());

        const m = emptyManifest();
        m.chats["chat-1"] = {
            maxMessageDate: 42,
            messageCount: 7,
            visibleMessageRowIdsSha256: "a".repeat(64),
            contentSha256: "b".repeat(64),
            payloadSha256: "c".repeat(64),
            payloadBytes: 123
        };
        m.attachments["g1"] = { path: "ab/x.png", size: 10 };
        await saveManifest(root, m);
        assert.deepEqual(await loadManifest(root), m);
        // No .partial left behind.
        assert.equal(existsSync(path.join(root, `${MANIFEST_NAME}.partial`)), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("manifest: structurally-invalid but valid-JSON docs degrade to empty (wrong version / missing sections)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-struct-"));
    try {
        // Valid JSON, wrong version → structural guard, not the parse catch.
        writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 2, chats: {}, attachments: {} }));
        assert.deepEqual(await loadManifest(root), emptyManifest());

        // Missing chats section.
        writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 1, attachments: {} }));
        assert.deepEqual(await loadManifest(root), emptyManifest());

        // Missing attachments section.
        writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 1, chats: {} }));
        assert.deepEqual(await loadManifest(root), emptyManifest());
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("manifest: unsafe or oversized final objects reject finitely without exposing path or data", async t => {
    const fixedError = "Backup manifest could not be safely read.";
    for (const kind of ["symlink", "hardlink", "fifo", "oversized"] as const) {
        await t.test(kind, async () => {
            const root = mkdtempSync(path.join(tmpdir(), `gator-manifest-load-${kind}-`));
            const target = path.join(root, MANIFEST_NAME);
            const outside = path.join(path.dirname(root), `${path.basename(root)}-outside`);
            const canary = `PRIVATE_MANIFEST_LOAD_${kind.toUpperCase()}_CANARY`;
            let releaseFifo: ReturnType<typeof setTimeout> | undefined;
            try {
                if (kind === "symlink") {
                    writeFileSync(outside, JSON.stringify({ ...emptyManifest(), canary }));
                    symlinkSync(outside, target);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, JSON.stringify({ ...emptyManifest(), canary }));
                    linkSync(outside, target);
                } else if (kind === "fifo") {
                    execFileSync("mkfifo", [target]);
                    // Release the legacy blocking read so a red run remains finite. The hardened
                    // path rejects from lstat and clears this timer before it ever opens a writer.
                    releaseFifo = setTimeout(() => {
                        try {
                            writeFileSync(target, "{}");
                        } catch {
                            // The assertion below owns the result; cleanup remains best effort.
                        }
                    }, 50);
                } else {
                    writeFileSync(target, "x");
                    truncateSync(target, 64 * 1024 * 1024 + 1);
                }

                const startedAt = Date.now();
                await assert.rejects(
                    () => loadManifest(root),
                    error => error instanceof Error && error.message === fixedError && !error.message.includes(canary)
                );
                assert.ok(Date.now() - startedAt < 1_000, `${kind} manifest rejection must be finite`);
                if (kind === "symlink" || kind === "hardlink") {
                    assert.ok(readFileSync(outside, "utf8").includes(canary), "the external canary remains untouched");
                }
            } finally {
                if (releaseFifo) clearTimeout(releaseFifo);
                rmSync(root, { recursive: true, force: true });
                rmSync(outside, { force: true });
            }
        });
    }
});

test("manifest: random exclusive temps leave legacy predictable partial links untouched", async t => {
    for (const kind of ["symlink", "hardlink"] as const) {
        await t.test(kind, async () => {
            const root = mkdtempSync(path.join(tmpdir(), `gator-manifest-legacy-${kind}-`));
            const target = path.join(root, MANIFEST_NAME);
            const legacyPartial = `${target}.partial`;
            const outside = path.join(path.dirname(root), `${path.basename(root)}-outside`);
            const canary = `PRIVATE_MANIFEST_LEGACY_${kind.toUpperCase()}_CANARY`;
            try {
                writeFileSync(outside, canary);
                if (kind === "symlink") symlinkSync(outside, legacyPartial);
                else linkSync(outside, legacyPartial);
                const manifest = emptyManifest();
                manifest.chats.safe = { maxMessageDate: 1, messageCount: 1 };

                await saveManifest(root, manifest);

                assert.equal(readFileSync(outside, "utf8"), canary);
                assert.equal(existsSync(legacyPartial), true, "the legacy planted path is never reused or renamed");
                assert.deepEqual(await loadManifest(root), manifest);
                assert.deepEqual(randomManifestTemps(root), []);
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(outside, { force: true });
            }
        });
    }
});

test("manifest: unsafe existing final objects are never replaced", async t => {
    const fixedError = "Backup manifest could not be safely saved.";
    for (const kind of ["symlink", "hardlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const root = mkdtempSync(path.join(tmpdir(), `gator-manifest-save-${kind}-`));
            const target = path.join(root, MANIFEST_NAME);
            const outside = path.join(path.dirname(root), `${path.basename(root)}-outside`);
            const canary = `PRIVATE_MANIFEST_FINAL_${kind.toUpperCase()}_CANARY`;
            try {
                if (kind === "symlink") {
                    writeFileSync(outside, canary);
                    symlinkSync(outside, target);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary);
                    linkSync(outside, target);
                } else {
                    execFileSync("mkfifo", [target]);
                }

                await assert.rejects(
                    () => saveManifest(root, emptyManifest()),
                    error => error instanceof Error && error.message === fixedError && !error.message.includes(canary)
                );
                if (kind === "symlink") assert.equal(lstatSync(target).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(target).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(target).isFIFO(), true);
                if (kind !== "fifo") assert.equal(readFileSync(outside, "utf8"), canary);
                assert.deepEqual(randomManifestTemps(root), []);
            } finally {
                rmSync(root, { recursive: true, force: true });
                rmSync(outside, { force: true });
            }
        });
    }
});

test("manifest: short writes are completed, but a zero write preserves the prior file", async t => {
    await t.test("short positive write", async () => {
        const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-short-write-"));
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let writeCalls = 0;
        try {
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? args[0] : "";
                if (path.basename(openedPath).startsWith(`.${MANIFEST_NAME}.`)) {
                    const originalWrite = handle.write.bind(handle);
                    Object.defineProperty(handle, "write", {
                        configurable: true,
                        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                            writeCalls += 1;
                            const boundedLength = writeCalls === 1 ? Math.max(1, Math.floor(length / 2)) : length;
                            return originalWrite(buffer, offset, boundedLength, position);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;
            const manifest = emptyManifest();
            manifest.attachments.short = { path: "short.bin", size: 7 };

            await saveManifest(root, manifest);

            assert.ok(writeCalls >= 2, "a valid short write is completed by another descriptor write");
            assert.deepEqual(await loadManifest(root), manifest);
            assert.deepEqual(randomManifestTemps(root), []);
        } finally {
            mutableFsp.open = originalOpen;
            rmSync(root, { recursive: true, force: true });
        }
    });

    await t.test("zero write", async () => {
        const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-zero-write-"));
        const target = path.join(root, MANIFEST_NAME);
        const prior = JSON.stringify({
            version: 1,
            chats: { prior: { maxMessageDate: 1, messageCount: 1 } },
            attachments: {}
        });
        writeFileSync(target, prior);
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let tempCloseCalls = 0;
        try {
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? args[0] : "";
                if (path.basename(openedPath).startsWith(`.${MANIFEST_NAME}.`)) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        write: {
                            configurable: true,
                            value: async (buffer: Uint8Array) => ({ bytesWritten: 0, buffer })
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                tempCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => saveManifest(root, emptyManifest()),
                error => error instanceof Error && error.message === "Backup manifest could not be safely saved."
            );
            assert.equal(readFileSync(target, "utf8"), prior);
            assert.equal(tempCloseCalls, 1);
            assert.deepEqual(randomManifestTemps(root), []);
        } finally {
            mutableFsp.open = originalOpen;
            rmSync(root, { recursive: true, force: true });
        }
    });
});

test("manifest: a rejecting temporary close is attempted once and preserves the prior file", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-close-reject-"));
    const target = path.join(root, MANIFEST_NAME);
    const prior = JSON.stringify({
        version: 1,
        chats: { prior: { maxMessageDate: 1, messageCount: 1 } },
        attachments: {}
    });
    writeFileSync(target, prior);
    const privateCanary = "PRIVATE_MANIFEST_CLOSE_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let temporaryCloseCalls = 0;
    try {
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? args[0] : "";
            if (path.basename(openedPath).startsWith(`.${MANIFEST_NAME}.`)) {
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
            () => saveManifest(root, emptyManifest()),
            error =>
                error instanceof Error &&
                error.message === "Backup manifest could not be safely saved." &&
                !error.message.includes(privateCanary)
        );
        assert.equal(temporaryCloseCalls, 1, "descriptor close ownership is consumed before awaiting it");
        assert.equal(readFileSync(target, "utf8"), prior);
        assert.deepEqual(randomManifestTemps(root), []);
    } finally {
        mutableFsp.open = originalOpen;
        rmSync(root, { recursive: true, force: true });
    }
});

test("manifest: file-sync failure and a pre-rename root swap preserve the prior manifest", async t => {
    await t.test("file sync", async () => {
        const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-file-sync-"));
        const target = path.join(root, MANIFEST_NAME);
        const prior = JSON.stringify({
            version: 1,
            chats: { prior: { maxMessageDate: 1, messageCount: 1 } },
            attachments: {}
        });
        writeFileSync(target, prior);
        const privateCanary = "PRIVATE_MANIFEST_FSYNC_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        try {
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? args[0] : "";
                if (path.basename(openedPath).startsWith(`.${MANIFEST_NAME}.`)) {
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
                () => saveManifest(root, emptyManifest()),
                error =>
                    error instanceof Error &&
                    error.message === "Backup manifest could not be safely saved." &&
                    !error.message.includes(privateCanary)
            );
            assert.equal(readFileSync(target, "utf8"), prior);
            assert.deepEqual(randomManifestTemps(root), []);
        } finally {
            mutableFsp.open = originalOpen;
            rmSync(root, { recursive: true, force: true });
        }
    });

    await t.test("root swap", async () => {
        const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-root-swap-"));
        const movedRoot = `${root}.owned`;
        const target = path.join(root, MANIFEST_NAME);
        const prior = JSON.stringify({
            version: 1,
            chats: { prior: { maxMessageDate: 1, messageCount: 1 } },
            attachments: {}
        });
        writeFileSync(target, prior);
        try {
            await assert.rejects(
                () =>
                    saveManifest(root, emptyManifest(), {
                        beforeRename: () => {
                            renameSync(root, movedRoot);
                            mkdirSync(root);
                        }
                    }),
                error => error instanceof Error && error.message === "Backup manifest could not be safely saved."
            );
            assert.equal(readFileSync(path.join(movedRoot, MANIFEST_NAME), "utf8"), prior);
            assert.equal(existsSync(path.join(root, MANIFEST_NAME)), false);
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(movedRoot, { recursive: true, force: true });
        }
    });
});

test("manifest: a rejected rename is outcome-unknown when the provider already committed it", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-rename-unknown-"));
    const target = path.join(root, MANIFEST_NAME);
    const prior = JSON.stringify({
        version: 1,
        chats: { prior: { maxMessageDate: 1, messageCount: 1 } },
        attachments: {}
    });
    writeFileSync(target, prior);
    const next = emptyManifest();
    next.chats.next = { maxMessageDate: 2, messageCount: 2 };
    const privateCanary = "PRIVATE_MANIFEST_RENAME_CANARY";
    const originalRename = fsp.rename;
    const mutableFsp = fsp as { rename: typeof fsp.rename };
    let committedTemporaryPath = "";
    try {
        mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
            const [oldPath] = args;
            committedTemporaryPath = String(oldPath);
            await Reflect.apply(originalRename, fsp, args);
            throw new Error(privateCanary);
        }) as typeof fsp.rename;

        await assert.rejects(
            () => saveManifest(root, next),
            error =>
                error instanceof Error &&
                error.message === "Backup manifest save outcome could not be confirmed." &&
                !error.message.includes(privateCanary)
        );
        assert.equal(readFileSync(target, "utf8"), JSON.stringify(next), "the rename may already be visible");
        assert.equal(existsSync(committedTemporaryPath), false, "the exact committed temporary path is gone");
        assert.deepEqual(randomManifestTemps(root), []);
    } finally {
        mutableFsp.rename = originalRename;
        rmSync(root, { recursive: true, force: true });
    }
});

test("manifest: directory-sync failure reports outcome-not-confirmed after rename", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-dir-sync-"));
    const target = path.join(root, MANIFEST_NAME);
    const prior = JSON.stringify({
        version: 1,
        chats: { prior: { maxMessageDate: 1, messageCount: 1 } },
        attachments: {}
    });
    writeFileSync(target, prior);
    const next = emptyManifest();
    next.chats.next = { maxMessageDate: 2, messageCount: 2 };
    const privateCanary = "PRIVATE_MANIFEST_DIRECTORY_SYNC_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let rootCloseCalls = 0;
    try {
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (openedPath === realpathSync(root)) {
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
            () => saveManifest(root, next),
            error =>
                error instanceof Error &&
                error.message === "Backup manifest save outcome could not be confirmed." &&
                !error.message.includes(privateCanary)
        );
        assert.equal(
            readFileSync(target, "utf8"),
            JSON.stringify(next),
            "rename may already have committed the new file"
        );
        assert.equal(rootCloseCalls, 1);
        assert.deepEqual(randomManifestTemps(root), []);
    } finally {
        mutableFsp.open = originalOpen;
        rmSync(root, { recursive: true, force: true });
    }
});

test("manifest: successful round-trip closes every descriptor and leaves no random temp", async () => {
    const realRoot = mkdtempSync(path.join(tmpdir(), "gator-manifest-success-"));
    const aliasRoot = `${realRoot}-alias`;
    symlinkSync(realRoot, aliasRoot);
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const opened: { path: string; mode: unknown; closeCalls: number }[] = [];
    try {
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const record = { path: typeof args[0] === "string" ? args[0] : "", mode: args[2], closeCalls: 0 };
            opened.push(record);
            const originalClose = handle.close.bind(handle);
            Object.defineProperty(handle, "close", {
                configurable: true,
                value: async () => {
                    record.closeCalls += 1;
                    await originalClose();
                }
            });
            return handle;
        }) as typeof fsp.open;
        const manifest = emptyManifest();
        manifest.attachments.safe = { path: "safe.bin", size: 4 };

        await saveManifest(aliasRoot, manifest);
        assert.deepEqual(await loadManifest(aliasRoot), manifest);

        const tempOpen = opened.find(record => path.basename(record.path).startsWith(`.${MANIFEST_NAME}.`));
        assert.equal(tempOpen?.mode, 0o600, "the exclusive random temp is requested with mode 0600");
        assert.ok(opened.length >= 4, "save and load each pin the root and manifest descriptor");
        assert.ok(
            opened.every(record => record.closeCalls === 1),
            "every opened descriptor closes exactly once"
        );
        assert.deepEqual(randomManifestTemps(realRoot), []);
    } finally {
        mutableFsp.open = originalOpen;
        rmSync(aliasRoot, { force: true });
        rmSync(realRoot, { recursive: true, force: true });
    }
});

test("first run copies all resolvable attachments, mirrors layout, counts the missing one", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        const result = await copier.copyNew(f.backupRoot, manifest);

        assert.equal(result.copied, 2);
        assert.equal(result.skipped, 0);
        assert.equal(result.missing, 1);
        assert.equal(result.bytesCopied, "heic-bytes".length + "mov-bytes-longer".length);

        const photoCopy = path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic");
        assert.equal(readFileSync(photoCopy, "utf8"), "heic-bytes");
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "ab", "movie.mov")), true);
        assert.equal(manifest.attachments["g-photo"]!.size, "heic-bytes".length);
    } finally {
        f.cleanup();
    }
});

test("archive copying retains an attachment whose parent is in Recently Deleted", async () => {
    const f = makeFixture();
    try {
        f.db.exec(
            `CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
             CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER);
             INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1, 1);
             INSERT INTO chat_recoverable_message_join(chat_id, message_id) VALUES (1, 1);`
        );

        const manifest = emptyManifest();
        const result = await new AttachmentCopier(f.db, f.attRoot).copyNew(f.backupRoot, manifest);

        assert.equal(result.copied, 2);
        assert.equal(
            readFileSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic"), "utf8"),
            "heic-bytes"
        );
        assert.ok(manifest.attachments["g-photo"]);
    } finally {
        f.cleanup();
    }
});

test("second run with an up-to-date manifest copies nothing; a size change recopies", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        await copier.copyNew(f.backupRoot, manifest);

        const second = await copier.copyNew(f.backupRoot, manifest);
        assert.equal(second.copied, 0);
        assert.equal(second.skipped, 2);

        // Simulate the source file changing (e.g. re-downloaded at full quality).
        writeFileSync(path.join(f.attRoot, "ab", "cd", "photo.heic"), "heic-bytes-full-quality");
        const third = await copier.copyNew(f.backupRoot, manifest);
        assert.equal(third.copied, 1);
        assert.equal(third.skipped, 1);
        assert.equal(
            readFileSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic"), "utf8"),
            "heic-bytes-full-quality"
        );
    } finally {
        f.cleanup();
    }
});

test("a corrupt/lost manifest causes a full (idempotent) recopy", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        await copier.copyNew(f.backupRoot, emptyManifest());

        // Manifest lost → fresh empty manifest → everything copies again, same result.
        const result = await copier.copyNew(f.backupRoot, emptyManifest());
        assert.equal(result.copied, 2);
    } finally {
        f.cleanup();
    }
});

test("flush is called periodically and once at the end; progress reports counts", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        const flushes: number[] = [];
        const progress: number[] = [];
        await copier.copyNew(f.backupRoot, manifest, {
            flushEvery: 1,
            flush: async m => {
                flushes.push(Object.keys(m.attachments).length);
            },
            onProgress: p => progress.push(p.copied)
        });
        // flushEvery=1 → one flush per copy (2 copies), no trailing flush needed.
        assert.deepEqual(flushes, [1, 2]);
        assert.deepEqual(progress, [1, 2]);
    } finally {
        f.cleanup();
    }
});

test("a partial trailing batch is flushed once at the end when flushEvery exceeds the copy count", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        const flushes: number[] = [];
        await copier.copyNew(f.backupRoot, manifest, {
            // 2 copies but flushEvery=5 → the periodic flush never fires; only the
            // end-of-run trailing flush (sinceFlush > 0) should run, exactly once.
            flushEvery: 5,
            flush: async m => {
                flushes.push(Object.keys(m.attachments).length);
            }
        });
        // Exactly one trailing flush carrying the complete final manifest (both copies).
        assert.deepEqual(flushes, [2]);
    } finally {
        f.cleanup();
    }
});

test("a chat.db filename pointing outside the Attachments root is never copied", async () => {
    const f = makeFixture();
    try {
        const secret = path.join(f.root, "outside.txt");
        writeFileSync(secret, "should never be copied");
        f.db
            .prepare("INSERT INTO attachment (guid, filename, mime_type, transfer_name) VALUES (?, ?, ?, ?)")
            .run("g-evil", secret, "text/plain", "outside.txt");

        const copier = new AttachmentCopier(f.db, f.attRoot);
        const result = await copier.copyNew(f.backupRoot, emptyManifest());
        // The traversal guard treats it as unresolvable.
        assert.equal(result.missing, 2); // g-gone + g-evil
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "outside.txt")), false);
    } finally {
        f.cleanup();
    }
});

test("a pathname replaced after descriptor verification cannot redirect the backup", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const outsidePath = path.join(f.root, "outside-secret.txt");
        const movedPath = path.join(f.attRoot, "ab", "cd", "opened-photo.heic");
        const outsideCanary = "MESSAGE_BACKUP_OUTSIDE_PATH_CANARY_52e8";
        writeFileSync(outsidePath, outsideCanary);

        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath, canonicalPath => {
                    renameSync(canonicalPath, movedPath);
                    symlinkSync(outsidePath, canonicalPath);
                });
                sourceFd = opened.fd;
                return opened;
            }
        });
        const result = await copier.copyNew(f.backupRoot, emptyManifest());

        const copied = readFileSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic"), "utf8");
        assert.equal(copied, "heic-bytes");
        assert.equal(copied.includes(outsideCanary), false);
        assert.deepEqual(result, {
            copied: 1,
            bytesCopied: "heic-bytes".length,
            skipped: 0,
            missing: 2
        });
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("bytes appended after the verified size are not copied", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const appendedCanary = "MESSAGE_BACKUP_POST_OPEN_GROWTH_CANARY_b121";
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath, canonicalPath => {
                    appendFileSync(canonicalPath, appendedCanary);
                });
                sourceFd = opened.fd;
                return opened;
            }
        });

        const result = await copier.copyNew(f.backupRoot, manifest);
        const copied = readFileSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic"), "utf8");
        assert.equal(copied, "heic-bytes");
        assert.equal(copied.includes(appendedCanary), false);
        assert.equal(result.bytesCopied, "heic-bytes".length);
        assert.equal(manifest.attachments["g-photo"]?.size, "heic-bytes".length);
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("a short descriptor read fails before the partial file is committed", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath, canonicalPath => {
                    truncateSync(canonicalPath, 3);
                });
                sourceFd = opened.fd;
                return opened;
            }
        });

        await assert.rejects(
            () => copier.copyNew(f.backupRoot, manifest),
            error => error instanceof Error && error.message === "Attachment changed while it was being backed up."
        );
        const destinationDirectory = path.join(f.backupRoot, "attachments", "ab", "cd");
        assert.equal(existsSync(path.join(destinationDirectory, "photo.heic")), false);
        assert.deepEqual(randomAttachmentTemps(destinationDirectory), []);
        assert.equal(manifest.attachments["g-photo"], undefined);
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("a destination setup error leaves source-descriptor closure with the copier", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const blockedParent = path.join(f.backupRoot, "attachments", "ab", "cd");
        mkdirSync(path.dirname(blockedParent), { recursive: true });
        writeFileSync(blockedParent, "not a directory");
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath);
                sourceFd = opened.fd;
                return opened;
            },
            closeAttachment: fd => {
                closeSync(fd);
                const error = new Error("synthetic source close failure") as NodeJS.ErrnoException;
                error.code = "ECLOSE";
                throw error;
            }
        });

        await assert.rejects(
            () => copier.copyNew(f.backupRoot, emptyManifest()),
            error =>
                error instanceof Error &&
                error.message === "Attachment backup destination ancestor is not a real directory.",
            "the destination error must not be replaced by a source-descriptor close failure"
        );
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic")), false);
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("a planted deterministic partial symlink is never opened or truncated", async () => {
    const f = makeFixture();
    try {
        const destination = path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic");
        const oldPartial = `${destination}.partial`;
        const outside = path.join(f.root, "outside-canary.txt");
        const canary = "MESSAGE_BACKUP_DESTINATION_SYMLINK_CANARY_42c9";
        mkdirSync(path.dirname(destination), { recursive: true });
        writeFileSync(outside, canary);
        symlinkSync(outside, oldPartial);

        const manifest = emptyManifest();
        await new AttachmentCopier(f.db, f.attRoot).copyNew(f.backupRoot, manifest);

        assert.equal(readFileSync(outside, "utf8"), canary);
        assert.equal(lstatSync(oldPartial).isSymbolicLink(), true);
        assert.equal(readFileSync(destination, "utf8"), "heic-bytes");
        assert.equal(manifest.attachments["g-photo"]?.size, "heic-bytes".length);
    } finally {
        f.cleanup();
    }
});

test("a destination ancestor symlink cannot redirect a backup outside its verified root", async () => {
    const f = makeFixture();
    try {
        const attachmentsRoot = path.join(f.backupRoot, "attachments");
        const outside = path.join(f.root, "outside-destination");
        const outsideCanary = path.join(outside, "canary.txt");
        mkdirSync(attachmentsRoot, { recursive: true });
        mkdirSync(outside);
        writeFileSync(outsideCanary, "MESSAGE_BACKUP_ROOT_ESCAPE_CANARY_7a40");
        symlinkSync(outside, path.join(attachmentsRoot, "ab"));
        const manifest = emptyManifest();

        await assert.rejects(
            () => new AttachmentCopier(f.db, f.attRoot).copyNew(f.backupRoot, manifest),
            /Attachment backup destination ancestor is not a real directory\./
        );

        assert.equal(readFileSync(outsideCanary, "utf8"), "MESSAGE_BACKUP_ROOT_ESCAPE_CANARY_7a40");
        assert.equal(existsSync(path.join(outside, "cd")), false);
        assert.equal(existsSync(path.join(outside, "cd", "photo.heic")), false);
        assert.equal(manifest.attachments["g-photo"], undefined);
    } finally {
        f.cleanup();
    }
});

test("a pre-commit temporary-path swap fails without deleting the replacement", async () => {
    const f = makeFixture();
    let temporaryPath = "";
    let movedPath = "";
    try {
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            beforeDestinationCommit: paths => {
                temporaryPath = paths.temporaryPath;
                movedPath = `${temporaryPath}.owned`;
                renameSync(temporaryPath, movedPath);
                writeFileSync(temporaryPath, "replacement-decoy");
            }
        });

        await assert.rejects(
            () => copier.copyNew(f.backupRoot, manifest),
            /Attachment backup temporary file changed identity\./
        );

        assert.equal(readFileSync(temporaryPath, "utf8"), "replacement-decoy");
        assert.equal(readFileSync(movedPath, "utf8"), "heic-bytes");
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic")), false);
        assert.equal(manifest.attachments["g-photo"], undefined);
    } finally {
        f.cleanup();
    }
});

test("a post-rename destination swap is detected before the manifest commits", async () => {
    const f = makeFixture();
    let destinationPath = "";
    let movedPath = "";
    try {
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            afterDestinationCommit: paths => {
                destinationPath = paths.destinationPath;
                movedPath = `${destinationPath}.owned`;
                renameSync(destinationPath, movedPath);
                writeFileSync(destinationPath, "replacement-decoy");
            }
        });

        await assert.rejects(
            () => copier.copyNew(f.backupRoot, manifest),
            /Committed attachment backup file changed identity\./
        );

        assert.equal(readFileSync(destinationPath, "utf8"), "replacement-decoy");
        assert.equal(readFileSync(movedPath, "utf8"), "heic-bytes");
        assert.equal(manifest.attachments["g-photo"], undefined);
    } finally {
        f.cleanup();
    }
});

test("a destination parent swap is rejected before rename", async () => {
    const f = makeFixture();
    let movedParent = "";
    let temporaryName = "";
    try {
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            beforeDestinationCommit: paths => {
                const parent = path.dirname(paths.temporaryPath);
                movedParent = `${parent}.owned`;
                temporaryName = path.basename(paths.temporaryPath);
                renameSync(parent, movedParent);
                mkdirSync(parent);
            }
        });

        await assert.rejects(
            () => copier.copyNew(f.backupRoot, manifest),
            /Attachment backup destination parent changed identity\./
        );

        assert.equal(readFileSync(path.join(movedParent, temporaryName), "utf8"), "heic-bytes");
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic")), false);
        assert.equal(manifest.attachments["g-photo"], undefined);
    } finally {
        f.cleanup();
    }
});

test("a source close failure removes its unchanged private temporary file", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const destinationDirectory = path.join(f.backupRoot, "attachments", "ab", "cd");
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath);
                sourceFd = opened.fd;
                return opened;
            },
            closeAttachment: fd => {
                closeSync(fd);
                const error = new Error("synthetic source close failure") as NodeJS.ErrnoException;
                error.code = "ECLOSE";
                throw error;
            }
        });

        await assert.rejects(
            () => copier.copyNew(f.backupRoot, manifest),
            error => (error as NodeJS.ErrnoException).code === "ECLOSE"
        );

        assert.deepEqual(randomAttachmentTemps(destinationDirectory), []);
        assert.equal(existsSync(path.join(destinationDirectory, "photo.heic")), false);
        assert.equal(manifest.attachments["g-photo"], undefined);
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("a zero-byte attachment is committed and its verified descriptor is closed", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        writeFileSync(sourcePath, Buffer.alloc(0));
        const manifest = emptyManifest();
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath);
                sourceFd = opened.fd;
                return opened;
            }
        });

        const result = await copier.copyNew(f.backupRoot, manifest);
        const destination = path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic");
        assert.equal(readFileSync(destination).length, 0);
        assert.equal(result.bytesCopied, 0);
        assert.equal(manifest.attachments["g-photo"]?.size, 0);
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("a matching manifest entry without its archived file is recopied", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const manifest = emptyManifest();
        manifest.attachments["g-photo"] = { path: "ab/cd/photo.heic", size: "heic-bytes".length };
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath);
                sourceFd = opened.fd;
                return opened;
            }
        });

        const result = await copier.copyNew(f.backupRoot, manifest);
        assert.deepEqual(result, { copied: 1, bytesCopied: "heic-bytes".length, skipped: 0, missing: 2 });
        assert.equal(
            readFileSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic"), "utf8"),
            "heic-bytes"
        );
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("deleting a previously copied attachment causes the next run to restore it", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        await copier.copyNew(f.backupRoot, manifest);
        const destination = path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic");
        unlinkSync(destination);

        const result = await copier.copyNew(f.backupRoot, manifest);

        assert.deepEqual(result, { copied: 1, bytesCopied: "heic-bytes".length, skipped: 1, missing: 1 });
        assert.equal(readFileSync(destination, "utf8"), "heic-bytes");
    } finally {
        f.cleanup();
    }
});

test("a safely wrong-sized archived attachment is replaced from the verified source", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        await copier.copyNew(f.backupRoot, manifest);
        const destination = path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic");
        writeFileSync(destination, "bad");

        const result = await copier.copyNew(f.backupRoot, manifest);

        assert.deepEqual(result, { copied: 1, bytesCopied: "heic-bytes".length, skipped: 1, missing: 1 });
        assert.equal(readFileSync(destination, "utf8"), "heic-bytes");
        assert.deepEqual(randomAttachmentTemps(path.dirname(destination)), []);
    } finally {
        f.cleanup();
    }
});

test("a changed current relative path copies the new archive entry and retains the old one", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const oldRelativePath = path.join("old-layout", "photo.heic");
        const oldDestination = path.join(f.backupRoot, "attachments", oldRelativePath);
        const oldCanary = "MESSAGE_BACKUP_RETAINED_OLD_ARCHIVE_CANARY_269f";
        mkdirSync(path.dirname(oldDestination), { recursive: true });
        writeFileSync(oldDestination, oldCanary);
        const manifest = emptyManifest();
        manifest.attachments["g-photo"] = { path: oldRelativePath, size: "heic-bytes".length };
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath);
                sourceFd = opened.fd;
                return opened;
            }
        });

        const result = await copier.copyNew(f.backupRoot, manifest);

        const currentRelativePath = path.join("ab", "cd", "photo.heic");
        assert.deepEqual(result, { copied: 1, bytesCopied: "heic-bytes".length, skipped: 0, missing: 2 });
        assert.equal(readFileSync(path.join(f.backupRoot, "attachments", currentRelativePath), "utf8"), "heic-bytes");
        assert.equal(readFileSync(oldDestination, "utf8"), oldCanary, "archive history is never deleted");
        assert.deepEqual(manifest.attachments["g-photo"], {
            path: currentRelativePath,
            size: "heic-bytes".length,
            sha256: sha256("heic-bytes")
        });
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("a real matching archived file is skipped and every verification descriptor closes exactly once", async () => {
    const f = makeFixture();
    let sourceFd = -1;
    try {
        const manifest = emptyManifest();
        await new AttachmentCopier(f.db, f.attRoot).copyNew(f.backupRoot, manifest);
        const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
        const destinationRoot = path.join(f.backupRoot, "attachments");
        const copier = new AttachmentCopier(f.db, f.attRoot, {
            openAttachmentForRead: guid => {
                if (guid !== "g-photo") return null;
                const opened = openFixtureSource(sourcePath);
                sourceFd = opened.fd;
                return opened;
            }
        });

        const result = await withTrackedDestinationHandles(destinationRoot, () =>
            copier.copyNew(f.backupRoot, manifest)
        );

        assert.deepEqual(result, { copied: 0, bytesCopied: 0, skipped: 1, missing: 2 });
        assert.equal(readFileSync(path.join(destinationRoot, "ab", "cd", "photo.heic"), "utf8"), "heic-bytes");
        assertDescriptorClosed(sourceFd);
    } finally {
        f.cleanup();
    }
});

test("unsafe archived destinations and path swaps fail closed without mutation or descriptor leaks", async t => {
    for (const kind of ["symlink", "hardlink", "fifo", "file-swap", "ancestor-swap"] as const) {
        await t.test(kind, async () => {
            const f = makeFixture();
            let sourceFd = -1;
            let movedParent = "";
            let movedDestination = "";
            try {
                const sourcePath = path.join(f.attRoot, "ab", "cd", "photo.heic");
                const relativePath = path.join("ab", "cd", "photo.heic");
                const destinationRoot = path.join(f.backupRoot, "attachments");
                const destination = path.join(destinationRoot, relativePath);
                const outside = path.join(f.root, `unsafe-${kind}.bin`);
                const canary = "EVIL-BYTES";
                mkdirSync(path.dirname(destination), { recursive: true });
                writeFileSync(outside, canary);
                if (kind === "symlink") symlinkSync(outside, destination);
                else if (kind === "hardlink") linkSync(outside, destination);
                else if (kind === "fifo") execFileSync("mkfifo", [destination]);
                else writeFileSync(destination, "heic-bytes");

                const manifest = emptyManifest();
                manifest.attachments["g-photo"] = {
                    path: relativePath,
                    size: "heic-bytes".length,
                    sha256: sha256("heic-bytes")
                };
                const before = structuredClone(manifest);
                let rejected: unknown;
                const copier = new AttachmentCopier(f.db, f.attRoot, {
                    openAttachmentForRead: guid => {
                        if (guid !== "g-photo") return null;
                        const opened = openFixtureSource(sourcePath);
                        sourceFd = opened.fd;
                        return opened;
                    },
                    beforeDestinationSkipVerification:
                        kind === "ancestor-swap"
                            ? paths => {
                                  const parent = path.dirname(paths.destinationPath);
                                  movedParent = `${parent}.owned`;
                                  renameSync(parent, movedParent);
                                  mkdirSync(parent);
                                  writeFileSync(paths.destinationPath, canary);
                              }
                            : kind === "file-swap"
                              ? paths => {
                                    movedDestination = `${paths.destinationPath}.owned`;
                                    renameSync(paths.destinationPath, movedDestination);
                                    writeFileSync(paths.destinationPath, canary);
                                }
                              : undefined
                });

                await withTrackedDestinationHandles(destinationRoot, async () => {
                    await assert.rejects(
                        () => copier.copyNew(f.backupRoot, manifest),
                        error => {
                            rejected = error;
                            return error instanceof Error && /^Attachment backup /.test(error.message);
                        }
                    );
                });

                assert.equal(String(rejected).includes(canary), false, "fixed errors never reflect file contents");
                if (kind !== "ancestor-swap") {
                    assert.equal(
                        (rejected as Error).message,
                        "Attachment backup destination could not be safely verified."
                    );
                }
                assert.deepEqual(manifest, before);
                assert.deepEqual(randomAttachmentTemps(path.dirname(destination)), []);
                assertDescriptorClosed(sourceFd);
                if (kind === "symlink") {
                    assert.equal(lstatSync(destination).isSymbolicLink(), true);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else if (kind === "hardlink") {
                    assert.equal(lstatSync(destination).nlink, 2);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else if (kind === "fifo") {
                    assert.equal(lstatSync(destination).isFIFO(), true);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else if (kind === "file-swap") {
                    assert.equal(readFileSync(movedDestination, "utf8"), "heic-bytes");
                    assert.equal(readFileSync(destination, "utf8"), canary);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else {
                    assert.equal(readFileSync(path.join(movedParent, "photo.heic"), "utf8"), "heic-bytes");
                    assert.equal(readFileSync(destination, "utf8"), canary);
                }
            } finally {
                f.cleanup();
            }
        });
    }
});

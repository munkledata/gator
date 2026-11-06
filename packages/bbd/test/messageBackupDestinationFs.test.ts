import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs, {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    closeSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    assertDirectChildName,
    copyExactly,
    descriptorReader,
    ensureRealDirectory,
    handleReader,
    hashExactly,
    openForRead,
    pruneStalePartials,
    writeComplete,
    writeFileAtomically,
    WriteOutcomeUnknownError,
    type FileHandle
} from "../src/message-backup/destinationFs";

const NO_FOLLOW = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
const NOT_REPLACEABLE_ERROR = "Backup destination holds something other than a regular file.";
const NO_PROGRESS_ERROR = "Backup write did not make valid progress.";

interface OpenedHandle {
    path: string;
    flags: number;
    mode: unknown;
    closeCalls: number;
    syncCalls: number;
}

/** Run `body` while every fsp.open records its path, flags and mode, and counts close and sync calls. */
async function withOpenTracking<T>(body: (opened: OpenedHandle[]) => Promise<T>): Promise<T> {
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const opened: OpenedHandle[] = [];
    mutableFsp.open = (async (...args: unknown[]) => {
        const handle = (await Reflect.apply(originalOpen, fsp, args)) as FileHandle;
        const record: OpenedHandle = {
            path: String(args[0]),
            flags: Number(args[1]),
            mode: args[2],
            closeCalls: 0,
            syncCalls: 0
        };
        opened.push(record);
        const originalClose = handle.close.bind(handle);
        const originalSync = handle.sync.bind(handle);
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
            }
        });
        return handle;
    }) as typeof fsp.open;
    try {
        return await body(opened);
    } finally {
        mutableFsp.open = originalOpen;
    }
}

/** Run `body` with a fresh real-path folder (the writers always work below a resolved root). */
async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "gator-destination-fs-")));
    try {
        await body(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function partials(dir: string): string[] {
    return readdirSync(dir).filter(name => /^\..+\.partial$/.test(name));
}

function isStageOf(targetName: string, filePath: string): boolean {
    return new RegExp(`^\\.${targetName.replace(/\./g, "\\.")}\\.\\d+\\.[0-9a-f-]{36}\\.partial$`).test(
        path.basename(filePath)
    );
}

function rejectsWith(message: string): (error: unknown) => boolean {
    return error => error instanceof Error && error.message === message;
}

test("writeFileAtomically saves the bytes through one random partial file, syncs the file and the folder, and closes everything once", () =>
    withDir(dir =>
        withOpenTracking(async opened => {
            const result = await writeFileAtomically(dir, "data.json", async stage => {
                await writeComplete(stage, Buffer.from("payload"));
                return "filled";
            });

            assert.equal(result, "filled");
            assert.equal(readFileSync(path.join(dir, "data.json"), "utf8"), "payload");
            assert.equal(lstatSync(path.join(dir, "data.json")).mode & 0o777, 0o600);
            assert.deepEqual(partials(dir), []);
            const stages = opened.filter(record => isStageOf("data.json", record.path));
            assert.equal(stages.length, 1, "exactly one random stage is opened");
            const stage = stages[0]!;
            assert.equal(path.dirname(stage.path), dir, "the stage is a direct child of the final folder");
            for (const flag of [fs.constants.O_WRONLY, fs.constants.O_CREAT, fs.constants.O_EXCL, NO_FOLLOW]) {
                assert.equal((stage.flags & flag) !== 0, true);
            }
            assert.equal(stage.mode, 0o600);
            assert.equal(stage.syncCalls, 1, "the complete stage is synced before the rename");
            const folder = opened.find(record => record.path === dir);
            assert.equal(folder?.syncCalls, 1, "the folder is synced after the rename");
            assert.equal((folder!.flags & NO_FOLLOW) !== 0, true);
            assert.ok(
                opened.every(record => record.closeCalls === 1),
                "every opened descriptor closes exactly once"
            );
        })
    ));

test("writeFileAtomically with syncDirectory off never opens the folder", () =>
    withDir(dir =>
        withOpenTracking(async opened => {
            await writeFileAtomically(dir, "file.bin", stage => writeComplete(stage, Buffer.from("x")), {
                syncDirectory: false
            });
            assert.equal(readFileSync(path.join(dir, "file.bin"), "utf8"), "x");
            assert.equal(
                opened.some(record => record.path === dir),
                false
            );
            assert.equal(opened.length, 1);
        })
    ));

test("a failure while filling the stage leaves the final name untouched and removes the stage", () =>
    withDir(async dir => {
        writeFileSync(path.join(dir, "data.json"), "prior");
        await assert.rejects(
            () =>
                writeFileAtomically(dir, "data.json", async stage => {
                    await writeComplete(stage, Buffer.from("half"));
                    throw new Error("fill failed");
                }),
            rejectsWith("fill failed")
        );
        assert.equal(readFileSync(path.join(dir, "data.json"), "utf8"), "prior");
        assert.deepEqual(partials(dir), []);
    }));

test("short writes are completed and a write without progress is an error", () =>
    withDir(async dir => {
        writeFileSync(path.join(dir, "data.json"), "prior");
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let mode: "short" | "zero" = "short";
        let writeCalls = 0;
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as FileHandle;
            if (isStageOf("data.json", String(args[0]))) {
                const originalWrite = handle.write.bind(handle);
                Object.defineProperty(handle, "write", {
                    configurable: true,
                    value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                        writeCalls += 1;
                        if (mode === "zero") return { bytesWritten: 0, buffer };
                        return originalWrite(
                            buffer,
                            offset,
                            writeCalls === 1 ? Math.max(1, Math.floor(length / 2)) : length,
                            position
                        );
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;
        try {
            await writeFileAtomically(dir, "data.json", stage => writeComplete(stage, Buffer.from("complete payload")));
            assert.ok(writeCalls >= 2, "a short write is followed by another write");
            assert.equal(readFileSync(path.join(dir, "data.json"), "utf8"), "complete payload");

            mode = "zero";
            await assert.rejects(
                () => writeFileAtomically(dir, "data.json", stage => writeComplete(stage, Buffer.from("never"))),
                rejectsWith(NO_PROGRESS_ERROR)
            );
            assert.equal(readFileSync(path.join(dir, "data.json"), "utf8"), "complete payload");
            assert.deepEqual(partials(dir), []);
        } finally {
            mutableFsp.open = originalOpen;
        }
    }));

test("a link, FIFO or folder at the final name is refused, not replaced", async t => {
    for (const kind of ["symlink", "fifo", "directory"] as const) {
        await t.test(kind, () =>
            withDir(async dir => {
                const target = path.join(dir, "final.json");
                const outside = path.join(dir, "outside.txt");
                writeFileSync(outside, "canary");
                if (kind === "symlink") symlinkSync(outside, target);
                else if (kind === "fifo") execFileSync("mkfifo", [target]);
                else mkdirSync(target);

                await assert.rejects(
                    () => writeFileAtomically(dir, "final.json", stage => writeComplete(stage, Buffer.from("new"))),
                    rejectsWith(NOT_REPLACEABLE_ERROR)
                );
                const stats = lstatSync(target);
                assert.equal(
                    kind === "symlink"
                        ? stats.isSymbolicLink()
                        : kind === "fifo"
                          ? stats.isFIFO()
                          : stats.isDirectory(),
                    true
                );
                assert.equal(readFileSync(outside, "utf8"), "canary");
                assert.deepEqual(partials(dir), []);
            })
        );
    }
});

test("a link where the folder should be is refused before anything is written", () =>
    withDir(async dir => {
        const real = path.join(dir, "real");
        const link = path.join(dir, "link");
        mkdirSync(real);
        symlinkSync(real, link);
        await assert.rejects(
            () => writeFileAtomically(link, "data.json", stage => writeComplete(stage, Buffer.from("x"))),
            error => (error as NodeJS.ErrnoException).code === "ELOOP"
        );
        assert.deepEqual(readdirSync(real), []);
    }));

test("a failed rename or a failed folder sync is reported as outcome unknown", async t => {
    await t.test("rename committed then rejected", () =>
        withDir(async dir => {
            const originalRename = fsp.rename;
            const mutableFsp = fsp as { rename: typeof fsp.rename };
            mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
                await Reflect.apply(originalRename, fsp, args);
                throw new Error("provider lost the acknowledgement");
            }) as typeof fsp.rename;
            try {
                await assert.rejects(
                    () => writeFileAtomically(dir, "data.json", stage => writeComplete(stage, Buffer.from("new"))),
                    error => error instanceof WriteOutcomeUnknownError
                );
            } finally {
                mutableFsp.rename = originalRename;
            }
            assert.equal(readFileSync(path.join(dir, "data.json"), "utf8"), "new");
            assert.deepEqual(partials(dir), []);
        })
    );

    await t.test("folder sync failure", () =>
        withDir(async dir => {
            const originalOpen = fsp.open;
            const mutableFsp = fsp as { open: typeof fsp.open };
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as FileHandle;
                if (String(args[0]) === dir) {
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            throw new Error("folder sync failed");
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;
            try {
                await assert.rejects(
                    () => writeFileAtomically(dir, "data.json", stage => writeComplete(stage, Buffer.from("new"))),
                    error => error instanceof WriteOutcomeUnknownError
                );
            } finally {
                mutableFsp.open = originalOpen;
            }
            assert.equal(readFileSync(path.join(dir, "data.json"), "utf8"), "new");
            assert.deepEqual(partials(dir), []);
        })
    );
});

test("ensureRealDirectory makes a missing folder, accepts an existing one, and refuses a link or a file", () =>
    withDir(async dir => {
        const folder = path.join(dir, "folder");
        await ensureRealDirectory(folder, "not a real folder");
        assert.equal(lstatSync(folder).isDirectory(), true);
        await ensureRealDirectory(folder, "not a real folder");

        const link = path.join(dir, "link");
        symlinkSync(folder, link);
        await assert.rejects(() => ensureRealDirectory(link, "not a real folder"), rejectsWith("not a real folder"));
        assert.equal(lstatSync(link).isSymbolicLink(), true);

        const file = path.join(dir, "file");
        writeFileSync(file, "x");
        await assert.rejects(() => ensureRealDirectory(file, "not a real folder"), rejectsWith("not a real folder"));
        assert.equal(readFileSync(file, "utf8"), "x");
    }));

test("copyExactly and hashExactly read exactly the given size in bounded chunks", () =>
    withDir(async dir => {
        const content = randomBytes(2_500_000); // more than two 1 MiB chunks
        const source = path.join(dir, "source.bin");
        writeFileSync(source, content);
        const digest = createHash("sha256").update(content).digest("hex");
        const fd = openSync(source, "r");
        try {
            const copied = await writeFileAtomically(dir, "copy.bin", stage =>
                copyExactly(descriptorReader(fd), stage, content.byteLength, "source ended early")
            );
            assert.equal(copied, digest);
            assert.ok(readFileSync(path.join(dir, "copy.bin")).equals(content));

            // Only the first `size` bytes count; bytes past it are never read.
            const prefix = createHash("sha256").update(content.subarray(0, 1000)).digest("hex");
            assert.equal(await hashExactly(descriptorReader(fd), 1000), prefix);
            // A source that ends before `size` is reported, and nothing is left at the final name.
            assert.equal(await hashExactly(descriptorReader(fd), content.byteLength + 1), null);
            await assert.rejects(
                () =>
                    writeFileAtomically(dir, "too-short.bin", stage =>
                        copyExactly(descriptorReader(fd), stage, content.byteLength + 1, "source ended early")
                    ),
                rejectsWith("source ended early")
            );
            assert.equal(existsSync(path.join(dir, "too-short.bin")), false);
            assert.deepEqual(partials(dir), []);
        } finally {
            closeSync(fd);
        }

        // The handle reader reads through the FileHandle, which the backup tests mock.
        const handle = await openForRead(source);
        try {
            assert.equal(await hashExactly(handleReader(handle), content.byteLength), digest);
        } finally {
            await handle.close();
        }
    }));

test("assertDirectChildName refuses folder parts and the special names", () => {
    for (const bad of ["", ".", "..", "a/b", "../escape", "/abs"]) {
        assert.throws(() => assertDirectChildName(bad), rejectsWith("Backup file name must be one direct child."));
    }
    assert.doesNotThrow(() => assertDirectChildName("chat-2026.db"));
});

test("ensureRealDirectory reports whether the folder was already there", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-backup-dir-"));
    try {
        const folder = path.join(root, "attachments");
        assert.equal(await ensureRealDirectory(folder, "not a folder"), false, "a new folder was made");
        assert.equal(await ensureRealDirectory(folder, "not a folder"), true, "the second call finds it");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("pruneStalePartials removes only partial files older than the limit, never links or folders", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-backup-partials-"));
    try {
        const dir = path.join(root, "snapshots");
        const outside = path.join(root, "outside.txt");
        mkdirSync(dir);
        writeFileSync(outside, "keep");
        const nowMs = Date.now();
        const dayMs = 24 * 60 * 60 * 1000;
        const old = new Date(nowMs - 2 * dayMs);
        const stale = `.chat-1.db.123.${randomUUID()}.partial`;
        const fresh = `.backup-info.json.456.${randomUUID()}.partial`;
        const lookalike = ".notes.partial";
        const staleFolder = `.folder.db.7.${randomUUID()}.partial`;
        const staleLink = `.link.db.8.${randomUUID()}.partial`;
        for (const name of [stale, fresh, lookalike, "chat-2.db"]) writeFileSync(path.join(dir, name), "x");
        mkdirSync(path.join(dir, staleFolder));
        symlinkSync(outside, path.join(dir, staleLink));
        for (const name of [stale, lookalike, "chat-2.db", staleFolder]) utimesSync(path.join(dir, name), old, old);
        fs.lutimesSync(path.join(dir, staleLink), old, old);

        assert.equal(await pruneStalePartials(dir, dayMs, nowMs), 1);
        assert.deepEqual(readdirSync(dir).sort(), [fresh, lookalike, staleFolder, staleLink, "chat-2.db"].sort());
        assert.equal(readFileSync(outside, "utf8"), "keep", "a link is removed never, and never followed");
        assert.equal(await pruneStalePartials(path.join(root, "missing"), dayMs, nowMs), 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import {
    appendOwnerOnlyFile,
    ensureOwnerOnlyDirectory,
    fsyncOwnerOnlyDirectory,
    OwnerOnlyCommitOutcomeUnknownError,
    openOwnerOnlyFileSnapshotReadStream,
    ownerOnlyFileSize,
    ownerOnlyFileStats,
    readFileDescriptorBufferBounded,
    readOwnerOnlyFile,
    readOwnerOnlyFileBuffer,
    removeOwnerOnlyFile,
    renameOwnerOnlyFile,
    writeOwnerOnlyFileAtomic,
    writeOwnerOnlyFileExclusive
} from "../src/core/ownerOnlyFs";

function tempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bbd-owner-fs-"));
}

function isAtomicTemporary(fileName: string, finalName = "atomic.txt"): boolean {
    return fileName.startsWith(`.${finalName}.`) && fileName.endsWith(".tmp");
}

function assertCommitOutcomeUnknown(error: unknown, canaries: readonly string[] = []): boolean {
    assert.ok(error instanceof OwnerOnlyCommitOutcomeUnknownError);
    assert.equal(error.message, "Owner-only file commit outcome could not be confirmed.");
    for (const canary of canaries) assert.equal(error.message.includes(canary), false);
    return true;
}

async function readAll(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

test("creates and migrates owner-only directories and files", () => {
    const root = tempRoot();
    try {
        const dirPath = path.join(root, "sensitive");
        fs.mkdirSync(dirPath, { mode: 0o755 });
        fs.writeFileSync(path.join(dirPath, "legacy.txt"), "legacy", { mode: 0o644 });

        const dir = ensureOwnerOnlyDirectory(dirPath);
        assert.equal(fs.statSync(dir.path).mode & 0o777, 0o700);
        assert.equal(ownerOnlyFileSize(dir, "legacy.txt"), 6);
        assert.equal(fs.statSync(path.join(dir.path, "legacy.txt")).mode & 0o777, 0o600);

        appendOwnerOnlyFile(dir, "append.txt", "one");
        appendOwnerOnlyFile(dir, "append.txt", "-two");
        assert.equal(readOwnerOnlyFile(dir, "append.txt"), "one-two");
        assert.equal(fs.statSync(path.join(dir.path, "append.txt")).mode & 0o777, 0o600);

        writeOwnerOnlyFileAtomic(dir, "atomic.txt", "complete");
        assert.equal(readOwnerOnlyFile(dir, "atomic.txt"), "complete");
        assert.equal(fs.statSync(path.join(dir.path, "atomic.txt")).mode & 0o777, 0o600);
        assert.deepEqual(
            fs.readdirSync(dir.path).filter(name => name.includes(".tmp")),
            [],
            "atomic writes leave no temporary file"
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("creates missing parent directories as 0700 and resolves the macOS temporary alias once", () => {
    const root = tempRoot();
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "nested", "deeper", "sensitive"));
        assert.equal(dir.path, path.join(fs.realpathSync(root), "nested", "deeper", "sensitive"));
        for (const relative of ["nested", path.join("nested", "deeper"), path.join("nested", "deeper", "sensitive")]) {
            assert.equal(fs.statSync(path.join(root, relative)).mode & 0o777, 0o700, relative);
        }
        assert.deepEqual(ensureOwnerOnlyDirectory(dir.path), dir, "preparing twice is idempotent");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("missing files read as null and bounded reads refuse oversized files", async () => {
    const root = tempRoot();
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        assert.equal(readOwnerOnlyFile(dir, "missing.txt"), null);
        assert.equal(readOwnerOnlyFileBuffer(dir, "missing.bin", 16), null);
        assert.equal(ownerOnlyFileSize(dir, "missing.txt"), null);
        assert.equal(openOwnerOnlyFileSnapshotReadStream(dir, "missing.bin", 16), null);
        assert.equal(removeOwnerOnlyFile(dir, "missing.txt"), false);

        const contents = Buffer.alloc(32, 0x42);
        writeOwnerOnlyFileAtomic(dir, "value.bin", contents);
        assert.deepEqual(readOwnerOnlyFileBuffer(dir, "value.bin", 32), contents);
        assert.throws(() => readOwnerOnlyFileBuffer(dir, "value.bin", 31), /too large/);
        assert.equal(openOwnerOnlyFileSnapshotReadStream(dir, "value.bin", 31), null, "over the limit is refused");
        const snapshot = openOwnerOnlyFileSnapshotReadStream(dir, "value.bin", 32);
        assert.equal(snapshot?.size, 32);
        assert.deepEqual(await readAll(snapshot!.stream), contents);

        writeOwnerOnlyFileAtomic(dir, "empty.bin", "");
        const empty = openOwnerOnlyFileSnapshotReadStream(dir, "empty.bin", 0);
        assert.equal(empty?.size, 0);
        assert.equal((await readAll(empty!.stream)).length, 0);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a file unlinked between its open and its fstat reads as absent", () => {
    const root = tempRoot();
    const originalOpenSync = fs.openSync;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const companion = path.join(dir.path, "cache.db-journal");
        fs.writeFileSync(companion, "journal", { mode: 0o600 });
        // Another Gator process finishing its transaction removes the companion we just opened.
        fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
            const fd = Reflect.apply(originalOpenSync, fs, args);
            if (path.resolve(String(args[0])) === companion) fs.unlinkSync(companion);
            return fd;
        }) as typeof fs.openSync;

        assert.equal(ownerOnlyFileStats(dir, "cache.db-journal"), null);
        assert.equal(readOwnerOnlyFile(dir, "cache.db-journal"), null);
        assert.throws(
            () => appendOwnerOnlyFile(dir, "cache.db-journal", "lost"),
            /removed while it was opened/,
            "an append must not write to an inode nobody can reach"
        );
    } finally {
        fs.openSync = originalOpenSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("exclusive creation writes one private file and refuses an existing name or symlink", () => {
    const root = tempRoot();
    const outside = tempRoot();
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        writeOwnerOnlyFileExclusive(dir, "once.txt", "first");
        assert.equal(readOwnerOnlyFile(dir, "once.txt"), "first");
        assert.equal(fs.statSync(path.join(dir.path, "once.txt")).mode & 0o777, 0o600);
        assert.throws(() => writeOwnerOnlyFileExclusive(dir, "once.txt", "second"), { code: "EEXIST" });
        assert.equal(readOwnerOnlyFile(dir, "once.txt"), "first");

        const canary = path.join(outside, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        fs.symlinkSync(canary, path.join(dir.path, "linked.txt"));
        assert.throws(() => writeOwnerOnlyFileExclusive(dir, "linked.txt", "through-link"), { code: "EEXIST" });
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(fs.lstatSync(path.join(dir.path, "linked.txt")).isSymbolicLink(), true, "the link stays");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test("a failed exclusive write removes the half-written file and keeps the original error", () => {
    const root = tempRoot();
    const originalWriteFileSync = fs.writeFileSync;
    const privateCanary = "PRIVATE_EXCLUSIVE_WRITE_CANARY_9a2c";
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        fs.writeFileSync = ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: unknown) => {
            if (typeof file === "number") throw Object.assign(new Error(privateCanary), { code: "EIO" });
            Reflect.apply(originalWriteFileSync, fs, [file, data, options]);
        }) as typeof fs.writeFileSync;

        assert.throws(
            () => writeOwnerOnlyFileExclusive(dir, "once.txt", "value"),
            error => error instanceof Error && error.message === privateCanary
        );
        fs.writeFileSync = originalWriteFileSync;
        assert.deepEqual(fs.readdirSync(dir.path), [], "the uncommitted file is removed");
        writeOwnerOnlyFileExclusive(dir, "once.txt", "value");
        assert.equal(readOwnerOnlyFile(dir, "once.txt"), "value", "the name is free again");
    } finally {
        fs.writeFileSync = originalWriteFileSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("removes and renames only regular children", () => {
    const root = tempRoot();
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        writeOwnerOnlyFileAtomic(dir, "from.txt", "moving");
        writeOwnerOnlyFileAtomic(dir, "to.txt", "replaced");
        renameOwnerOnlyFile(dir, "from.txt", "to.txt");
        assert.equal(readOwnerOnlyFile(dir, "from.txt"), null);
        assert.equal(readOwnerOnlyFile(dir, "to.txt"), "moving");
        assert.throws(() => renameOwnerOnlyFile(dir, "from.txt", "to.txt"), /source sensitive file is missing/);

        const outside = path.join(root, "outside.txt");
        fs.writeFileSync(outside, "keep", { mode: 0o644 });
        fs.symlinkSync(outside, path.join(dir.path, "linked.txt"));
        fs.linkSync(outside, path.join(dir.path, "hard.txt"));
        assert.throws(() => removeOwnerOnlyFile(dir, "linked.txt"), /regular single-link file/);
        assert.throws(() => removeOwnerOnlyFile(dir, "hard.txt"), /regular single-link file/);
        assert.throws(() => renameOwnerOnlyFile(dir, "to.txt", "linked.txt"), /regular single-link file/);
        assert.throws(() => renameOwnerOnlyFile(dir, "hard.txt", "to.txt"), /regular single-link file/);
        assert.equal(fs.readFileSync(outside, "utf8"), "keep");
        assert.equal(fs.statSync(outside).mode & 0o777, 0o644);
        assert.equal(fs.readFileSync(path.join(dir.path, "to.txt"), "utf8"), "moving");

        assert.equal(removeOwnerOnlyFile(dir, "to.txt"), true);
        assert.equal(removeOwnerOnlyFile(dir, "to.txt"), false);
        assert.throws(() => removeOwnerOnlyFile(dir, path.join("..", "to.txt")), /one direct path segment/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("flushes the owner-only directory through a directory descriptor", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    let flushed = 0;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        fs.writeFileSync(path.join(dir.path, "value.txt"), "value", { mode: 0o600 });
        fs.fsyncSync = ((fd: number) => {
            assert.equal(fs.fstatSync(fd).isDirectory(), true, "the directory descriptor is flushed");
            flushed += 1;
            originalFsyncSync(fd);
        }) as typeof fs.fsyncSync;

        fsyncOwnerOnlyDirectory(dir);
        assert.equal(flushed, 1);
    } finally {
        fs.fsyncSync = originalFsyncSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("bounded descriptor reads stop after the limit plus one proof byte", () => {
    const root = tempRoot();
    const originalReadSync = fs.readSync;
    let fd: number | undefined;
    let requestedBytes = 0;
    let returnedBytes = 0;
    try {
        const filePath = path.join(root, "growing.bin");
        fs.writeFileSync(filePath, Buffer.alloc(128, 0x41));
        fd = fs.openSync(filePath, "r");
        fs.readSync = ((
            descriptor: number,
            buffer: NodeJS.ArrayBufferView,
            offset: number,
            length: number,
            position: number | null
        ) => {
            requestedBytes += length;
            const bytesRead = originalReadSync(descriptor, buffer, offset, length, position);
            returnedBytes += bytesRead;
            return bytesRead;
        }) as typeof fs.readSync;

        assert.throws(() => readFileDescriptorBufferBounded(fd!, 32), /too large/);
        assert.equal(requestedBytes, 33, "the reader requested only the limit plus one proof byte");
        assert.equal(returnedBytes, 33, "the reader consumed only the limit plus one proof byte");
    } finally {
        fs.readSync = originalReadSync;
        if (fd !== undefined) fs.closeSync(fd);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("rejects a sensitive directory symlink without touching its target", () => {
    const root = tempRoot();
    const target = tempRoot();
    try {
        const canary = path.join(target, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        const linked = path.join(root, "linked");
        fs.symlinkSync(target, linked);

        assert.throws(() => ensureOwnerOnlyDirectory(linked), /not a real directory/);
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(fs.existsSync(path.join(target, "new-file")), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test("rejects an intermediate directory symlink without touching its target", () => {
    const root = tempRoot();
    const target = tempRoot();
    try {
        const canary = path.join(target, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        fs.symlinkSync(target, path.join(root, "linked-parent"));

        assert.throws(
            () => ensureOwnerOnlyDirectory(path.join(root, "linked-parent", "sensitive")),
            /not a real directory/
        );
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(fs.existsSync(path.join(target, "sensitive")), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test("rejects a file symlink without reading or overwriting its target", () => {
    const root = tempRoot();
    const targetRoot = tempRoot();
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const canary = path.join(targetRoot, "canary.txt");
        fs.writeFileSync(canary, "secret-canary");
        fs.symlinkSync(canary, path.join(dir.path, "linked.txt"));

        assert.throws(() => readOwnerOnlyFile(dir, "linked.txt"));
        assert.throws(() => appendOwnerOnlyFile(dir, "linked.txt", "overwrite"));
        assert.throws(() => writeOwnerOnlyFileAtomic(dir, "linked.txt", "overwrite"));
        assert.equal(fs.readFileSync(canary, "utf8"), "secret-canary");
        assert.equal(fs.lstatSync(path.join(dir.path, "linked.txt")).isSymbolicLink(), true, "the link stays");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(targetRoot, { recursive: true, force: true });
    }
});

test("rejects a hardlinked file so chmod or writes cannot affect another name", () => {
    const root = tempRoot();
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const original = path.join(root, "original.txt");
        fs.writeFileSync(original, "keep", { mode: 0o644 });
        fs.linkSync(original, path.join(dir.path, "linked.txt"));

        assert.throws(() => ownerOnlyFileSize(dir, "linked.txt"), /regular single-link file/);
        assert.throws(() => appendOwnerOnlyFile(dir, "linked.txt", "bad"), /regular single-link file/);
        assert.throws(() => writeOwnerOnlyFileAtomic(dir, "linked.txt", "bad"), /regular single-link file/);
        assert.equal(fs.readFileSync(original, "utf8"), "keep");
        assert.equal(fs.statSync(original).mode & 0o777, 0o644, "the foreign inode was not chmodded");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test(
    "metadata, read, and append boundaries reject a FIFO promptly without modifying it",
    { skip: process.platform === "win32" ? "mkfifo is unavailable on Windows" : false },
    () => {
        const root = tempRoot();
        const originalOpenSync = fs.openSync;
        try {
            const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
            const fifoPath = path.join(dir.path, "planted.pipe");
            execFileSync("mkfifo", [fifoPath]);
            const initialStats = fs.lstatSync(fifoPath, { bigint: true });
            const fifoOpenFlags: number[] = [];

            fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
                if (path.resolve(String(args[0])) === fifoPath) {
                    const flags = args[1];
                    if (typeof flags !== "number" || (flags & fs.constants.O_NONBLOCK) === 0) {
                        throw new Error("FIFO open omitted O_NONBLOCK");
                    }
                    fifoOpenFlags.push(flags);
                }
                return Reflect.apply(originalOpenSync, fs, args);
            }) as typeof fs.openSync;

            const startedAt = performance.now();
            assert.throws(() => ownerOnlyFileSize(dir, "planted.pipe"), /regular single-link file/);
            assert.throws(() => readOwnerOnlyFile(dir, "planted.pipe"), /regular single-link file/);
            assert.throws(
                () => appendOwnerOnlyFile(dir, "planted.pipe", "must-not-write"),
                error => error instanceof Error && "code" in error && error.code === "ENXIO"
            );
            assert.throws(() => writeOwnerOnlyFileAtomic(dir, "planted.pipe", "must-not-replace"), /regular single-link file/);
            assert.ok(performance.now() - startedAt < 1_000, "FIFO boundaries must return promptly");
            assert.equal(fifoOpenFlags.length, 3, "every existing-file boundary used a nonblocking open");

            const finalStats = fs.lstatSync(fifoPath, { bigint: true });
            assert.equal(finalStats.isFIFO(), true);
            assert.equal(finalStats.dev, initialStats.dev);
            assert.equal(finalStats.ino, initialStats.ino);
            assert.equal(finalStats.mode, initialStats.mode);
        } finally {
            fs.openSync = originalOpenSync;
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("atomic replacement commits the staged inode and syncs file before directory", () => {
    const root = tempRoot();
    const originalOpenSync = fs.openSync;
    const originalFsyncSync = fs.fsyncSync;
    const originalRenameSync = fs.renameSync;
    const syncOrder: string[] = [];
    let stagedIdentity: { dev: bigint; ino: bigint } | null = null;
    let stagedFd: number | null = null;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        const contents = "complete ☃️";
        fs.writeFileSync(finalPath, "prior", { mode: 0o600 });

        fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
            const fd = Reflect.apply(originalOpenSync, fs, args);
            if (isAtomicTemporary(path.basename(String(args[0])))) stagedFd = fd;
            return fd;
        }) as typeof fs.openSync;
        fs.fsyncSync = ((fd: number) => {
            syncOrder.push(fs.fstatSync(fd).isDirectory() ? "directory" : "file");
            originalFsyncSync(fd);
        }) as typeof fs.fsyncSync;
        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
            if (path.resolve(String(to)) === finalPath && isAtomicTemporary(path.basename(String(from)))) {
                const stats = fs.lstatSync(from, { bigint: true });
                stagedIdentity = { dev: stats.dev, ino: stats.ino };
                assert.equal(stats.size, BigInt(Buffer.byteLength(contents)), "the stage is complete before rename");
                assert.deepEqual(syncOrder, ["file"], "the stage is flushed before rename");
            }
            originalRenameSync(from, to);
        }) as typeof fs.renameSync;

        writeOwnerOnlyFileAtomic(dir, "atomic.txt", contents);

        const finalStats = fs.lstatSync(finalPath, { bigint: true });
        assert.deepEqual(
            { dev: finalStats.dev, ino: finalStats.ino },
            stagedIdentity,
            "the final name must identify the staged inode"
        );
        assert.equal(finalStats.size, BigInt(Buffer.byteLength(contents)));
        assert.equal(finalStats.mode & 0o777n, 0o600n);
        assert.deepEqual(syncOrder, ["file", "directory"]);
        assert.equal(fs.readFileSync(finalPath, "utf8"), contents);
        assert.notEqual(stagedFd, null);
        assert.throws(() => fs.fstatSync(stagedFd!), { code: "EBADF" });
    } finally {
        fs.openSync = originalOpenSync;
        fs.fsyncSync = originalFsyncSync;
        fs.renameSync = originalRenameSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a partial staged write cleans its exact inode and preserves the original error", () => {
    const root = tempRoot();
    const originalOpenSync = fs.openSync;
    const originalWriteFileSync = fs.writeFileSync;
    const privateCanary = "PRIVATE_PARTIAL_WRITE_CANARY_53d1";
    let stagedFd: number | null = null;
    let partialWrites = 0;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        fs.writeFileSync(finalPath, "prior-value", { mode: 0o600 });

        fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
            const fd = Reflect.apply(originalOpenSync, fs, args);
            if (isAtomicTemporary(path.basename(String(args[0])))) stagedFd = fd;
            return fd;
        }) as typeof fs.openSync;
        fs.writeFileSync = ((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: unknown) => {
            if (typeof file === "number" && file === stagedFd) {
                partialWrites += 1;
                Reflect.apply(originalWriteFileSync, fs, [file, Buffer.from("part"), options]);
                throw Object.assign(new Error(privateCanary), { code: "EIO" });
            }
            Reflect.apply(originalWriteFileSync, fs, [file, data, options]);
        }) as typeof fs.writeFileSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "replacement-value"),
            error => error instanceof Error && error.message === privateCanary
        );
        assert.equal(partialWrites, 1);
        assert.equal(fs.readFileSync(finalPath, "utf8"), "prior-value");
        assert.deepEqual(
            fs.readdirSync(dir.path).filter(name => isAtomicTemporary(name)),
            [],
            "the exact partially written stage is removed"
        );
        assert.throws(() => fs.fstatSync(stagedFd!), { code: "EBADF" });
    } finally {
        fs.openSync = originalOpenSync;
        fs.writeFileSync = originalWriteFileSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a stage close that closes then rejects before commit removes the stage and keeps the prior file", () => {
    const root = tempRoot();
    const originalOpenSync = fs.openSync;
    const originalCloseSync = fs.closeSync;
    const privateCanary = "PRIVATE_CLOSE_CANARY_4c1d";
    let stagedFd: number | null = null;
    let stagedCloseCalls = 0;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        fs.writeFileSync(finalPath, "prior", { mode: 0o600 });

        fs.openSync = ((target: fs.PathLike, ...args: unknown[]) => {
            const fd = Reflect.apply(originalOpenSync, fs, [target, ...args]) as number;
            if (isAtomicTemporary(path.basename(String(target)))) stagedFd = fd;
            return fd;
        }) as typeof fs.openSync;
        fs.closeSync = ((fd: number) => {
            if (fd === stagedFd) {
                stagedCloseCalls += 1;
                if (stagedCloseCalls > 1) throw new Error("atomic stage descriptor was closed twice");
                originalCloseSync(fd);
                throw new Error(privateCanary);
            }
            originalCloseSync(fd);
        }) as typeof fs.closeSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "new-value"),
            error => error instanceof Error && error.message === privateCanary
        );
        assert.equal(stagedCloseCalls, 1);
        assert.equal(fs.readFileSync(finalPath, "utf8"), "prior");
        assert.deepEqual(fs.readdirSync(dir.path).filter(name => isAtomicTemporary(name)), []);
    } finally {
        fs.openSync = originalOpenSync;
        fs.closeSync = originalCloseSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a rename that commits then rejects reports a fixed outcome-unknown error", () => {
    const root = tempRoot();
    const originalRenameSync = fs.renameSync;
    const privateCanary = "PRIVATE_RENAME_CANARY_b53f";
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        fs.writeFileSync(finalPath, "prior", { mode: 0o600 });

        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
            originalRenameSync(from, to);
            if (path.resolve(String(to)) === finalPath && isAtomicTemporary(path.basename(String(from)))) {
                throw new Error(privateCanary);
            }
        }) as typeof fs.renameSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "committed"),
            error => assertCommitOutcomeUnknown(error, [privateCanary, finalPath])
        );
        assert.equal(fs.readFileSync(finalPath, "utf8"), "committed");
        assert.deepEqual(fs.readdirSync(dir.path).filter(name => isAtomicTemporary(name)), []);
    } finally {
        fs.renameSync = originalRenameSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a rejected rename cleans the exact stage at most once after an ambiguous unlink", () => {
    const root = tempRoot();
    const originalRenameSync = fs.renameSync;
    const originalUnlinkSync = fs.unlinkSync;
    const renameCanary = "PRIVATE_PRE_RENAME_CANARY_7f31";
    const unlinkCanary = "PRIVATE_UNLINK_CANARY_b510";
    let stageUnlinks = 0;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        fs.writeFileSync(finalPath, "prior", { mode: 0o600 });

        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
            if (path.resolve(String(to)) === finalPath && isAtomicTemporary(path.basename(String(from)))) {
                throw new Error(renameCanary);
            }
            originalRenameSync(from, to);
        }) as typeof fs.renameSync;
        fs.unlinkSync = ((target: fs.PathLike) => {
            if (isAtomicTemporary(path.basename(String(target)))) {
                stageUnlinks += 1;
                originalUnlinkSync(target);
                throw new Error(unlinkCanary);
            }
            originalUnlinkSync(target);
        }) as typeof fs.unlinkSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "not-committed"),
            error => assertCommitOutcomeUnknown(error, [renameCanary, unlinkCanary, finalPath])
        );
        assert.equal(stageUnlinks, 1);
        assert.equal(fs.readFileSync(finalPath, "utf8"), "prior");
        assert.deepEqual(fs.readdirSync(dir.path).filter(name => isAtomicTemporary(name)), []);
    } finally {
        fs.renameSync = originalRenameSync;
        fs.unlinkSync = originalUnlinkSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("directory sync failure after rename is a fixed outcome-unknown result", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    const privateCanary = "PRIVATE_DIRECTORY_SYNC_CANARY_410e";
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");

        fs.fsyncSync = ((fd: number) => {
            if (fs.fstatSync(fd).isDirectory()) throw new Error(privateCanary);
            originalFsyncSync(fd);
        }) as typeof fs.fsyncSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "committed"),
            error => assertCommitOutcomeUnknown(error, [privateCanary, finalPath])
        );
        assert.equal(fs.readFileSync(finalPath, "utf8"), "committed");
    } finally {
        fs.fsyncSync = originalFsyncSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

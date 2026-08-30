import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
    appendOwnerOnlyFile,
    ensureOwnerOnlyDirectory,
    fsyncOwnerOnlyDirectory,
    OwnerOnlyCommitOutcomeUnknownError,
    ownerOnlyFileSize,
    readFileDescriptorBufferBounded,
    readOwnerOnlyFile,
    writeOwnerOnlyFileAtomic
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

function replaceLstatSync(replacement: typeof fs.lstatSync): () => void {
    const descriptor = Object.getOwnPropertyDescriptor(fs, "lstatSync");
    assert.ok(descriptor);
    Object.defineProperty(fs, "lstatSync", { ...descriptor, value: replacement });
    return () => Object.defineProperty(fs, "lstatSync", descriptor);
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

test("flushes the verified owner-only directory inode", () => {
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

test("rejects a prepared directory swapped while its pathname changes are flushed", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const replacement = path.join(root, "replacement");
        const parked = path.join(root, "parked");
        fs.mkdirSync(replacement, { mode: 0o700 });
        fs.fsyncSync = ((fd: number) => {
            originalFsyncSync(fd);
            fs.renameSync(dir.path, parked);
            fs.renameSync(replacement, dir.path);
        }) as typeof fs.fsyncSync;

        assert.throws(() => fsyncOwnerOnlyDirectory(dir), /changed identity/);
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

test("rejects a prepared directory path swapped after file verification", () => {
    const root = tempRoot();
    const originalFchmodSync = fs.fchmodSync;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        fs.writeFileSync(path.join(dir.path, "value.txt"), "original", { mode: 0o600 });

        const replacement = path.join(root, "replacement");
        fs.mkdirSync(replacement, { mode: 0o700 });
        fs.writeFileSync(path.join(replacement, "value.txt"), "replacement", { mode: 0o600 });
        const parked = path.join(root, "parked");
        let swapped = false;

        fs.fchmodSync = ((fd: number, mode: number) => {
            originalFchmodSync(fd, mode);
            if (!swapped && mode === 0o600) {
                fs.renameSync(dir.path, parked);
                fs.renameSync(replacement, dir.path);
                swapped = true;
            }
        }) as typeof fs.fchmodSync;

        assert.throws(() => readOwnerOnlyFile(dir, "value.txt"), /changed identity/);
        assert.equal(swapped, true, "the test replaced the prepared path during verification");
        assert.equal(fs.readFileSync(path.join(parked, "value.txt"), "utf8"), "original");
        assert.equal(fs.readFileSync(path.join(dir.path, "value.txt"), "utf8"), "replacement");
    } finally {
        fs.fchmodSync = originalFchmodSync;
        fs.rmSync(root, { recursive: true, force: true });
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

test("atomic replacement commits the exact staged inode and syncs file before directory", () => {
    const root = tempRoot();
    const originalOpenSync = fs.openSync;
    const originalFsyncSync = fs.fsyncSync;
    const originalRenameSync = fs.renameSync;
    const syncOrder: string[] = [];
    let stagedIdentity: { dev: bigint; ino: bigint } | null = null;
    let stagedFd: number | null = null;
    let priorFd: number | null = null;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        const contents = "complete ☃️";
        fs.writeFileSync(finalPath, "prior", { mode: 0o600 });

        fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
            const fd = Reflect.apply(originalOpenSync, fs, args);
            const openedPath = path.resolve(String(args[0]));
            if (openedPath === finalPath && priorFd === null) priorFd = fd;
            if (isAtomicTemporary(path.basename(openedPath))) stagedFd = fd;
            return fd;
        }) as typeof fs.openSync;
        fs.fsyncSync = ((fd: number) => {
            const stats = fs.fstatSync(fd, { bigint: true });
            syncOrder.push(stats.isDirectory() ? "directory" : "file");
            if (stats.isDirectory()) {
                assert.notEqual(stagedFd, null);
                assert.notEqual(priorFd, null);
                assert.equal(fs.fstatSync(stagedFd!, { bigint: true }).nlink, 1n);
                assert.equal(fs.fstatSync(priorFd!, { bigint: true }).nlink, 0n);
            }
            originalFsyncSync(fd);
        }) as typeof fs.fsyncSync;
        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
            if (path.resolve(String(to)) === finalPath && isAtomicTemporary(path.basename(String(from)))) {
                const stats = fs.lstatSync(from, { bigint: true });
                stagedIdentity = { dev: stats.dev, ino: stats.ino };
                assert.notEqual(stagedFd, null);
                assert.notEqual(priorFd, null);
                assert.deepEqual(
                    { dev: fs.fstatSync(stagedFd!, { bigint: true }).dev, ino: fs.fstatSync(stagedFd!, { bigint: true }).ino },
                    stagedIdentity,
                    "the staged descriptor remains held through rename"
                );
                assert.equal(fs.fstatSync(priorFd!, { bigint: true }).nlink, 1n);
            }
            originalRenameSync(from, to);
        }) as typeof fs.renameSync;

        writeOwnerOnlyFileAtomic(dir, "atomic.txt", contents);

        const finalStats = fs.lstatSync(finalPath, { bigint: true });
        assert.deepEqual(
            { dev: finalStats.dev, ino: finalStats.ino },
            stagedIdentity,
            "the final name must still identify the staged inode"
        );
        assert.equal(finalStats.size, BigInt(Buffer.byteLength(contents)));
        assert.deepEqual(syncOrder, ["file", "directory"]);
        assert.equal(fs.readFileSync(finalPath, "utf8"), contents);
        assert.throws(() => fs.fstatSync(stagedFd!), { code: "EBADF" });
        assert.throws(() => fs.fstatSync(priorFd!), { code: "EBADF" });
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

test("a same-size staged-path replacement fails before commit and is never removed", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    let temporaryPath = "";
    let parkedStage = "";
    let swapped = false;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        fs.writeFileSync(finalPath, "prior-value", { mode: 0o600 });

        fs.fsyncSync = ((fd: number) => {
            const stats = fs.fstatSync(fd, { bigint: true });
            originalFsyncSync(fd);
            if (stats.isDirectory() || swapped) return;
            const candidate = fs.readdirSync(dir.path).find(name => isAtomicTemporary(name));
            assert.ok(candidate);
            temporaryPath = path.join(dir.path, candidate);
            parkedStage = path.join(dir.path, "parked-stage");
            fs.renameSync(temporaryPath, parkedStage);
            fs.writeFileSync(temporaryPath, "decoy-bytes", { mode: 0o640 });
            swapped = true;
        }) as typeof fs.fsyncSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "owned-bytes"),
            error => error instanceof Error && error.name !== "OwnerOnlyCommitOutcomeUnknownError"
        );
        assert.equal(swapped, true);
        assert.equal(fs.readFileSync(finalPath, "utf8"), "prior-value");
        assert.equal(fs.readFileSync(parkedStage, "utf8"), "owned-bytes");
        assert.equal(fs.readFileSync(temporaryPath, "utf8"), "decoy-bytes");
        assert.equal(fs.statSync(temporaryPath).mode & 0o777, 0o640, "cleanup must not chmod the replacement");
    } finally {
        fs.fsyncSync = originalFsyncSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a final moved after it is opened is not misclassified as initially absent", () => {
    const root = tempRoot();
    const originalOpenSync = fs.openSync;
    const originalLstatSync = fs.lstatSync;
    const originalRenameSync = fs.renameSync;
    let finalOpened = false;
    let swapped = false;
    let restoreLstatSync: () => void = () => undefined;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        const parkedFinal = path.join(dir.path, "parked-final");
        fs.writeFileSync(finalPath, "prior-value", { mode: 0o600 });

        fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
            const fd = Reflect.apply(originalOpenSync, fs, args);
            if (path.resolve(String(args[0])) === finalPath) finalOpened = true;
            return fd;
        }) as typeof fs.openSync;
        restoreLstatSync = replaceLstatSync(
            ((...args: Parameters<typeof fs.lstatSync>) => {
                if (path.resolve(String(args[0])) === finalPath && finalOpened && !swapped) {
                    originalRenameSync(finalPath, parkedFinal);
                    swapped = true;
                }
                return Reflect.apply(originalLstatSync, fs, args);
            }) as typeof fs.lstatSync
        );

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "replacement"),
            error => error instanceof Error && error.name !== "OwnerOnlyCommitOutcomeUnknownError"
        );
        assert.equal(swapped, true);
        assert.equal(fs.readFileSync(parkedFinal, "utf8"), "prior-value");
        assert.equal(fs.existsSync(finalPath), false);
        assert.deepEqual(fs.readdirSync(dir.path).filter(name => isAtomicTemporary(name)), []);
    } finally {
        fs.openSync = originalOpenSync;
        restoreLstatSync();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a safe prior-final replacement is detected before rename without deleting either file", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    const originalLstatSync = fs.lstatSync;
    const originalRenameSync = fs.renameSync;
    let restoreLstatSync: () => void = () => undefined;
    let stageSynced = false;
    let swapped = false;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        const parkedFinal = path.join(dir.path, "parked-final");
        fs.writeFileSync(finalPath, "prior-value", { mode: 0o600 });

        fs.fsyncSync = ((fd: number) => {
            const stats = fs.fstatSync(fd, { bigint: true });
            originalFsyncSync(fd);
            if (stats.isFile()) stageSynced = true;
        }) as typeof fs.fsyncSync;
        restoreLstatSync = replaceLstatSync(
            ((...args: Parameters<typeof fs.lstatSync>) => {
                const target = args[0];
                if (path.resolve(String(target)) === finalPath && stageSynced && !swapped) {
                    originalRenameSync(finalPath, parkedFinal);
                    fs.writeFileSync(finalPath, "decoy-value", { mode: 0o640 });
                    swapped = true;
                }
                return Reflect.apply(originalLstatSync, fs, args);
            }) as typeof fs.lstatSync
        );

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "replacement"),
            error => error instanceof Error && error.name !== "OwnerOnlyCommitOutcomeUnknownError"
        );
        assert.equal(swapped, true);
        assert.equal(fs.readFileSync(parkedFinal, "utf8"), "prior-value");
        assert.equal(fs.readFileSync(finalPath, "utf8"), "decoy-value");
        assert.equal(fs.statSync(finalPath).mode & 0o777, 0o640, "verification must not chmod the replacement");
        assert.deepEqual(fs.readdirSync(dir.path).filter(name => isAtomicTemporary(name)), []);
    } finally {
        fs.fsyncSync = originalFsyncSync;
        restoreLstatSync();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a prepared directory replacement before rename preserves both directory trees", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    const originalLstatSync = fs.lstatSync;
    const originalRenameSync = fs.renameSync;
    let restoreLstatSync: () => void = () => undefined;
    let stageSynced = false;
    let swapped = false;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const parkedRoot = path.join(root, "parked-sensitive");
        const replacementRoot = path.join(root, "replacement-sensitive");
        const replacementCanary = path.join(replacementRoot, "PRIVATE_ROOT_CANARY_832f");
        fs.writeFileSync(path.join(dir.path, "atomic.txt"), "prior-value", { mode: 0o600 });
        fs.mkdirSync(replacementRoot, { mode: 0o700 });
        fs.writeFileSync(replacementCanary, "replacement", { mode: 0o640 });

        fs.fsyncSync = ((fd: number) => {
            const stats = fs.fstatSync(fd, { bigint: true });
            originalFsyncSync(fd);
            if (stats.isFile()) stageSynced = true;
        }) as typeof fs.fsyncSync;
        restoreLstatSync = replaceLstatSync(
            ((...args: Parameters<typeof fs.lstatSync>) => {
                const target = path.resolve(String(args[0]));
                if (target === dir.path && stageSynced && !swapped) {
                    originalRenameSync(dir.path, parkedRoot);
                    originalRenameSync(replacementRoot, dir.path);
                    swapped = true;
                }
                return Reflect.apply(originalLstatSync, fs, args);
            }) as typeof fs.lstatSync
        );

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", "replacement"),
            error => error instanceof Error && error.name !== "OwnerOnlyCommitOutcomeUnknownError"
        );
        assert.equal(swapped, true);
        assert.equal(fs.readFileSync(path.join(parkedRoot, "atomic.txt"), "utf8"), "prior-value");
        assert.equal(fs.readFileSync(path.join(dir.path, path.basename(replacementCanary)), "utf8"), "replacement");
        assert.equal(fs.statSync(path.join(dir.path, path.basename(replacementCanary))).mode & 0o777, 0o640);
        assert.deepEqual(fs.readdirSync(dir.path), [path.basename(replacementCanary)]);
    } finally {
        fs.fsyncSync = originalFsyncSync;
        restoreLstatSync();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a post-commit close that closes then rejects is attempted once and reports outcome unknown", () => {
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
            error => assertCommitOutcomeUnknown(error, [privateCanary, finalPath])
        );
        assert.equal(stagedCloseCalls, 1);
        assert.equal(fs.readFileSync(finalPath, "utf8"), "new-value");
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

test("a same-size final swap during directory sync is outcome unknown and preserves the decoy", () => {
    const root = tempRoot();
    const originalFsyncSync = fs.fsyncSync;
    const privateCanary = "PRIVATE_POST_RENAME_DECOY_0b2a";
    const committedContents = "C".repeat(Buffer.byteLength(privateCanary));
    let swapped = false;
    try {
        const dir = ensureOwnerOnlyDirectory(path.join(root, "sensitive"));
        const finalPath = path.join(dir.path, "atomic.txt");
        const parkedCommit = path.join(dir.path, "parked-commit");

        fs.fsyncSync = ((fd: number) => {
            const stats = fs.fstatSync(fd, { bigint: true });
            originalFsyncSync(fd);
            if (!stats.isDirectory() || swapped || !fs.existsSync(finalPath)) return;
            fs.renameSync(finalPath, parkedCommit);
            fs.writeFileSync(finalPath, privateCanary, { mode: 0o600 });
            swapped = true;
        }) as typeof fs.fsyncSync;

        assert.throws(
            () => writeOwnerOnlyFileAtomic(dir, "atomic.txt", committedContents),
            error => assertCommitOutcomeUnknown(error, [privateCanary, finalPath])
        );
        assert.equal(swapped, true);
        assert.equal(fs.readFileSync(parkedCommit, "utf8"), committedContents);
        assert.equal(fs.readFileSync(finalPath, "utf8"), privateCanary);
        assert.equal(fs.statSync(finalPath).mode & 0o777, 0o600);
    } finally {
        fs.fsyncSync = originalFsyncSync;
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

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    assertHandleMatchesPath,
    assertPinnedDirectory,
    assertTargetUnchanged,
    identityAfterWrite,
    identityForCleanup,
    identityOf,
    openPinnedDirectory,
    openPinnedRealPath,
    removeIfOwned,
    replaceableTargetIdentity,
    writeFileAtomically,
    WriteOutcomeUnknownError,
    type AtomicWriteErrors,
    type DirectoryCheckErrors,
    type FileCheckErrors,
    type FileHandle,
    type OpenDirectoryErrors,
    type PathIdentity
} from "../src/message-backup/destinationFs";

// Distinct texts, so each assertion shows which check failed and that the caller's text is used.
const ERRORS: FileCheckErrors = {
    notSingleLinkFile: "test file is not a regular single-link file",
    handleAndPathDiffer: "test open file and path differ",
    ownedFileChanged: "test owned file changed",
    targetChanged: "test target changed",
    writeMadeNoProgress: "test write made no progress"
};

// The same for the pinned-folder checks: one text per check, so each assertion names the check that failed.
const OPEN_ERRORS: OpenDirectoryErrors = {
    notDirectory: "test folder is not a real directory while opening",
    moved: "test folder moved while opening",
    changed: "test folder changed while opening"
};
const CHECK_ERRORS: DirectoryCheckErrors = {
    notDirectory: "test pinned folder is not a real directory",
    changed: "test pinned folder changed"
};
const NOT_REAL_PATH = "test folder path is not its real path";
// writeFileAtomically's texts: the file-check texts above plus one more.
const WRITE_ERRORS: AtomicWriteErrors = { ...ERRORS, stageNotEmpty: "test stage was not empty" };

/** An identity that no file in these tests has. */
const STALE_IDENTITY: PathIdentity = { dev: "0", ino: "0" };

function identityAt(filePath: string): PathIdentity {
    return identityOf(lstatSync(filePath, { bigint: true }));
}

function rejectsWith(message: string): (error: unknown) => boolean {
    return error => error instanceof Error && error.message === message;
}

/** Run `body` with a temporary folder and an open, written file `stage` in it; always clean up. */
async function withOpenStage(body: (dir: string, stage: string, handle: FileHandle) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "gator-destination-fs-"));
    const stage = path.join(dir, "stage");
    const handle = await fsp.open(stage, "wx", 0o600);
    try {
        await handle.write(Buffer.from("data"), 0, 4, 0);
        await body(dir, stage, handle);
    } finally {
        await handle.close().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
    }
}

test("identityAfterWrite reads the open file, and an unreadable descriptor is an error", async () => {
    await withOpenStage(async (dir, stage, handle) => {
        const ours = identityAt(stage);
        // Another file now holds the name; the identity must still come from our descriptor.
        renameSync(stage, path.join(dir, "moved"));
        writeFileSync(stage, "other");
        assert.notDeepEqual(identityAt(stage), ours);

        assert.deepEqual(await identityAfterWrite(handle), ours);

        await handle.close();
        await assert.rejects(
            () => identityAfterWrite(handle),
            error => (error as NodeJS.ErrnoException).code === "EBADF"
        );
    });
});

test("identityForCleanup replaces the last known identity, and keeps it when the descriptor is unreadable", async () => {
    await withOpenStage(async (_dir, stage, handle) => {
        const ours = identityAt(stage);

        assert.deepEqual(await identityForCleanup(handle, STALE_IDENTITY), ours);

        await handle.close();
        assert.deepEqual(await identityForCleanup(handle, STALE_IDENTITY), STALE_IDENTITY);
    });
});

test("removeIfOwned removes only our own single-link file", async () => {
    await withOpenStage(async (dir, stage, handle) => {
        await handle.close();
        const ours = identityAt(stage);
        const moved = path.join(dir, "moved");

        // A different file at the name stays.
        renameSync(stage, moved);
        writeFileSync(stage, "other");
        await removeIfOwned(stage, ours);
        assert.equal(readFileSync(stage, "utf8"), "other");
        unlinkSync(stage);

        // Our file with a second hard link stays, under both names.
        linkSync(moved, stage);
        await removeIfOwned(stage, ours);
        assert.equal(existsSync(stage), true);
        assert.equal(existsSync(moved), true);
        unlinkSync(stage);

        // A symbolic link to our file stays, and so does our file.
        symlinkSync(moved, stage);
        await removeIfOwned(stage, ours);
        assert.equal(lstatSync(stage).isSymbolicLink(), true);
        assert.equal(existsSync(moved), true);
        unlinkSync(stage);

        // A missing name is not an error.
        await removeIfOwned(stage, ours);

        // Our own single-link file goes.
        renameSync(moved, stage);
        await removeIfOwned(stage, ours);
        assert.equal(existsSync(stage), false);
    });
});

test("assertHandleMatchesPath rejects a hard link, a symlink, a swapped path and a wrong size", async () => {
    await withOpenStage(async (dir, stage, handle) => {
        const ours = identityAt(stage);
        const moved = path.join(dir, "moved");

        await assertHandleMatchesPath(stage, handle, ours, 4n, ERRORS);
        await assert.rejects(
            () => assertHandleMatchesPath(stage, handle, ours, 5n, ERRORS),
            rejectsWith(ERRORS.handleAndPathDiffer)
        );

        // A second hard link to our file.
        const extraLink = path.join(dir, "extra-link");
        linkSync(stage, extraLink);
        await assert.rejects(
            () => assertHandleMatchesPath(stage, handle, ours, 4n, ERRORS),
            rejectsWith(ERRORS.notSingleLinkFile)
        );
        unlinkSync(extraLink);

        // The name now holds a symbolic link to our file.
        renameSync(stage, moved);
        symlinkSync(moved, stage);
        await assert.rejects(
            () => assertHandleMatchesPath(stage, handle, ours, 4n, ERRORS),
            rejectsWith(ERRORS.notSingleLinkFile)
        );
        unlinkSync(stage);

        // The name now holds another file of the same size.
        writeFileSync(stage, "same");
        await assert.rejects(
            () => assertHandleMatchesPath(stage, handle, ours, 4n, ERRORS),
            rejectsWith(ERRORS.handleAndPathDiffer)
        );
    });
});

test("the target checks accept an unchanged or still-missing final name and reject any change", async () => {
    await withOpenStage(async (dir, stage, handle) => {
        await handle.close();
        const target = path.join(dir, "target");
        const moved = path.join(dir, "moved");

        // Nothing at the name when first checked, and still nothing just before the rename.
        assert.equal(await replaceableTargetIdentity(target, ERRORS), null);
        await assertTargetUnchanged(target, null, ERRORS);

        // A file appears where there was none.
        writeFileSync(target, "appeared");
        await assert.rejects(() => assertTargetUnchanged(target, null, ERRORS), rejectsWith(ERRORS.targetChanged));

        // The same file is still there.
        const existing = await replaceableTargetIdentity(target, ERRORS);
        assert.deepEqual(existing, identityAt(target));
        await assertTargetUnchanged(target, existing, ERRORS);

        // Another file replaced it.
        renameSync(target, moved);
        writeFileSync(target, "replacement");
        await assert.rejects(() => assertTargetUnchanged(target, existing, ERRORS), rejectsWith(ERRORS.targetChanged));

        // It was removed: the raw ENOENT error passes through unchanged.
        unlinkSync(target);
        await assert.rejects(
            () => assertTargetUnchanged(target, existing, ERRORS),
            error => (error as NodeJS.ErrnoException).code === "ENOENT"
        );

        // A name holding a symbolic link or a hard-linked file is never replaced.
        symlinkSync(moved, target);
        await assert.rejects(() => replaceableTargetIdentity(target, ERRORS), rejectsWith(ERRORS.notSingleLinkFile));
        unlinkSync(target);
        linkSync(stage, target);
        await assert.rejects(() => replaceableTargetIdentity(target, ERRORS), rejectsWith(ERRORS.notSingleLinkFile));
    });
});

/** Run `body` with a new temporary folder, given by its real path; always clean up. */
async function withFolder(body: (dir: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "gator-pinned-folder-"));
    try {
        await body(realpathSync(dir));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

interface FspChanges {
    /** Answer lstat of `path` with the stats of `statsOf`. */
    lstatSwap?: { path: string; statsOf: string };
    /** Answer the `call`th realpath of `path` (counting from 1) with `answer`. */
    realpathSwap?: { path: string; call: number; answer: string };
}

/**
 * Run `body` while fsp.open, fsp.lstat and fsp.realpath are wrapped: `changes` alters some answers,
 * and `counts` records opens, closes of the opened handles, and realpath calls. fsp is always restored.
 */
async function withWrappedFsp(
    changes: FspChanges,
    body: (counts: { opens: number; closes: number; realpaths: number }) => Promise<void>
): Promise<void> {
    const mutableFsp = fsp as { open: typeof fsp.open; lstat: typeof fsp.lstat; realpath: typeof fsp.realpath };
    const original = { open: fsp.open, lstat: fsp.lstat, realpath: fsp.realpath };
    const counts = { opens: 0, closes: 0, realpaths: 0 };
    let swappedPathRealpaths = 0;
    mutableFsp.open = (async (...args: unknown[]) => {
        const handle = (await Reflect.apply(original.open, fsp, args)) as FileHandle;
        counts.opens += 1;
        const close = handle.close.bind(handle);
        Object.defineProperty(handle, "close", {
            configurable: true,
            value: async () => {
                counts.closes += 1;
                await close();
            }
        });
        return handle;
    }) as typeof fsp.open;
    mutableFsp.lstat = ((target: unknown, ...rest: unknown[]) => {
        const swapped = changes.lstatSwap && target === changes.lstatSwap.path ? changes.lstatSwap.statsOf : target;
        return Reflect.apply(original.lstat, fsp, [swapped, ...rest]);
    }) as typeof fsp.lstat;
    mutableFsp.realpath = (async (target: unknown, ...rest: unknown[]) => {
        counts.realpaths += 1;
        if (changes.realpathSwap && target === changes.realpathSwap.path) {
            swappedPathRealpaths += 1;
            if (swappedPathRealpaths === changes.realpathSwap.call) return changes.realpathSwap.answer;
        }
        return Reflect.apply(original.realpath, fsp, [target, ...rest]);
    }) as typeof fsp.realpath;
    try {
        await body(counts);
    } finally {
        mutableFsp.open = original.open;
        mutableFsp.lstat = original.lstat;
        mutableFsp.realpath = original.realpath;
    }
}

test("openPinnedDirectory creates a missing folder only with create, and returns null only with missingIsNull", async () => {
    await withFolder(async dir => {
        const requested = path.join(dir, "parent", "folder");

        // Neither rule: the missing folder is an error, and nothing is created.
        await assert.rejects(
            () =>
                openPinnedDirectory(requested, { create: false, missingIsNull: false, allowAlias: true }, OPEN_ERRORS),
            error => (error as NodeJS.ErrnoException).code === "ENOENT"
        );
        // missingIsNull: no folder and no error.
        const missing = await openPinnedDirectory(
            requested,
            { create: false, missingIsNull: true, allowAlias: true },
            OPEN_ERRORS
        );
        assert.equal(missing, null);
        assert.equal(existsSync(path.join(dir, "parent")), false);

        // create: the folder and the missing folder above it are made, then opened and pinned.
        const pinned = await openPinnedDirectory(
            requested,
            { create: true, missingIsNull: false, allowAlias: true },
            OPEN_ERRORS
        );
        assert.ok(pinned);
        try {
            assert.equal(pinned.requestedPath, requested);
            assert.equal(pinned.canonicalPath, requested);
            assert.deepEqual(pinned.identity, identityAt(requested));
            assert.deepEqual(identityOf(await pinned.handle.stat({ bigint: true })), pinned.identity);
            await assertPinnedDirectory(pinned, CHECK_ERRORS);
        } finally {
            await pinned.handle.close();
        }
    });
});

test("openPinnedDirectory with allowAlias pins a symbolic link's real folder, and every check resolves the link again", async () => {
    await withFolder(async dir => {
        const real = path.join(dir, "real");
        const other = path.join(dir, "other");
        const alias = path.join(dir, "alias");
        mkdirSync(real);
        mkdirSync(other);
        symlinkSync(real, alias);

        const pinned = await openPinnedDirectory(
            alias,
            { create: false, missingIsNull: false, allowAlias: true },
            OPEN_ERRORS
        );
        assert.ok(pinned);
        try {
            assert.equal(pinned.requestedPath, alias);
            assert.equal(pinned.canonicalPath, real);
            await assertPinnedDirectory(pinned, CHECK_ERRORS);

            // The link now names another folder.
            unlinkSync(alias);
            symlinkSync(other, alias);
            await assert.rejects(() => assertPinnedDirectory(pinned, CHECK_ERRORS), rejectsWith(CHECK_ERRORS.changed));

            // The link names the pinned folder again.
            unlinkSync(alias);
            symlinkSync(real, alias);
            await assertPinnedDirectory(pinned, CHECK_ERRORS);

            // A symbolic link now holds the pinned folder's real path. That is reported first, although
            // it also makes the requested path resolve elsewhere.
            renameSync(real, path.join(dir, "moved"));
            symlinkSync(other, real);
            await assert.rejects(
                () => assertPinnedDirectory(pinned, CHECK_ERRORS),
                rejectsWith(CHECK_ERRORS.notDirectory)
            );
        } finally {
            await pinned.handle.close();
        }
    });
});

test("openPinnedDirectory without allowAlias refuses a path that is not already a real folder, before opening it", async () => {
    await withFolder(async dir => {
        const real = path.join(dir, "real");
        const child = path.join(real, "child");
        const alias = path.join(dir, "alias");
        const file = path.join(dir, "file");
        mkdirSync(child, { recursive: true });
        symlinkSync(real, alias);
        writeFileSync(file, "not a folder");
        const rules = {
            create: false,
            missingIsNull: false,
            allowAlias: false,
            notRealPathError: NOT_REAL_PATH
        } as const;

        await withWrappedFsp({}, async counts => {
            // The last part is a symbolic link.
            await assert.rejects(() => openPinnedDirectory(alias, rules, OPEN_ERRORS), rejectsWith(NOT_REAL_PATH));
            // A folder above the last part is a symbolic link.
            await assert.rejects(
                () => openPinnedDirectory(path.join(alias, "child"), rules, OPEN_ERRORS),
                rejectsWith(NOT_REAL_PATH)
            );
            // The path names a file.
            await assert.rejects(() => openPinnedDirectory(file, rules, OPEN_ERRORS), rejectsWith(NOT_REAL_PATH));
            assert.equal(counts.opens, 0, "nothing is opened for a refused path");
        });

        // A real folder named by its real path is accepted.
        const pinned = await openPinnedDirectory(child, rules, OPEN_ERRORS);
        assert.ok(pinned);
        assert.equal(pinned.canonicalPath, child);
        await pinned.handle.close();
    });
});

test("assertPinnedDirectory rejects a replaced folder and a symbolic link in its place, each with the caller's text", async () => {
    await withFolder(async dir => {
        const folder = path.join(dir, "folder");
        const moved = path.join(dir, "moved");
        mkdirSync(folder);

        const pinned = await openPinnedRealPath(folder, CHECK_ERRORS);
        try {
            assert.equal(pinned.requestedPath, undefined);
            assert.equal(pinned.canonicalPath, folder);
            assert.deepEqual(pinned.identity, identityAt(folder));
            await assertPinnedDirectory(pinned, CHECK_ERRORS);

            // Another folder took the name.
            renameSync(folder, moved);
            mkdirSync(folder);
            await assert.rejects(() => assertPinnedDirectory(pinned, CHECK_ERRORS), rejectsWith(CHECK_ERRORS.changed));

            // A symbolic link to the pinned folder took the name.
            rmdirSync(folder);
            symlinkSync(moved, folder);
            await assert.rejects(
                () => assertPinnedDirectory(pinned, CHECK_ERRORS),
                rejectsWith(CHECK_ERRORS.notDirectory)
            );

            // The pinned folder is back under its name.
            unlinkSync(folder);
            renameSync(moved, folder);
            await assertPinnedDirectory(pinned, CHECK_ERRORS);
        } finally {
            await pinned.handle.close();
        }
    });
});

test("a folder opened by its real path is never resolved again; one opened by a requested path always is", async () => {
    await withFolder(async dir => {
        await withWrappedFsp({}, async counts => {
            const byRealPath = await openPinnedRealPath(dir, CHECK_ERRORS);
            await assertPinnedDirectory(byRealPath, CHECK_ERRORS);
            await byRealPath.handle.close();
            assert.equal(counts.realpaths, 0);

            const byRequestedPath = await openPinnedDirectory(
                dir,
                { create: false, missingIsNull: false, allowAlias: true },
                OPEN_ERRORS
            );
            assert.ok(byRequestedPath);
            // Once to resolve it, and once more after opening it.
            assert.equal(counts.realpaths, 2);
            await assertPinnedDirectory(byRequestedPath, CHECK_ERRORS);
            await byRequestedPath.handle.close();
            // Once more for the check.
            assert.equal(counts.realpaths, 3);
        });
    });
});

test("each check made while opening uses its own text, in a fixed order, and closes the folder again", async () => {
    await withFolder(async dir => {
        const folder = path.join(dir, "folder");
        const other = path.join(dir, "other");
        const file = path.join(dir, "file");
        mkdirSync(folder);
        mkdirSync(other);
        writeFileSync(file, "not a folder");
        // By the time the open folder is compared with its path, the path holds a file, or another
        // folder; or the requested path resolves elsewhere when it is resolved again after opening.
        const holdsFile = { path: folder, statsOf: file };
        const holdsOther = { path: folder, statsOf: other };
        const resolvesElsewhere = { path: folder, call: 2, answer: other };

        const openCases: { changes: FspChanges; error: string }[] = [
            { changes: { lstatSwap: holdsFile }, error: OPEN_ERRORS.notDirectory },
            { changes: { realpathSwap: resolvesElsewhere }, error: OPEN_ERRORS.moved },
            { changes: { lstatSwap: holdsOther }, error: OPEN_ERRORS.changed },
            // The order: not a real directory, then moved, then changed.
            { changes: { lstatSwap: holdsFile, realpathSwap: resolvesElsewhere }, error: OPEN_ERRORS.notDirectory },
            { changes: { lstatSwap: holdsOther, realpathSwap: resolvesElsewhere }, error: OPEN_ERRORS.moved }
        ];
        for (const { changes, error } of openCases) {
            await withWrappedFsp(changes, async counts => {
                await assert.rejects(
                    () =>
                        openPinnedDirectory(
                            folder,
                            { create: false, missingIsNull: false, allowAlias: true },
                            OPEN_ERRORS
                        ),
                    rejectsWith(error)
                );
                assert.equal(counts.opens, 1);
                assert.equal(counts.closes, 1, "the folder is closed again");
            });
        }

        // openPinnedRealPath makes the same checks, except that nothing is resolved again.
        const realPathCases: { changes: FspChanges; error: string }[] = [
            { changes: { lstatSwap: holdsFile }, error: CHECK_ERRORS.notDirectory },
            { changes: { lstatSwap: holdsOther }, error: CHECK_ERRORS.changed }
        ];
        for (const { changes, error } of realPathCases) {
            await withWrappedFsp(changes, async counts => {
                await assert.rejects(() => openPinnedRealPath(folder, CHECK_ERRORS), rejectsWith(error));
                assert.equal(counts.opens, 1);
                assert.equal(counts.closes, 1, "the folder is closed again");
            });
        }
    });
});

// writeFileAtomically's steps, as recordWrite names them. "check folders" is the caller's
// assertDirectories, and each "stat stage" and "lstat stage" pair is one assertHandleMatchesPath.
const STEPS_WITHOUT_EXTRA_CHECKS = [
    "lstat final", // what the final name holds now
    "open stage",
    "stat stage", // the new stage: a single-link file, and empty
    "stat stage",
    "lstat stage",
    "write stage",
    "stat stage", // the stage's identity again, after the write
    "stat stage",
    "lstat stage",
    "sync stage",
    "stat stage",
    "lstat stage",
    "check folders",
    "close stage",
    "before rename .target.json.stage target.json",
    "check folders",
    "lstat stage", // the stage is still our file
    "lstat final", // the final name still holds what it held at the start
    "rename",
    "lstat final", // the final name now holds our file
    "check folders",
    "sync folder"
];
const STEPS_WITH_EXTRA_CHECKS = [
    "check folders", // extra
    "lstat final",
    "open stage",
    "stat stage",
    "stat stage",
    "lstat stage",
    "write stage",
    "stat stage",
    "stat stage",
    "lstat stage",
    "check folders", // extra
    "sync stage",
    "stat stage",
    "lstat stage",
    "check folders",
    "close stage",
    "before rename .target.json.stage target.json",
    "check folders",
    "lstat stage",
    "lstat final",
    "rename",
    "lstat final",
    "check folders",
    "sync folder",
    "lstat final", // extra
    "check folders" // extra
];

/**
 * Save "new data" as target.json in the pinned folder `dir` with writeFileAtomically, and return
 * the steps it took, in order. fsp.open, fsp.lstat and fsp.rename are wrapped while it runs.
 */
async function recordWrite(dir: string, extraChecks: boolean): Promise<string[]> {
    const steps: string[] = [];
    const target = path.join(dir, "target.json");
    const stage = path.join(dir, ".target.json.stage");
    const directory = await openPinnedRealPath(dir, CHECK_ERRORS);
    const directorySync = directory.handle.sync.bind(directory.handle);
    Object.defineProperty(directory.handle, "sync", {
        configurable: true,
        value: async () => {
            steps.push("sync folder");
            await directorySync();
        }
    });
    const mutableFsp = fsp as { open: typeof fsp.open; lstat: typeof fsp.lstat; rename: typeof fsp.rename };
    const original = { open: fsp.open, lstat: fsp.lstat, rename: fsp.rename };
    mutableFsp.open = (async (...args: unknown[]) => {
        const handle = (await Reflect.apply(original.open, fsp, args)) as FileHandle;
        steps.push(args[0] === stage ? "open stage" : `open ${String(args[0])}`);
        for (const method of ["stat", "write", "sync", "close"] as const) {
            const call = (handle[method] as (...callArgs: unknown[]) => Promise<unknown>).bind(handle);
            Object.defineProperty(handle, method, {
                configurable: true,
                value: (...callArgs: unknown[]) => {
                    steps.push(`${method} stage`);
                    return call(...callArgs);
                }
            });
        }
        return handle;
    }) as typeof fsp.open;
    mutableFsp.lstat = ((filePath: unknown, ...rest: unknown[]) => {
        steps.push(filePath === stage ? "lstat stage" : filePath === target ? "lstat final" : `lstat ${String(filePath)}`);
        return Reflect.apply(original.lstat, fsp, [filePath, ...rest]);
    }) as typeof fsp.lstat;
    mutableFsp.rename = (async (...args: unknown[]) => {
        steps.push("rename");
        return Reflect.apply(original.rename, fsp, args);
    }) as typeof fsp.rename;
    try {
        await writeFileAtomically({
            directory,
            assertDirectories: async () => {
                steps.push("check folders");
            },
            targetName: "target.json",
            stageName: ".target.json.stage",
            bytes: Buffer.from("new data"),
            errors: WRITE_ERRORS,
            extraChecks,
            beforeRename: (stagePath, targetPath) => {
                steps.push(`before rename ${path.relative(dir, stagePath)} ${path.relative(dir, targetPath)}`);
            }
        });
    } finally {
        mutableFsp.open = original.open;
        mutableFsp.lstat = original.lstat;
        mutableFsp.rename = original.rename;
        await directory.handle.close();
    }
    return steps;
}

test("writeFileAtomically takes its steps in a fixed order, and extraChecks adds four checks", async () => {
    for (const extraChecks of [false, true]) {
        await withFolder(async dir => {
            const target = path.join(dir, "target.json");
            writeFileSync(target, "old data");

            const steps = await recordWrite(dir, extraChecks);

            assert.deepEqual(steps, extraChecks ? STEPS_WITH_EXTRA_CHECKS : STEPS_WITHOUT_EXTRA_CHECKS);
            assert.equal(readFileSync(target, "utf8"), "new data");
            assert.equal(lstatSync(target).mode & 0o777, 0o600);
            assert.equal(existsSync(path.join(dir, ".target.json.stage")), false);
        });
    }
});

test("writeFileAtomically fails with the caller's text before the rename, and with WriteOutcomeUnknownError after it", async () => {
    await withFolder(async dir => {
        const target = path.join(dir, "target.json");
        writeFileSync(target, "old data");
        const directory = await openPinnedRealPath(dir, CHECK_ERRORS);
        const write = {
            directory,
            assertDirectories: () => assertPinnedDirectory(directory, CHECK_ERRORS),
            targetName: "target.json",
            bytes: Buffer.from("new data"),
            errors: WRITE_ERRORS,
            extraChecks: false
        };
        const mutableFsp = fsp as { open: typeof fsp.open };
        const originalOpen = fsp.open;
        try {
            // The new stage file says it is not empty: its first stat reports one byte.
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as FileHandle;
                const stat = handle.stat.bind(handle);
                let stats = 0;
                Object.defineProperty(handle, "stat", {
                    configurable: true,
                    value: async (options: { bigint: true }) => {
                        const result = await stat(options);
                        stats += 1;
                        if (stats === 1) result.size = 1n;
                        return result;
                    }
                });
                return handle;
            }) as typeof fsp.open;
            await assert.rejects(
                () => writeFileAtomically({ ...write, stageName: ".target.json.not-empty" }),
                rejectsWith(WRITE_ERRORS.stageNotEmpty)
            );
            mutableFsp.open = originalOpen;
            assert.equal(readFileSync(target, "utf8"), "old data");

            // The folder's fsync fails after the rename, so the new file may or may not be in place.
            Object.defineProperty(directory.handle, "sync", {
                configurable: true,
                value: async () => {
                    throw new Error("test folder fsync failed");
                }
            });
            await assert.rejects(
                () => writeFileAtomically({ ...write, stageName: ".target.json.renamed" }),
                error => error instanceof WriteOutcomeUnknownError
            );
            assert.equal(readFileSync(target, "utf8"), "new data");
            assert.equal(existsSync(path.join(dir, ".target.json.renamed")), false);
        } finally {
            mutableFsp.open = originalOpen;
            await directory.handle.close();
        }
    });
});

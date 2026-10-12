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

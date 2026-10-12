import { test } from "node:test";
import assert from "node:assert/strict";
import {
    existsSync,
    linkSync,
    lstatSync,
    mkdtempSync,
    readFileSync,
    renameSync,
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
    assertTargetUnchanged,
    identityAfterWrite,
    identityForCleanup,
    identityOf,
    removeIfOwned,
    replaceableTargetIdentity,
    type FileCheckErrors,
    type FileHandle,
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

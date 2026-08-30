import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

// FindMyKeyManager imports paths.ts, whose FIND_MY_KEYS_DIR is derived from os.homedir() at load
// time. os.homedir() honours $HOME on POSIX, so redirect HOME to a temp config dir and import the
// module AFTER, so imports write under the fake home and never touch the real ~/Library.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmykeys-home-"));
process.env.HOME = fakeHome;
const require = createRequire(import.meta.url);
const bplistModule = require("bplist-parser") as {
    parseBuffer(buffer: Buffer): unknown;
};
const nativeParseBuffer = bplistModule.parseBuffer;
let parseBufferOverride: ((buffer: Buffer) => unknown) | undefined;
bplistModule.parseBuffer = (buffer: Buffer) =>
    parseBufferOverride === undefined ? nativeParseBuffer(buffer) : parseBufferOverride(buffer);
const { FindMyKeyManager, FIND_MY_KEY_FILES } = await import("../src/findmy/FindMyKeyManager");
const { FIND_MY_KEYS_DIR } = await import("../src/findmy/paths");
const { OwnerOnlyCommitOutcomeUnknownError } = await import("../src/core/ownerOnlyFs");

const FIND_MY_MATERIAL_FILE = "findmy-material.json";
const FIND_MY_MATERIAL_PATH = path.join(FIND_MY_KEYS_DIR, FIND_MY_MATERIAL_FILE);
const MAX_IMPORTED_KEY_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FIND_MY_MATERIAL_RECORD_BYTES = 17 * 1024 * 1024;

type StoredMaterial = Record<"LocalStorage" | "FMIP" | "FMF", Buffer | null>;

function encodeMaterial(material: StoredMaterial): string {
    return JSON.stringify({
        version: 1,
        LocalStorage: material.LocalStorage?.toString("base64") ?? null,
        FMIP: material.FMIP?.toString("base64") ?? null,
        FMF: material.FMF?.toString("base64") ?? null
    });
}

function writeMaterial(contents: string, mode = 0o600): void {
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(FIND_MY_MATERIAL_PATH, contents, { mode });
    fs.chmodSync(FIND_MY_MATERIAL_PATH, mode);
}

function readMaterial(): StoredMaterial {
    const parsed = JSON.parse(fs.readFileSync(FIND_MY_MATERIAL_PATH, "utf8")) as Record<string, unknown>;
    return {
        LocalStorage: typeof parsed.LocalStorage === "string" ? Buffer.from(parsed.LocalStorage, "base64") : null,
        FMIP: typeof parsed.FMIP === "string" ? Buffer.from(parsed.FMIP, "base64") : null,
        FMF: typeof parsed.FMF === "string" ? Buffer.from(parsed.FMF, "base64") : null
    };
}

/** Mint a real binary plist (as findmy-key-extractor writes) via plutil. */
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-plist-"));
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** A DataManager bplist wrapping a 32-byte symmetric key at symmetricKey.key.data. */
function dataManagerBplist(key: Buffer): Buffer {
    return binaryPlist(
        `<key>symmetricKey</key><dict><key>key</key><dict><key>data</key>` +
            `<data>${key.toString("base64")}</data></dict></dict>`
    );
}

/** Build a findmy-key-extractor-style source dir. Pass null to omit a file. */
function makeSourceDir(opts: {
    localStorage?: Buffer | null;
    fmip?: Buffer | null;
    fmf?: Buffer | null;
}): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-src-"));
    if (opts.localStorage !== null) {
        fs.writeFileSync(path.join(dir, FIND_MY_KEY_FILES.LocalStorage), opts.localStorage ?? crypto.randomBytes(32));
    }
    if (opts.fmip !== null) {
        fs.writeFileSync(path.join(dir, FIND_MY_KEY_FILES.FMIP), opts.fmip ?? dataManagerBplist(crypto.randomBytes(32)));
    }
    if (opts.fmf !== null) {
        fs.writeFileSync(path.join(dir, FIND_MY_KEY_FILES.FMF), opts.fmf ?? dataManagerBplist(crypto.randomBytes(32)));
    }
    return dir;
}

/** Reset shared state between tests: wipe the (fake) config keys dir and the in-memory cache. */
function reset(): void {
    fs.rmSync(FIND_MY_KEYS_DIR, { recursive: true, force: true });
    FindMyKeyManager.clearCache();
}

test("FIND_MY_KEYS_DIR is redirected under the fake HOME (never the real config dir)", () => {
    assert.ok(
        FIND_MY_KEYS_DIR.startsWith(fakeHome),
        `expected keys dir under ${fakeHome}, got ${FIND_MY_KEYS_DIR}`
    );
});

test("importFromDir: imports all three valid keys and reports them present+valid", async () => {
    reset();
    const lsKey = crypto.randomBytes(32);
    const fmipKey = crypto.randomBytes(32);
    const fmfKey = crypto.randomBytes(32);
    const fmipContents = dataManagerBplist(fmipKey);
    const fmfContents = dataManagerBplist(fmfKey);
    const src = makeSourceDir({
        localStorage: lsKey,
        fmip: fmipContents,
        fmf: fmfContents
    });

    const result = await FindMyKeyManager.importFromDir(src);
    assert.deepEqual(result, { LocalStorage: "imported", FMIP: "imported", FMF: "imported" });

    assert.deepEqual(readMaterial(), {
        LocalStorage: lsKey,
        FMIP: fmipContents,
        FMF: fmfContents
    });
    for (const type of ["LocalStorage", "FMIP", "FMF"] as const) {
        assert.equal(
            fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES[type])),
            false,
            `${type} legacy file is not dual-written`
        );
    }

    // Loaded key bytes round-trip to the originals.
    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(lsKey));
    assert.ok((await FindMyKeyManager.loadCacheKey("FMIP"))!.equals(fmipKey));
    assert.ok((await FindMyKeyManager.loadCacheKey("FMF"))!.equals(fmfKey));

    const status = await FindMyKeyManager.getStatus();
    assert.deepEqual(status, {
        LocalStorage: { present: true, valid: true },
        FMIP: { present: true, valid: true },
        FMF: { present: true, valid: true }
    });
});

test("importFromDir: the material record is written owner-only 0600 (audit-S8)", async () => {
    reset();
    const src = makeSourceDir({});
    await FindMyKeyManager.importFromDir(src);

    const mode = fs.statSync(FIND_MY_MATERIAL_PATH).mode & 0o777;
    assert.equal(mode, 0o600, `material record must be 0600, got 0${mode.toString(8)}`);
    assert.equal(fs.statSync(FIND_MY_KEYS_DIR).mode & 0o777, 0o700, "keys dir must be exactly 0700");
});

test("absent material record reads legacy files without migrating or deleting them", async () => {
    reset();
    const localStorage = crypto.randomBytes(32);
    const fmip = dataManagerBplist(crypto.randomBytes(32));
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), localStorage, { mode: 0o644 });
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP), fmip, { mode: 0o644 });
    fs.chmodSync(FIND_MY_KEYS_DIR, 0o755);
    fs.chmodSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), 0o644);
    fs.chmodSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP), 0o644);

    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(localStorage));
    assert.ok(await FindMyKeyManager.loadCacheKey("FMIP"));
    assert.equal(fs.existsSync(FIND_MY_MATERIAL_PATH), false, "ordinary reads do not migrate legacy files");
    assert.equal(fs.statSync(FIND_MY_KEYS_DIR).mode & 0o777, 0o700);
    assert.equal(
        fs.statSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)).mode & 0o777,
        0o600
    );
    assert.equal(fs.statSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP)).mode & 0o777, 0o600);
});

test("an exact material record is authoritative over stale legacy files", async () => {
    reset();
    const recordLocalStorage = crypto.randomBytes(32);
    const recordFmipKey = crypto.randomBytes(32);
    const legacyLocalStorage = crypto.randomBytes(32);
    writeMaterial(encodeMaterial({
        LocalStorage: recordLocalStorage,
        FMIP: dataManagerBplist(recordFmipKey),
        FMF: null
    }));
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), legacyLocalStorage, { mode: 0o600 });
    fs.writeFileSync(
        path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMF),
        dataManagerBplist(crypto.randomBytes(32)),
        { mode: 0o600 }
    );

    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(recordLocalStorage));
    assert.ok((await FindMyKeyManager.loadCacheKey("FMIP"))!.equals(recordFmipKey));
    assert.equal(await FindMyKeyManager.loadCacheKey("FMF"), null, "record null does not fall back to stale FMF");
    assert.deepEqual(await FindMyKeyManager.getStatus(), {
        LocalStorage: { present: true, valid: true },
        FMIP: { present: true, valid: true },
        FMF: { present: false, valid: false }
    });
});

test("a valid material record does not inspect hostile stale legacy names", async () => {
    reset();
    const recordKey = crypto.randomBytes(32);
    writeMaterial(encodeMaterial({ LocalStorage: recordKey, FMIP: null, FMF: null }));
    const foreignPath = path.join(fakeHome, "record-precedence-legacy.canary");
    const foreignContents = "STALE_LEGACY_CANARY";
    fs.writeFileSync(foreignPath, foreignContents, { mode: 0o644 });
    fs.symlinkSync(foreignPath, path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP));

    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(recordKey));
    assert.deepEqual((await FindMyKeyManager.getStatus()).FMIP, { present: false, valid: false });
    assert.equal(fs.readFileSync(foreignPath, "utf8"), foreignContents);
    assert.equal(fs.statSync(foreignPath).mode & 0o777, 0o644);
    fs.rmSync(foreignPath, { force: true });
    reset();
});

test("canonical empty base64 is present but domain-invalid", async () => {
    reset();
    writeMaterial(encodeMaterial({ LocalStorage: Buffer.alloc(0), FMIP: null, FMF: null }));
    assert.equal(FindMyKeyManager.loadLocalStorageKey(), null);
    assert.deepEqual((await FindMyKeyManager.getStatus()).LocalStorage, { present: true, valid: false });
});

test("present malformed or noncanonical material records fail closed without legacy fallback", async () => {
    const legacyKey = crypto.randomBytes(32);
    const invalidRecords = [
        "not json",
        JSON.stringify({ version: 2, LocalStorage: null, FMIP: null, FMF: null }),
        JSON.stringify({ version: 1, LocalStorage: null, FMIP: null }),
        JSON.stringify({ version: 1, LocalStorage: null, FMIP: null, FMF: null, extra: null }),
        JSON.stringify({ version: 1, LocalStorage: 7, FMIP: null, FMF: null }),
        JSON.stringify({ version: 1, LocalStorage: "YQ", FMIP: null, FMF: null }),
        JSON.stringify({ version: 1, LocalStorage: "YQ==\n", FMIP: null, FMF: null }),
        JSON.stringify({ version: 1, LocalStorage: "****", FMIP: null, FMF: null })
    ];

    for (const invalidRecord of invalidRecords) {
        reset();
        fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), legacyKey, { mode: 0o600 });
        writeMaterial(invalidRecord);

        assert.throws(() => FindMyKeyManager.loadLocalStorageKey(), /Find My material/i);
        await assert.rejects(() => FindMyKeyManager.getStatus(), /Find My material/i);
        assert.ok(
            fs.readFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)).equals(legacyKey),
            "failed record parsing does not touch the legacy file"
        );
    }
    reset();
});

test("material record bounds accept the inclusive value limit and reject one-over", async () => {
    reset();
    const exactLimitValue = Buffer.alloc(MAX_IMPORTED_KEY_FILE_BYTES).toString("base64");
    writeMaterial(JSON.stringify({ version: 1, LocalStorage: exactLimitValue, FMIP: null, FMF: null }));
    assert.equal(FindMyKeyManager.loadLocalStorageKey(), null, "the inclusive byte limit parses before key validation");
    assert.deepEqual((await FindMyKeyManager.getStatus()).LocalStorage, { present: true, valid: false });

    reset();
    const oversizedValue = Buffer.alloc(MAX_IMPORTED_KEY_FILE_BYTES + 1).toString("base64");
    writeMaterial(JSON.stringify({ version: 1, LocalStorage: oversizedValue, FMIP: null, FMF: null }));
    assert.throws(() => FindMyKeyManager.loadLocalStorageKey(), /Find My material/i);

    reset();
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(FIND_MY_MATERIAL_PATH, Buffer.alloc(0), { mode: 0o600 });
    fs.truncateSync(FIND_MY_MATERIAL_PATH, MAX_FIND_MY_MATERIAL_RECORD_BYTES + 1);
    assert.throws(() => FindMyKeyManager.loadLocalStorageKey(), /too large/i);
    reset();
});

test("material record owner-only metadata is repaired, while link substitutions fail closed", async () => {
    reset();
    const key = crypto.randomBytes(32);
    writeMaterial(encodeMaterial({ LocalStorage: key, FMIP: null, FMF: null }), 0o644);
    fs.chmodSync(FIND_MY_KEYS_DIR, 0o755);
    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(key));
    assert.equal(fs.statSync(FIND_MY_MATERIAL_PATH).mode & 0o777, 0o600);
    assert.equal(fs.statSync(FIND_MY_KEYS_DIR).mode & 0o777, 0o700);

    for (const linkKind of ["symlink", "hardlink"] as const) {
        reset();
        fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
        const foreignPath = path.join(fakeHome, `material-${linkKind}.canary`);
        const foreignContents = encodeMaterial({ LocalStorage: key, FMIP: null, FMF: null });
        fs.writeFileSync(foreignPath, foreignContents, { mode: 0o644 });
        if (linkKind === "symlink") fs.symlinkSync(foreignPath, FIND_MY_MATERIAL_PATH);
        else fs.linkSync(foreignPath, FIND_MY_MATERIAL_PATH);

        FindMyKeyManager.clearCache();
        await assert.rejects(() => FindMyKeyManager.getStatus());
        assert.equal(fs.readFileSync(foreignPath, "utf8"), foreignContents);
        assert.equal(fs.statSync(foreignPath).mode & 0o777, 0o644);
        fs.rmSync(foreignPath, { force: true });
    }
    reset();
});

test("stored-key symlink and hardlink substitutions are rejected without touching foreign files", async () => {
    for (const linkKind of ["symlink", "hardlink"] as const) {
        for (const type of ["LocalStorage", "FMIP", "FMF"] as const) {
            reset();
            fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
            const canaryPath = path.join(fakeHome, `${linkKind}-${type}-foreign.canary`);
            const contents = `DO_NOT_TOUCH_${linkKind}_${type}`;
            fs.writeFileSync(canaryPath, contents, { mode: 0o644 });
            fs.chmodSync(canaryPath, 0o644);
            const destination = path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES[type]);
            if (linkKind === "symlink") fs.symlinkSync(canaryPath, destination);
            else fs.linkSync(canaryPath, destination);

            FindMyKeyManager.clearCache();
            await assert.rejects(
                () => FindMyKeyManager.getStatus(),
                `${linkKind} substitution at ${type} must fail closed`
            );
            assert.equal(fs.readFileSync(canaryPath, "utf8"), contents);
            assert.equal(fs.statSync(canaryPath).mode & 0o777, 0o644, "foreign inode was not chmodded");
            fs.rmSync(canaryPath, { force: true });
        }
    }
    reset();
});

test("import preflights every destination before replacing an earlier valid key", async () => {
    for (const linkKind of ["symlink", "hardlink"] as const) {
        reset();
        fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
        const originalLocalStorage = crypto.randomBytes(32);
        const localStoragePath = path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage);
        fs.writeFileSync(localStoragePath, originalLocalStorage, { mode: 0o600 });

        const foreignPath = path.join(fakeHome, `${linkKind}-import-preflight.canary`);
        fs.writeFileSync(foreignPath, "FOREIGN_FINDMY_KEY_CANARY", { mode: 0o644 });
        fs.chmodSync(foreignPath, 0o644);
        const attackedPath = path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMF);
        if (linkKind === "symlink") fs.symlinkSync(foreignPath, attackedPath);
        else fs.linkSync(foreignPath, attackedPath);

        const source = makeSourceDir({});
        await assert.rejects(() => FindMyKeyManager.importFromDir(source));
        assert.ok(fs.readFileSync(localStoragePath).equals(originalLocalStorage), "the first key was not replaced");
        assert.equal(fs.readFileSync(foreignPath, "utf8"), "FOREIGN_FINDMY_KEY_CANARY");
        assert.equal(fs.statSync(foreignPath).mode & 0o777, 0o644);
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(foreignPath, { force: true });
    }
    reset();
});

test("one record commit prevents the old per-file partial-update failure", async () => {
    reset();
    const originalLocalStorage = crypto.randomBytes(32);
    const originalFmip = dataManagerBplist(crypto.randomBytes(32));
    const replacementLocalStorage = crypto.randomBytes(32);
    const replacementFmip = dataManagerBplist(crypto.randomBytes(32));
    const initialSource = makeSourceDir({
        localStorage: originalLocalStorage,
        fmip: originalFmip,
        fmf: null
    });
    const replacementSource = makeSourceDir({
        localStorage: replacementLocalStorage,
        fmip: replacementFmip,
        fmf: null
    });
    const originalRenameSync = fs.renameSync;
    let materialRenames = 0;
    try {
        await FindMyKeyManager.importFromDir(initialSource);
        fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
            if (path.basename(String(newPath)) === FIND_MY_MATERIAL_FILE) materialRenames++;
            return originalRenameSync(oldPath, newPath);
        }) as typeof fs.renameSync;

        await FindMyKeyManager.importFromDir(replacementSource);
        assert.equal(materialRenames, 1, "all replacements share one atomic rename boundary");
        assert.deepEqual(readMaterial(), {
            LocalStorage: replacementLocalStorage,
            FMIP: replacementFmip,
            FMF: null
        });
        for (const type of ["LocalStorage", "FMIP", "FMF"] as const) {
            assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES[type])), false);
        }
    } finally {
        fs.renameSync = originalRenameSync;
        fs.rmSync(initialSource, { recursive: true, force: true });
        fs.rmSync(replacementSource, { recursive: true, force: true });
        reset();
    }
});

test("ambiguous material commits clear cached bytes for both pre- and post-rename outcomes", async () => {
    for (const outcome of ["old", "new"] as const) {
        reset();
        const originalLocalStorage = crypto.randomBytes(32);
        const replacementLocalStorage = crypto.randomBytes(32);
        const initialSource = makeSourceDir({ localStorage: originalLocalStorage, fmip: null, fmf: null });
        const replacementSource = makeSourceDir({
            localStorage: replacementLocalStorage,
            fmip: dataManagerBplist(crypto.randomBytes(32)),
            fmf: null
        });
        const originalRenameSync = fs.renameSync;
        const privateFailure = `private ${outcome} commit canary`;
        try {
            await FindMyKeyManager.importFromDir(initialSource);
            assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(originalLocalStorage));

            fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
                if (path.basename(String(newPath)) !== FIND_MY_MATERIAL_FILE) {
                    return originalRenameSync(oldPath, newPath);
                }
                if (outcome === "new") originalRenameSync(oldPath, newPath);
                throw Object.assign(new Error(privateFailure), { code: "EIO" });
            }) as typeof fs.renameSync;

            await assert.rejects(
                () => FindMyKeyManager.importFromDir(replacementSource),
                error => {
                    assert.ok(error instanceof OwnerOnlyCommitOutcomeUnknownError);
                    assert.equal(error.message, "Owner-only file commit outcome could not be confirmed.");
                    assert.equal(error.message.includes(privateFailure), false);
                    return true;
                }
            );
            const expected = outcome === "new" ? replacementLocalStorage : originalLocalStorage;
            assert.ok(
                FindMyKeyManager.loadLocalStorageKey()!.equals(expected),
                "the cache is repopulated from whichever complete record won"
            );
        } finally {
            fs.renameSync = originalRenameSync;
            fs.rmSync(initialSource, { recursive: true, force: true });
            fs.rmSync(replacementSource, { recursive: true, force: true });
            reset();
        }
    }
});

test("partial imports merge valid replacements into one complete record snapshot", async () => {
    reset();
    const legacyLocalStorage = crypto.randomBytes(32);
    const legacyFmip = dataManagerBplist(crypto.randomBytes(32));
    const importedFmf = dataManagerBplist(crypto.randomBytes(32));
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), legacyLocalStorage, { mode: 0o600 });
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP), legacyFmip, { mode: 0o600 });

    const source = makeSourceDir({ localStorage: null, fmip: crypto.randomBytes(12), fmf: importedFmf });
    const result = await FindMyKeyManager.importFromDir(source);
    assert.deepEqual(result, { LocalStorage: "missing", FMIP: "invalid", FMF: "imported" });
    assert.deepEqual(readMaterial(), {
        LocalStorage: legacyLocalStorage,
        FMIP: legacyFmip,
        FMF: importedFmf
    });
    assert.ok(fs.readFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)).equals(legacyLocalStorage));
    assert.ok(fs.readFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP)).equals(legacyFmip));
});

test("an import with no valid source is a record-level no-op", async () => {
    reset();
    const source = makeSourceDir({ localStorage: null, fmip: crypto.randomBytes(12), fmf: null });
    const originalRenameSync = fs.renameSync;
    let renames = 0;
    try {
        fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
            renames++;
            return originalRenameSync(oldPath, newPath);
        }) as typeof fs.renameSync;
        assert.deepEqual(await FindMyKeyManager.importFromDir(source), {
            LocalStorage: "missing",
            FMIP: "invalid",
            FMF: "missing"
        });
        assert.equal(renames, 0);
        assert.equal(fs.existsSync(FIND_MY_MATERIAL_PATH), false);
    } finally {
        fs.renameSync = originalRenameSync;
        fs.rmSync(source, { recursive: true, force: true });
        reset();
    }
});

test("a stored-key directory symlink is rejected without touching its target", async () => {
    reset();
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), "fmk-foreign-dir-"));
    const canary = path.join(foreign, "foreign.canary");
    const source = makeSourceDir({});
    try {
        fs.writeFileSync(canary, "FOREIGN_DIRECTORY_CANARY", { mode: 0o644 });
        fs.mkdirSync(path.dirname(FIND_MY_KEYS_DIR), { recursive: true });
        fs.symlinkSync(foreign, FIND_MY_KEYS_DIR);

        await assert.rejects(() => FindMyKeyManager.importFromDir(source));
        assert.equal(fs.readFileSync(canary, "utf8"), "FOREIGN_DIRECTORY_CANARY");
        assert.equal(fs.statSync(canary).mode & 0o777, 0o644);
    } finally {
        reset();
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(foreign, { recursive: true, force: true });
    }
});

test("a directory inode swap during import is rejected without writing into the replacement", async () => {
    reset();
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    const parked = `${FIND_MY_KEYS_DIR}.parked`;
    const source = makeSourceDir({});
    const replacementCanary = "REPLACEMENT_DIRECTORY_CANARY";
    try {
        const importing = FindMyKeyManager.importFromDir(source);
        // importFromDir yields while validating the first buffer. Replace the prepared directory
        // before its atomic writes resume; the pinned directory identity must reject this.
        fs.renameSync(FIND_MY_KEYS_DIR, parked);
        fs.mkdirSync(FIND_MY_KEYS_DIR, { mode: 0o700 });
        fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, "replacement.canary"), replacementCanary, { mode: 0o644 });

        await assert.rejects(importing);
        assert.equal(
            fs.readFileSync(path.join(FIND_MY_KEYS_DIR, "replacement.canary"), "utf8"),
            replacementCanary
        );
        assert.deepEqual(fs.readdirSync(parked), [], "no validated key was written through the stale path");
    } finally {
        reset();
        fs.rmSync(parked, { recursive: true, force: true });
        fs.rmSync(source, { recursive: true, force: true });
    }
});

test("import sources must be bounded regular single-link files", async () => {
    for (const linkKind of ["symlink", "hardlink"] as const) {
        reset();
        const source = makeSourceDir({ localStorage: null, fmip: null, fmf: null });
        const foreign = path.join(fakeHome, `${linkKind}-source.canary`);
        fs.writeFileSync(foreign, crypto.randomBytes(32));
        const sourcePath = path.join(source, FIND_MY_KEY_FILES.LocalStorage);
        if (linkKind === "symlink") fs.symlinkSync(foreign, sourcePath);
        else fs.linkSync(foreign, sourcePath);

        await assert.rejects(() => FindMyKeyManager.importFromDir(source));
        assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)), false);
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(foreign, { force: true });
    }

    reset();
    const oversizedSource = makeSourceDir({ localStorage: null, fmip: null, fmf: null });
    fs.writeFileSync(path.join(oversizedSource, FIND_MY_KEY_FILES.LocalStorage), Buffer.alloc(4 * 1024 * 1024 + 1));
    await assert.rejects(() => FindMyKeyManager.importFromDir(oversizedSource), /too large/);
    assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)), false);
    fs.rmSync(oversizedSource, { recursive: true, force: true });
    reset();
});

test("an import source that grows after fstat is still read only to the hard byte limit", async () => {
    reset();
    const limit = 4 * 1024 * 1024;
    const source = makeSourceDir({ localStorage: crypto.randomBytes(32), fmip: null, fmf: null });
    const sourcePath = path.join(source, FIND_MY_KEY_FILES.LocalStorage);
    const sourceIdentity = fs.lstatSync(sourcePath, { bigint: true });
    const originalFstatSync = fs.fstatSync;
    const originalReadSync = fs.readSync;
    let sourceFd: number | undefined;
    let grewAfterFstat = false;
    let requestedBytes = 0;
    try {
        fs.fstatSync = ((fd: number, options: { bigint: true }) => {
            const stats = originalFstatSync(fd, options);
            if (!grewAfterFstat && stats.dev === sourceIdentity.dev && stats.ino === sourceIdentity.ino) {
                sourceFd = fd;
                grewAfterFstat = true;
                fs.truncateSync(sourcePath, limit + 128);
            }
            return stats;
        }) as typeof fs.fstatSync;
        fs.readSync = ((
            fd: number,
            buffer: NodeJS.ArrayBufferView,
            offset: number,
            length: number,
            position: number | null
        ) => {
            if (fd === sourceFd) requestedBytes += length;
            return originalReadSync(fd, buffer, offset, length, position);
        }) as typeof fs.readSync;

        await assert.rejects(() => FindMyKeyManager.importFromDir(source), /too large/);
        assert.equal(grewAfterFstat, true, "the source grew after its verified fstat snapshot");
        assert.equal(requestedBytes, limit + 1, "only the limit plus one proof byte was requested");
        assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)), false);
    } finally {
        fs.fstatSync = originalFstatSync;
        fs.readSync = originalReadSync;
        fs.rmSync(source, { recursive: true, force: true });
        reset();
    }
});

test("stored key reads reject oversized files through the bounded descriptor path", async () => {
    reset();
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    const storedPath = path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage);
    fs.writeFileSync(storedPath, Buffer.alloc(0), { mode: 0o600 });
    fs.truncateSync(storedPath, 4 * 1024 * 1024 + 1);

    assert.throws(() => FindMyKeyManager.loadLocalStorageKey(), /too large/);
    await assert.rejects(() => FindMyKeyManager.getStatus(), /too large/);
    reset();
});

test("importFromDir: a wrong-length LocalStorage key is rejected as invalid and not copied", async () => {
    reset();
    const src = makeSourceDir({ localStorage: crypto.randomBytes(31) });
    const result = await FindMyKeyManager.importFromDir(src);
    assert.equal(result.LocalStorage, "invalid");
    assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage)), false);
});

test("importFromDir: a DataManager bplist without a symmetric key is rejected as invalid", async () => {
    reset();
    const badFmip = binaryPlist(`<key>notASymmetricKey</key><string>nope</string>`);
    const shortKey = binaryPlist(
        `<key>symmetricKey</key><dict><key>key</key><dict><key>data</key>` +
            `<data>${crypto.randomBytes(16).toString("base64")}</data></dict></dict>`
    );
    const result = await FindMyKeyManager.importFromDir(makeSourceDir({ fmip: badFmip, fmf: shortKey }));
    assert.equal(result.FMIP, "invalid");
    assert.equal(result.FMF, "invalid");
    assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP)), false);
});

test("importFromDir: a corrupt (non-plist) FMIP file is rejected as invalid (parse throws)", async () => {
    reset();
    // Random bytes are neither a binary plist (no "bplist" magic) nor valid XML, so
    // parsePlistFile throws inside isValidKeyFile's try/catch -> must be reported "invalid".
    const corrupt = crypto.randomBytes(40);
    const result = await FindMyKeyManager.importFromDir(makeSourceDir({ fmip: corrupt, fmf: null, localStorage: null }));
    assert.equal(result.FMIP, "invalid");
    assert.equal(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP)), false);
});

test("loadCacheKey: a corrupt (non-plist) file in the config dir returns null (parse throws)", async () => {
    reset();
    // A corrupt file sitting directly in the keys dir must make loadCacheKey swallow the parse
    // throw and return null (loadCacheKey catch), and getStatus must report present-but-invalid.
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP), crypto.randomBytes(40));

    assert.equal(await FindMyKeyManager.loadCacheKey("FMIP"), null);

    const status = await FindMyKeyManager.getStatus();
    assert.deepEqual(status.FMIP, { present: true, valid: false }, "corrupt FMIP is present but invalid");
});

test("importFromDir: absent source files are reported missing (per key)", async () => {
    reset();
    const src = makeSourceDir({ localStorage: crypto.randomBytes(32), fmip: null, fmf: null });
    const result = await FindMyKeyManager.importFromDir(src);
    assert.deepEqual(result, { LocalStorage: "imported", FMIP: "missing", FMF: "missing" });
});

test("getStatus: reflects exactly what is on disk (LocalStorage present but invalid)", async () => {
    reset();
    // With no material record, legacy files remain the authoritative read-only compatibility path.
    fs.mkdirSync(FIND_MY_KEYS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), crypto.randomBytes(10), {
        mode: 0o600
    });
    fs.writeFileSync(
        path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.FMIP),
        dataManagerBplist(crypto.randomBytes(32)),
        { mode: 0o600 }
    );
    FindMyKeyManager.clearCache();

    const status = await FindMyKeyManager.getStatus();
    assert.deepEqual(status.LocalStorage, { present: true, valid: false }, "present but wrong length");
    assert.deepEqual(status.FMIP, { present: true, valid: true });
    assert.deepEqual(status.FMF, { present: false, valid: false });
});

test("loadCacheKey / loadLocalStorageKey: null when nothing has been imported", async () => {
    reset();
    assert.equal(FindMyKeyManager.loadLocalStorageKey(), null);
    assert.equal(await FindMyKeyManager.loadCacheKey("FMIP"), null);
    assert.equal(await FindMyKeyManager.loadCacheKey("FMF"), null);
    const status = await FindMyKeyManager.getStatus();
    assert.deepEqual(status, {
        LocalStorage: { present: false, valid: false },
        FMIP: { present: false, valid: false },
        FMF: { present: false, valid: false }
    });
});

test("clearCache: a re-import replaces the previously cached key", async () => {
    reset();
    const firstKey = crypto.randomBytes(32);
    await FindMyKeyManager.importFromDir(makeSourceDir({ localStorage: firstKey, fmip: null, fmf: null }));
    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(firstKey));

    const secondKey = crypto.randomBytes(32);
    await FindMyKeyManager.importFromDir(makeSourceDir({ localStorage: secondKey, fmip: null, fmf: null }));
    assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(secondKey), "cache cleared on re-import");
});

test("an old in-flight plist parse cannot repopulate cache after an atomic import", { concurrency: false }, async () => {
    reset();
    const oldKey = crypto.randomBytes(32);
    const newKey = crypto.randomBytes(32);
    const oldContents = dataManagerBplist(oldKey);
    const initialSource = makeSourceDir({ localStorage: null, fmip: oldContents, fmf: null });
    const replacementSource = makeSourceDir({
        localStorage: null,
        fmip: dataManagerBplist(newKey),
        fmf: null
    });
    let releaseOldParse: (() => void) | undefined;
    let markOldParseStarted: (() => void) | undefined;
    const oldParseStarted = new Promise<void>(resolve => {
        markOldParseStarted = resolve;
    });
    const oldParseGate = new Promise<void>(resolve => {
        releaseOldParse = resolve;
    });
    try {
        await FindMyKeyManager.importFromDir(initialSource);
        FindMyKeyManager.clearCache();
        parseBufferOverride = (buffer: Buffer) => {
            if (!buffer.equals(oldContents)) return nativeParseBuffer(buffer);
            markOldParseStarted?.();
            return oldParseGate.then(() => nativeParseBuffer(buffer));
        };

        const staleLoad = FindMyKeyManager.loadCacheKey("FMIP");
        await oldParseStarted;
        await FindMyKeyManager.importFromDir(replacementSource);
        releaseOldParse?.();

        assert.equal(await staleLoad, null, "a parse admitted by the old cache generation fails closed");
        assert.ok((await FindMyKeyManager.loadCacheKey("FMIP"))!.equals(newKey));
    } finally {
        releaseOldParse?.();
        parseBufferOverride = undefined;
        fs.rmSync(initialSource, { recursive: true, force: true });
        fs.rmSync(replacementSource, { recursive: true, force: true });
        reset();
    }
});

test("cache hits intentionally keep trusted bytes until the cache is explicitly cleared", async () => {
    reset();
    const key = crypto.randomBytes(32);
    const source = makeSourceDir({ localStorage: key, fmip: null, fmf: null });
    try {
        await FindMyKeyManager.importFromDir(source);
        assert.ok(FindMyKeyManager.loadLocalStorageKey()!.equals(key), "the verified disk key is cached");
        fs.unlinkSync(FIND_MY_MATERIAL_PATH);

        assert.ok(
            FindMyKeyManager.loadLocalStorageKey()!.equals(key),
            "a cache hit uses the already-trusted bytes without reopening disk"
        );
        assert.deepEqual((await FindMyKeyManager.getStatus()).LocalStorage, { present: false, valid: false });

        FindMyKeyManager.clearCache();
        assert.equal(FindMyKeyManager.loadLocalStorageKey(), null, "clearing the cache makes disk authoritative again");
    } finally {
        fs.rmSync(source, { recursive: true, force: true });
        reset();
    }
});

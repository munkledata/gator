import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

// FindMyKeyManager imports paths.ts, whose FIND_MY_KEYS_DIR is derived from os.homedir() at load
// time. os.homedir() honours $HOME on POSIX, so redirect HOME to a temp config dir and import the
// module AFTER, so imports write under the fake home and never touch the real ~/Library.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmykeys-home-"));
process.env.HOME = fakeHome;
const { FindMyKeyManager, FIND_MY_KEY_FILES } = await import("../src/findmy/FindMyKeyManager");
const { FIND_MY_KEYS_DIR } = await import("../src/findmy/paths");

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
    const src = makeSourceDir({
        localStorage: lsKey,
        fmip: dataManagerBplist(fmipKey),
        fmf: dataManagerBplist(fmfKey)
    });

    const result = await FindMyKeyManager.importFromDir(src);
    assert.deepEqual(result, { LocalStorage: "imported", FMIP: "imported", FMF: "imported" });

    // Files landed in the config dir.
    for (const type of ["LocalStorage", "FMIP", "FMF"] as const) {
        assert.ok(fs.existsSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES[type])), `${type} copied`);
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

test("importFromDir: imported keys are written owner-only 0600 (audit-S8)", async () => {
    reset();
    const src = makeSourceDir({});
    await FindMyKeyManager.importFromDir(src);

    for (const type of ["LocalStorage", "FMIP", "FMF"] as const) {
        const mode = fs.statSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES[type])).mode & 0o777;
        assert.equal(mode, 0o600, `${type} key must be 0600, got 0${mode.toString(8)}`);
    }
    // The keys dir itself must not be group/other accessible.
    assert.equal(fs.statSync(FIND_MY_KEYS_DIR).mode & 0o077, 0, "keys dir must not grant group/other access");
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
    // Import only a valid FMIP; place a corrupt LocalStorage key directly in the config dir.
    await FindMyKeyManager.importFromDir(makeSourceDir({ localStorage: null, fmf: null }));
    fs.writeFileSync(path.join(FIND_MY_KEYS_DIR, FIND_MY_KEY_FILES.LocalStorage), crypto.randomBytes(10));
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

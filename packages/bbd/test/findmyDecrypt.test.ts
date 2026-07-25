import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { parsePlistBuffer, parsePlistFile, extractSymmetricKey } from "../src/findmy/decrypt/plistUtils";
import { decryptChaCha20Poly1305, decryptCacheBuffer } from "../src/findmy/decrypt/cache";
import { decryptLocalStorageDb } from "../src/findmy/decrypt/localStorage";
import { isMinSonoma14_4 } from "../src/findmy/macosVersion";

// paths.ts and fmfReader.ts derive their locations from os.homedir() at module-load time, and
// os.homedir() honours $HOME on POSIX. Point HOME at a throwaway dir and import them AFTER, so the
// derived paths land under a fake home and the fmf round-trip never touches the real ~/Library.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-findmy-home-"));
process.env.HOME = fakeHome;
const paths = await import("../src/findmy/paths");
const { readFmfContacts } = await import("../src/findmy/decrypt/fmfReader");
// localStorageReader statically imports paths, so it must load after HOME is faked too.
const { readFriendLocations, dumpLocalStorageSchema } = await import("../src/findmy/decrypt/localStorageReader");

const requireCjs = createRequire(import.meta.url);

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Mint a real binary plist from a <dict> inner-XML body via /usr/bin/plutil (as chat.db data is). */
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fmd-plist-"));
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

/** An XML plist buffer (the non-binary branch of parsePlistBuffer). */
function xmlPlist(dictInnerXml: string): Buffer {
    return Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>` +
            `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
            `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`,
        "utf8"
    );
}

/** Seal `plaintext` exactly as a real Find My `.data` blob: [12-byte nonce][ciphertext+tag]. */
async function sealChaCha(key: Buffer, nonce: Buffer, plaintext: Buffer): Promise<Buffer> {
    const { chacha20poly1305 } = await import("@noble/ciphers/chacha");
    const ct = chacha20poly1305(new Uint8Array(key), new Uint8Array(nonce)).encrypt(new Uint8Array(plaintext));
    return Buffer.concat([nonce, Buffer.from(ct)]);
}

/** Wrap a sealed blob in the plist envelope Apple writes to disk (`encryptedData` <data>). */
function cacheFileFromSealed(sealed: Buffer): Buffer {
    return binaryPlist(`<key>encryptedData</key><data>${sealed.toString("base64")}</data>`);
}

const LS_PAGE = 4096;
const LS_RESERVED_OFF = 4084;
const LS_RESERVED_LEN = 12;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "binary");

/**
 * Inverse of localStorage.ts `decryptPage`: produce the on-disk ciphertext for one page. Because the
 * codec is a keystream XOR, encryption and decryption share the same keystream; bytes 4084-4095
 * (reserved / IV material) and, on page 0, bytes 16-23 are stored in plaintext.
 */
function encryptLsPage(key: Buffer, plaintextPage: Buffer, pageIndex: number): Buffer {
    const reserved = plaintextPage.subarray(LS_RESERVED_OFF, LS_RESERVED_OFF + LS_RESERVED_LEN);
    const iv = Buffer.alloc(16);
    iv.writeUInt32LE(pageIndex + 1, 0);
    reserved.copy(iv, 4);

    const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
    cipher.setAutoPadding(false);
    const keystream = Buffer.concat([cipher.update(Buffer.alloc(LS_PAGE)), cipher.final()]);

    const enc = Buffer.alloc(LS_PAGE);
    for (let i = 0; i < LS_RESERVED_OFF; i++) enc[i] = plaintextPage[i]! ^ keystream[i]!;
    reserved.copy(enc, LS_RESERVED_OFF);
    if (pageIndex === 0) plaintextPage.copy(enc, 16, 16, 24);
    return enc;
}

/** Encrypt a whole plaintext SQLite buffer (a multiple of the page size). */
function encryptLsDb(key: Buffer, plaintext: Buffer): Buffer {
    const numPages = plaintext.length / LS_PAGE;
    const out: Buffer[] = [];
    for (let i = 0; i < numPages; i++) {
        out.push(encryptLsPage(key, plaintext.subarray(i * LS_PAGE, (i + 1) * LS_PAGE), i));
    }
    return Buffer.concat(out);
}

/** A 4096-byte plaintext page whose first 16 bytes are the SQLite magic, tagged with `marker`. */
function makeLsPage0(marker: string): Buffer {
    const page = crypto.randomBytes(LS_PAGE);
    SQLITE_MAGIC.copy(page, 0);
    Buffer.from(marker, "utf8").copy(page, 100);
    return page;
}

function tmpFile(prefix: string): string {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), "f.bin");
}

// ---------------------------------------------------------------------------------------------
// plistUtils.ts
// ---------------------------------------------------------------------------------------------

test("parsePlistBuffer: parses a binary (bplist) plist minted by plutil", async () => {
    const obj = await parsePlistBuffer(binaryPlist(`<key>hello</key><string>world</string><key>n</key><integer>7</integer>`));
    assert.equal(obj.hello, "world");
    assert.equal(obj.n, 7);
});

test("parsePlistBuffer: parses an XML plist (the non-binary branch)", async () => {
    const obj = await parsePlistBuffer(xmlPlist(`<key>hello</key><string>world</string>`));
    assert.equal(obj.hello, "world");
});

test("parsePlistFile: reads and parses both binary and XML plists from disk", async () => {
    const binPath = tmpFile("fmd-bin-");
    const xmlPath = tmpFile("fmd-xml-");
    fs.writeFileSync(binPath, binaryPlist(`<key>k</key><string>bin</string>`));
    fs.writeFileSync(xmlPath, xmlPlist(`<key>k</key><string>xml</string>`));
    assert.equal((await parsePlistFile(binPath)).k, "bin");
    assert.equal((await parsePlistFile(xmlPath)).k, "xml");
});

test("parsePlistBuffer: bplist-prefixed junk rejects (does not silently succeed)", async () => {
    await assert.rejects(() => parsePlistBuffer(Buffer.from("bplist00\x00\x01garbage-bytes")));
});

test("parsePlistBuffer: non-plist junk rejects via the XML parser", async () => {
    await assert.rejects(() => parsePlistBuffer(Buffer.from("this is not a plist at all")));
});

test("extractSymmetricKey: pulls the 32-byte key from symmetricKey.key.data (buffer and base64)", () => {
    const raw = crypto.randomBytes(32);
    // Buffer.isBuffer(data) branch (as bplist-parser yields for <data>)
    const fromBuffer = extractSymmetricKey({ symmetricKey: { key: { data: raw } } });
    assert.ok(fromBuffer && fromBuffer.equals(raw));
    // base64-string branch
    const fromB64 = extractSymmetricKey({ symmetricKey: { key: { data: raw.toString("base64") } } });
    assert.ok(fromB64 && fromB64.equals(raw));
    // symmetricKey itself a base64 string
    const fromStr = extractSymmetricKey({ symmetricKey: raw.toString("base64") });
    assert.ok(fromStr && fromStr.equals(raw));
});

test("extractSymmetricKey: null for missing / malformed / wrong-length keys", () => {
    assert.equal(extractSymmetricKey(null), null);
    assert.equal(extractSymmetricKey({}), null);
    assert.equal(extractSymmetricKey({ symmetricKey: { key: {} } }), null);
    assert.equal(extractSymmetricKey({ symmetricKey: crypto.randomBytes(16).toString("base64") }), null);
    assert.equal(extractSymmetricKey({ symmetricKey: { key: { data: crypto.randomBytes(31) } } }), null);
});

// ---------------------------------------------------------------------------------------------
// cache.ts — ChaCha20-Poly1305 (`.data` FMIP/FMF caches, macOS 14.4+)
// ---------------------------------------------------------------------------------------------

test("decryptChaCha20Poly1305: round-trips a sealed [nonce|ct|tag] blob", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const plaintext = Buffer.from("some secret coordinates");
    const sealed = await sealChaCha(key, nonce, plaintext);
    const out = await decryptChaCha20Poly1305(sealed, key);
    assert.ok(out && out.equals(plaintext));
});

test("decryptChaCha20Poly1305: too-short input (<28 bytes) returns null, never crashes", async () => {
    assert.equal(await decryptChaCha20Poly1305(Buffer.alloc(0), crypto.randomBytes(32)), null);
    assert.equal(await decryptChaCha20Poly1305(Buffer.alloc(27), crypto.randomBytes(32)), null);
});

test("decryptChaCha20Poly1305: wrong key fails the Poly1305 tag (throws, not garbage plaintext)", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const sealed = await sealChaCha(key, nonce, Buffer.from("private"));
    await assert.rejects(() => decryptChaCha20Poly1305(sealed, crypto.randomBytes(32)) as Promise<unknown>);
});

test("decryptChaCha20Poly1305: corrupted ciphertext/tag is rejected", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const sealed = await sealChaCha(key, nonce, Buffer.from("private"));
    const last = sealed.length - 1;
    sealed[last] = sealed[last]! ^ 0xff; // flip a tag byte
    await assert.rejects(() => decryptChaCha20Poly1305(sealed, key) as Promise<unknown>);
});

test("decryptCacheBuffer: decrypts a JSON payload and normalizes Apple's \"$null\" placeholder", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const payload = JSON.stringify({ items: [{ name: "AirTag", note: "$null" }] });
    const file = cacheFileFromSealed(await sealChaCha(key, nonce, Buffer.from(payload)));
    const parsed = await decryptCacheBuffer(file, key);
    assert.equal(parsed.items[0].name, "AirTag");
    assert.equal(parsed.items[0].note, null, "\"$null\" must become real null");
});

test("decryptCacheBuffer: decrypts a binary-plist payload", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const innerBplist = binaryPlist(`<key>displayName</key><string>Alice</string>`);
    const file = cacheFileFromSealed(await sealChaCha(key, nonce, innerBplist));
    const parsed = await decryptCacheBuffer(file, key);
    assert.equal(parsed.displayName, "Alice");
});

test("decryptCacheBuffer: null when the wrapper has no encryptedData field", async () => {
    const file = binaryPlist(`<key>somethingElse</key><string>x</string>`);
    assert.equal(await decryptCacheBuffer(file, crypto.randomBytes(32)), null);
});

test("decryptCacheBuffer: wrong key returns null (never rejects — callers treat null as no-data)", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const file = cacheFileFromSealed(await sealChaCha(key, nonce, Buffer.from(JSON.stringify({ a: 1 }))));
    assert.equal(await decryptCacheBuffer(file, crypto.randomBytes(32)), null);
});

test("decryptCacheBuffer: a junk (non-plist) wrapper file returns null, not a rejection", async () => {
    assert.equal(await decryptCacheBuffer(Buffer.from("not a plist at all"), crypto.randomBytes(32)), null);
});

// ---------------------------------------------------------------------------------------------
// fmfReader.ts — end-to-end against a fake ~/Library FMF cache
// ---------------------------------------------------------------------------------------------

test("readFmfContacts: decrypts FriendCacheData.data into findMyId -> displayName (trailing ~ stripped)", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const inner = binaryPlist(
        `<key>contacts</key><dict>` +
            `<key>friend-123~</key><dict><key>displayName</key><string>Bob</string></dict>` +
            `<key>friend-456</key><dict><key>displayName</key><string>Carol</string></dict>` +
            `</dict>`
    );
    fs.mkdirSync(paths.FMF_CACHE_DIR, { recursive: true });
    fs.writeFileSync(paths.FMF_FRIEND_CACHE_PATH, cacheFileFromSealed(await sealChaCha(key, nonce, inner)));

    const names = await readFmfContacts(key);
    assert.deepEqual(names, { "friend-123": "Bob", "friend-456": "Carol" });
});

test("readFmfContacts: empty map when the FMF cache file is absent", async () => {
    fs.rmSync(paths.FMF_FRIEND_CACHE_PATH, { force: true });
    assert.deepEqual(await readFmfContacts(crypto.randomBytes(32)), {});
});

test("readFmfContacts: a present cache read with the WRONG key degrades to an empty map, not a crash", async () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const inner = binaryPlist(
        `<key>contacts</key><dict><key>friend-1</key><dict><key>displayName</key><string>Bob</string></dict></dict>`
    );
    fs.mkdirSync(paths.FMF_CACHE_DIR, { recursive: true });
    fs.writeFileSync(paths.FMF_FRIEND_CACHE_PATH, cacheFileFromSealed(await sealChaCha(key, nonce, inner)));
    assert.deepEqual(await readFmfContacts(crypto.randomBytes(32)), {});
});

// ---------------------------------------------------------------------------------------------
// localStorage.ts — AES-256 page-codec (encrypted LocalStorage.db, macOS 14.0+)
// ---------------------------------------------------------------------------------------------

test("decryptLocalStorageDb: round-trips a synthetic single-page db byte-for-byte", () => {
    const key = crypto.randomBytes(32);
    const plaintext = makeLsPage0("PAGE0-MARK");
    const dbPath = tmpFile("fmd-ls-1-");
    fs.writeFileSync(dbPath, encryptLsDb(key, plaintext));
    assert.ok(decryptLocalStorageDb(key, dbPath).equals(plaintext));
});

test("decryptLocalStorageDb: round-trips a multi-page db", () => {
    const key = crypto.randomBytes(32);
    const plaintext = Buffer.concat([makeLsPage0("HDR"), crypto.randomBytes(LS_PAGE)]);
    const dbPath = tmpFile("fmd-ls-2-");
    fs.writeFileSync(dbPath, encryptLsDb(key, plaintext));
    assert.ok(decryptLocalStorageDb(key, dbPath).equals(plaintext));
});

test("decryptLocalStorageDb: wrong key throws a clean 'not a SQLite header' error", () => {
    const plaintext = makeLsPage0("X");
    const dbPath = tmpFile("fmd-ls-wk-");
    fs.writeFileSync(dbPath, encryptLsDb(crypto.randomBytes(32), plaintext));
    assert.throws(() => decryptLocalStorageDb(crypto.randomBytes(32), dbPath), /not a SQLite header/);
});

test("decryptLocalStorageDb: garbage (non-magic) page-0 is rejected, not returned", () => {
    const dbPath = tmpFile("fmd-ls-gb-");
    fs.writeFileSync(dbPath, Buffer.alloc(LS_PAGE)); // zeros -> XOR -> not the magic
    assert.throws(() => decryptLocalStorageDb(crypto.randomBytes(32), dbPath), /not a SQLite header/);
});

test("decryptLocalStorageDb: sub-page-size db throws 'empty'", () => {
    const dbPath = tmpFile("fmd-ls-mt-");
    fs.writeFileSync(dbPath, Buffer.alloc(100));
    assert.throws(() => decryptLocalStorageDb(crypto.randomBytes(32), dbPath), /empty/);
});

test("decryptLocalStorageDb: rejects a key that is not 32 bytes", () => {
    const dbPath = tmpFile("fmd-ls-kl-");
    fs.writeFileSync(dbPath, Buffer.alloc(LS_PAGE));
    assert.throws(() => decryptLocalStorageDb(crypto.randomBytes(16), dbPath), /32-byte/);
});

test("decryptLocalStorageDb: applies a WAL frame that overrides page 0", () => {
    const key = crypto.randomBytes(32);
    const base = makeLsPage0("BASE");
    const dbPath = tmpFile("fmd-ls-wal-");
    fs.writeFileSync(dbPath, encryptLsDb(key, base));

    const newer = makeLsPage0("NEWER");
    const walHeader = Buffer.alloc(32);
    const frameHeader = Buffer.alloc(24);
    frameHeader.writeUInt32BE(1, 0); // pgno = 1 (big-endian)
    fs.writeFileSync(`${dbPath}-wal`, Buffer.concat([walHeader, frameHeader, encryptLsPage(key, newer, 0)]));

    assert.ok(decryptLocalStorageDb(key, dbPath).subarray(0, LS_PAGE).equals(newer));
});

test("decryptLocalStorageDb: a WAL frame for a page beyond the base grows the db", () => {
    const key = crypto.randomBytes(32);
    const base = makeLsPage0("BASE"); // single-page base db
    const dbPath = tmpFile("fmd-ls-walgrow-");
    fs.writeFileSync(dbPath, encryptLsDb(key, base));

    // A WAL frame for pgno=2 (page index 1) — a NEWER page past the 1-page base, forcing applyWal's
    // grow branch (needed > output.length).
    const newPage = crypto.randomBytes(LS_PAGE);
    Buffer.from("WAL-GROW", "utf8").copy(newPage, 100);
    const walHeader = Buffer.alloc(32);
    const frameHeader = Buffer.alloc(24);
    frameHeader.writeUInt32BE(2, 0); // pgno = 2 (big-endian) -> page index 1
    fs.writeFileSync(`${dbPath}-wal`, Buffer.concat([walHeader, frameHeader, encryptLsPage(key, newPage, 1)]));

    const out = decryptLocalStorageDb(key, dbPath);
    assert.equal(out.length, 2 * LS_PAGE, "db grew from 1 to 2 pages to hold the WAL frame");
    assert.ok(out.subarray(0, LS_PAGE).equals(base), "base page 0 preserved");
    assert.ok(out.subarray(LS_PAGE, 2 * LS_PAGE).equals(newPage), "WAL page landed in slot 1");
});

test("decryptLocalStorageDb: a real SQLite db survives encrypt->decrypt and re-opens", () => {
    const Database = requireCjs("better-sqlite3");
    const srcPath = tmpFile("fmd-ls-real-");
    const src = new Database(srcPath);
    src.pragma("page_size = 4096");
    src.pragma("journal_mode = DELETE");
    src.exec("CREATE TABLE friends (id TEXT, handle TEXT)");
    src.prepare("INSERT INTO friends VALUES (?, ?)").run("abc~", "a@b.com");
    src.close();

    const key = crypto.randomBytes(32);
    const plaintext = fs.readFileSync(srcPath);
    assert.equal(plaintext.length % LS_PAGE, 0, "sqlite file must be a whole number of 4096-byte pages");

    const encPath = tmpFile("fmd-ls-realenc-");
    fs.writeFileSync(encPath, encryptLsDb(key, plaintext));
    const decrypted = decryptLocalStorageDb(key, encPath);
    assert.ok(decrypted.equals(plaintext), "decrypted bytes match the original sqlite file");

    const outPath = tmpFile("fmd-ls-realout-");
    fs.writeFileSync(outPath, decrypted);
    const reopened = new Database(outPath, { readonly: true });
    const row = reopened.prepare("SELECT id, handle FROM friends").get() as { id: string; handle: string };
    reopened.close();
    assert.deepEqual(row, { id: "abc~", handle: "a@b.com" });
});

// ---------------------------------------------------------------------------------------------
// paths.ts — derived locations under the (fake) home
// ---------------------------------------------------------------------------------------------

test("paths.ts: cache/db/key paths are derived under the expected ~/Library locations", () => {
    const lib = path.join(fakeHome, "Library");
    assert.equal(paths.FMIP_CACHE_DIR, path.join(lib, "Caches", "com.apple.findmy.fmipcore"));
    assert.equal(paths.ITEMS_DATA_PATH, path.join(paths.FMIP_CACHE_DIR, "Items.data"));
    assert.equal(paths.DEVICES_DATA_PATH, path.join(paths.FMIP_CACHE_DIR, "Devices.data"));
    assert.equal(paths.FMF_CACHE_DIR, path.join(lib, "Caches", "com.apple.findmy.fmfcore"));
    assert.equal(paths.FMF_FRIEND_CACHE_PATH, path.join(paths.FMF_CACHE_DIR, "FriendCacheData.data"));
    assert.equal(
        paths.LOCAL_STORAGE_DB_PATH,
        path.join(
            lib,
            "Group Containers",
            "group.com.apple.findmy.findmylocateagent",
            "Library",
            "Application Support",
            "LocalStorage.db"
        )
    );
    assert.equal(
        paths.FIND_MY_KEYS_DIR,
        path.join(lib, "Application Support", "bluebubbles-server", "FindMyKeys")
    );
});

// ---------------------------------------------------------------------------------------------
// macosVersion.ts
// ---------------------------------------------------------------------------------------------

test("isMinSonoma14_4: the host path (no arg) returns a boolean and agrees with the explicit release", () => {
    // Don't re-derive the source predicate (that would just test the formula against itself). Instead
    // assert the no-arg path returns a real boolean AND matches passing os.release() in explicitly —
    // i.e. the default-argument wiring calls os.release() and nothing else diverges.
    assert.equal(typeof isMinSonoma14_4(), "boolean");
    assert.equal(isMinSonoma14_4(), isMinSonoma14_4(os.release()));
});

test("isMinSonoma14_4: the 14.4 boundary (Darwin 23.4) is inclusive; older releases are below it", () => {
    assert.equal(isMinSonoma14_4("22.6.0"), false, "macOS 13 (Ventura)");
    assert.equal(isMinSonoma14_4("23.3.0"), false, "macOS 14.3 — last release with the plaintext caches");
    assert.equal(isMinSonoma14_4("23.4.0"), true, "macOS 14.4 — encryption begins");
    assert.equal(isMinSonoma14_4("23.5.0"), true, "macOS 14.5");
    assert.equal(isMinSonoma14_4("24.0.0"), true, "macOS 15 (Sequoia)");
    assert.equal(isMinSonoma14_4("25.5.0"), true, "macOS 26");
});

test("isMinSonoma14_4: an unparseable release string is treated as below the boundary", () => {
    assert.equal(isMinSonoma14_4(""), false);
    assert.equal(isMinSonoma14_4("not-a-version"), false);
});

// ---------------------------------------------------------------------------------------------
// localStorageReader.ts — friend locations from a synthetic encrypted LocalStorage.db
// ---------------------------------------------------------------------------------------------

/** Build a real SQLite db via `build`, then return it encrypted with the LS page codec. */
function makeEncryptedLsDb(key: Buffer, build: (db: any) => void): string {
    const Database = requireCjs("better-sqlite3");
    const srcPath = tmpFile("fmd-lsr-src-");
    const src = new Database(srcPath);
    src.pragma("page_size = 4096");
    src.pragma("journal_mode = DELETE");
    build(src);
    src.close();
    const encPath = tmpFile("fmd-lsr-enc-");
    fs.writeFileSync(encPath, encryptLsDb(key, fs.readFileSync(srcPath)));
    return encPath;
}

const locationPlist = (lat: number, long: number): Buffer =>
    binaryPlist(`<key>latitude</key><real>${lat}</real><key>longitude</key><real>${long}</real>`);

test("readFriendLocations: joins coordinates to handles, prefers email, strips ~ padding", () => {
    const key = crypto.randomBytes(32);
    const dbPath = makeEncryptedLsDb(key, db => {
        db.exec("CREATE TABLE friends (handleServerIdentifier TEXT, handleIdentifier TEXT)");
        const f = db.prepare("INSERT INTO friends VALUES (?, ?)");
        f.run("friend-1~", "+15551234567"); // phone first...
        f.run("friend-1~", "one@example.com"); // ...email must win
        db.exec("CREATE TABLE secureLocations (serverUserID TEXT, value BLOB)");
        const l = db.prepare("INSERT INTO secureLocations VALUES (?, ?)");
        l.run("friend-1~", locationPlist(37.33, -122.03));
        l.run("friend-2", locationPlist(40.71, -74.0)); // no friends row -> handle null
        l.run("friend-3", Buffer.from("not a plist")); // unparseable -> skipped
    });

    const out = readFriendLocations(key, dbPath);
    assert.equal(out.length, 2);
    const one = out.find(r => r.findMyId === "friend-1")!;
    assert.equal(one.handle, "one@example.com", "email preferred over phone");
    assert.equal(one.location.latitude, 37.33);
    const two = out.find(r => r.findMyId === "friend-2")!;
    assert.equal(two.handle, null);
    assert.equal(two.location.longitude, -74.0);
});

test("readFriendLocations: falls back to the serverID column-name variants", () => {
    const key = crypto.randomBytes(32);
    const dbPath = makeEncryptedLsDb(key, db => {
        db.exec("CREATE TABLE friends (serverID TEXT, handleIdentifier TEXT)");
        db.prepare("INSERT INTO friends VALUES (?, ?)").run("alt-1", "alt@example.com");
        db.exec("CREATE TABLE secureLocations (serverID TEXT, value BLOB)");
        db.prepare("INSERT INTO secureLocations VALUES (?, ?)").run("alt-1", locationPlist(1, 2));
    });

    const out = readFriendLocations(key, dbPath);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.handle, "alt@example.com");
});

test("readFriendLocations: schema drift (missing/renamed tables) degrades to [] — never throws", () => {
    const key = crypto.randomBytes(32);
    const noLocations = makeEncryptedLsDb(key, db => {
        db.exec("CREATE TABLE friends (handleServerIdentifier TEXT, handleIdentifier TEXT)");
    });
    assert.deepEqual(readFriendLocations(key, noLocations), []);

    const wrongColumns = makeEncryptedLsDb(key, db => {
        db.exec("CREATE TABLE secureLocations (something TEXT)");
    });
    assert.deepEqual(readFriendLocations(key, wrongColumns), []);
});

test("readFriendLocations: the decrypted plaintext temp file is cleaned up (private coordinates)", () => {
    const key = crypto.randomBytes(32);
    const dbPath = makeEncryptedLsDb(key, db => {
        db.exec("CREATE TABLE secureLocations (serverUserID TEXT, value BLOB)");
        db.prepare("INSERT INTO secureLocations VALUES (?, ?)").run("x", locationPlist(0, 0));
    });

    const leftovers = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith("findmy-localstorage-")).length;
    const before = leftovers();
    readFriendLocations(key, dbPath);
    assert.equal(leftovers(), before, "no plaintext sqlite left behind in tmp");
});

test("dumpLocalStorageSchema: reports tables, columns, and row counts without values", () => {
    const key = crypto.randomBytes(32);
    const dbPath = makeEncryptedLsDb(key, db => {
        db.exec("CREATE TABLE friends (serverID TEXT, handleIdentifier TEXT)");
        db.prepare("INSERT INTO friends VALUES (?, ?)").run("a", "a@b.c");
        db.prepare("INSERT INTO friends VALUES (?, ?)").run("b", "b@c.d");
        db.exec("CREATE TABLE secureLocations (serverUserID TEXT, value BLOB)");
    });

    const schema = dumpLocalStorageSchema(key, dbPath);
    assert.deepEqual(new Set(Object.keys(schema)), new Set(["friends", "secureLocations"]));
    assert.equal(schema["friends"]!.rowCount, 2);
    assert.deepEqual(new Set(schema["friends"]!.columns), new Set(["serverID", "handleIdentifier"]));
    assert.equal(schema["secureLocations"]!.rowCount, 0);
});

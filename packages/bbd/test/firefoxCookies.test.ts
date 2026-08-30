import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
    assessJar,
    buildCookieHeader,
    scoreJar,
    readFirefoxGoogleCookies as readFirefoxGoogleCookiesFromDisk,
    REQUIRED_COOKIES,
    ROTATING_COOKIE,
    STALE_AFTER_MS,
    type CookieRow
} from "../src/rcs/firefoxCookies";

const NOW = 1_800_000_000_000; // fixed clock
const usAgo = (ms: number): number => (NOW - ms) * 1000; // Firefox stores MICROseconds

const TEST_PRIVATE_TEMPORARY_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-firefox-private-tmp-"));
after(() => fs.rmSync(TEST_PRIVATE_TEMPORARY_DIRECTORY, { recursive: true, force: true }));

type FirefoxCookieReadOptions = Omit<
    Parameters<typeof readFirefoxGoogleCookiesFromDisk>[0],
    "privateTemporaryDirectory"
>;

function readFirefoxGoogleCookies(options: FirefoxCookieReadOptions) {
    return readFirefoxGoogleCookiesFromDisk({
        ...options,
        privateTemporaryDirectory: TEST_PRIVATE_TEMPORARY_DIRECTORY
    });
}

const row = (name: string, value = "v", ageMs = 0): CookieRow => ({
    name,
    value,
    lastAccessedUs: usAgo(ageMs),
    creationTimeUs: usAgo(ageMs)
});

const fullJar = (rotatingAgeMs: number): CookieRow[] => [
    ...REQUIRED_COOKIES.map(c => row(c)),
    row(ROTATING_COOKIE, "rot", rotatingAgeMs)
];

test("scoreJar picks the profile that actually holds the auth cookies", () => {
    // A user with several Firefox profiles must not have an empty/logged-out one win.
    assert.equal(scoreJar({}), 0);
    assert.equal(scoreJar({ NID: "x", AEC: "y" }), 0, "non-auth cookies score nothing");
    assert.equal(scoreJar(Object.fromEntries(REQUIRED_COOKIES.map(c => [c, "v"]))), REQUIRED_COOKIES.length);
    assert.equal(scoreJar({ SID: "", HSID: "v" }), 1, "an empty value does not count as present");
});

test("buildCookieHeader emits the k=v; k=v form the sidecar expects", () => {
    assert.equal(buildCookieHeader({ SID: "a", HSID: "b" }), "SID=a; HSID=b");
    assert.equal(buildCookieHeader({}), "");
});

test("assessJar reports a fresh jar as healthy", () => {
    const jar = assessJar(fullJar(5 * 60_000), NOW, "abc.default");
    assert.deepEqual(jar.missing, []);
    assert.equal(jar.stale, false);
    assert.equal(jar.rotatingAgeMs, 5 * 60_000);
    assert.equal(jar.profile, "abc.default");
});

// The user's own observation: the Firefox page looked STUCK. If that tab wedges, the rotating
// cookie stops moving and every scrape after that ships a superseded value — the jar looks
// complete while being useless, so completeness alone cannot be the health signal.
test("assessJar flags a wedged Firefox session via the rotating cookie's age", () => {
    const fresh = assessJar(fullJar(STALE_AFTER_MS - 60_000), NOW, "p");
    assert.equal(fresh.stale, false, "just inside the window is fine");
    const wedged = assessJar(fullJar(STALE_AFTER_MS + 60_000), NOW, "p");
    assert.equal(wedged.stale, true, "past the window the tab is presumed stuck");
    assert.deepEqual(wedged.missing, [], "and it is NOT a missing-cookie problem — that matters for the message shown");
});

test("assessJar treats an ABSENT rotating cookie as not-signed-in, not stale", () => {
    // Otherwise a logged-out jar reports "Firefox is stuck", sending the user to fix the wrong thing.
    const jar = assessJar(REQUIRED_COOKIES.map(c => row(c)), NOW, "p");
    assert.equal(jar.rotatingAgeMs, null);
    assert.equal(jar.stale, false);
});

test("assessJar uses the NEWEST of lastAccessed/creationTime", () => {
    // A re-set cookie gets a new creationTime; a plain read only moves lastAccessed. Taking the
    // max means neither signal alone can make a live session look dead.
    const jar = assessJar(
        [{ name: ROTATING_COOKIE, value: "v", lastAccessedUs: usAgo(2 * 60_000), creationTimeUs: usAgo(90 * 60_000) }],
        NOW,
        "p"
    );
    assert.equal(jar.rotatingAgeMs, 2 * 60_000);
    assert.equal(jar.stale, false);
});

test("assessJar names every missing required cookie (names only — never values)", () => {
    const jar = assessJar([row("SID"), row("HSID")], NOW, "p");
    assert.deepEqual(jar.missing, ["SSID", "OSID", "APISID", "SAPISID"]);
});

test("readFirefoxGoogleCookies degrades quietly when there is no Firefox at all", () => {
    // Runs on a user-triggered path (the phone button), so "Firefox isn't installed/open" must be
    // an empty jar with a clear `missing` list, never a throw.
    const jar = readFirefoxGoogleCookies({ profilesDir: "/nonexistent/profiles", nowMs: NOW });
    assert.deepEqual(jar.cookies, {});
    assert.deepEqual(jar.missing, [...REQUIRED_COOKIES]);
    assert.equal(jar.profile, null);
    assert.equal(jar.stale, false);
});

test("readFirefoxGoogleCookies accepts only google.com and its real subdomains", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-firefox-cookie-test-"));
    const profile = path.join(root, "primary.default");
    fs.mkdirSync(profile);
    const db = new Database(path.join(profile, "cookies.sqlite"));
    try {
        db.exec(
            "CREATE TABLE moz_cookies (" +
                "id INTEGER PRIMARY KEY, name TEXT, value TEXT, host TEXT, " +
                "lastAccessed INTEGER, creationTime INTEGER)"
        );
        const insert = db.prepare(
            "INSERT INTO moz_cookies (name, value, host, lastAccessed, creationTime) VALUES (?, ?, ?, ?, ?)"
        );
        for (const name of REQUIRED_COOKIES) {
            insert.run(name, `legitimate-${name}`, ".google.com", NOW * 1000, NOW * 1000);
        }
        insert.run(ROTATING_COOKIE, "legitimate-rotating", "accounts.google.com", NOW * 1000, NOW * 1000);
        // A suffix match such as LIKE '%google.com' also accepts these attacker-controlled hosts.
        // Insert them last so the former query would overwrite SID and expose EVIL_ONLY.
        insert.run("SID", "hostile-sid", "notgoogle.com", NOW * 1000, NOW * 1000);
        insert.run("EVIL_ONLY", "hostile-value", "attacker-google.com", NOW * 1000, NOW * 1000);
        db.close();

        const jar = readFirefoxGoogleCookies({ profilesDir: root, nowMs: NOW });
        assert.equal(jar.cookies.SID, "legitimate-SID");
        assert.equal(jar.cookies.EVIL_ONLY, undefined);
        assert.deepEqual(jar.missing, []);
    } finally {
        if (db.open) db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("Firefox snapshots are owner-only and cleaned after corrupt and successful reads", { concurrency: false }, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-firefox-snapshot-test-"));
    const corruptProfile = path.join(root, "corrupt.default");
    const healthyProfile = path.join(root, "healthy.default");
    fs.mkdirSync(corruptProfile);
    fs.mkdirSync(healthyProfile);

    const corruptPath = path.join(corruptProfile, "cookies.sqlite");
    fs.writeFileSync(corruptPath, "not a SQLite database", { mode: 0o644 });
    fs.chmodSync(corruptPath, 0o644);

    const healthyPath = path.join(healthyProfile, "cookies.sqlite");
    const healthyDb = new Database(healthyPath);
    const originalRmDescriptor = Object.getOwnPropertyDescriptor(fs, "rmSync");
    assert.ok(originalRmDescriptor);
    const originalRmSync = fs.rmSync;
    const observedSnapshots: Array<{ path: string; names: string[]; modes: number[] }> = [];

    try {
        healthyDb.pragma("journal_mode = WAL");
        healthyDb.pragma("wal_autocheckpoint = 0");
        healthyDb.exec(
            "CREATE TABLE moz_cookies (" +
                "id INTEGER PRIMARY KEY, name TEXT, value TEXT, host TEXT, " +
                "lastAccessed INTEGER, creationTime INTEGER)"
        );
        const insert = healthyDb.prepare(
            "INSERT INTO moz_cookies (name, value, host, lastAccessed, creationTime) VALUES (?, ?, ?, ?, ?)"
        );
        const insertRows = healthyDb.transaction(() => {
            for (const name of REQUIRED_COOKIES) {
                insert.run(name, `fixture-${name}`, ".google.com", NOW * 1000, NOW * 1000);
            }
            insert.run(ROTATING_COOKIE, "fixture-rotating", "accounts.google.com", NOW * 1000, NOW * 1000);
        });
        insertRows();

        const healthyFiles = [healthyPath, `${healthyPath}-wal`, `${healthyPath}-shm`];
        for (const file of healthyFiles) {
            assert.equal(fs.existsSync(file), true, `expected live WAL fixture ${path.basename(file)}`);
            fs.chmodSync(file, 0o644);
        }

        Object.defineProperty(fs, "rmSync", {
            ...originalRmDescriptor,
            value: ((...args: Parameters<typeof fs.rmSync>): ReturnType<typeof fs.rmSync> => {
                const snapshotPath = String(args[0]);
                if (path.basename(snapshotPath).startsWith("gator-ffcookies-")) {
                    const names = fs.readdirSync(snapshotPath).sort();
                    observedSnapshots.push({
                        path: snapshotPath,
                        names,
                        modes: names.map(name => fs.statSync(path.join(snapshotPath, name)).mode & 0o777)
                    });
                    assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o700);
                }
                return originalRmSync(...args);
            }) as typeof fs.rmSync
        });

        const jar = readFirefoxGoogleCookies({ profilesDir: root, nowMs: NOW });

        assert.deepEqual(jar.missing, []);
        assert.equal(jar.profile, "healthy.default");
        assert.equal(observedSnapshots.length, 2, "both the corrupt and healthy snapshots were cleaned");
        const walSnapshot = observedSnapshots.find(snapshot => snapshot.names.length === 3);
        assert.deepEqual(walSnapshot?.names, ["cookies.sqlite", "cookies.sqlite-shm", "cookies.sqlite-wal"]);
        for (const snapshot of observedSnapshots) {
            assert.equal(snapshot.modes.every(mode => mode === 0o600), true);
            assert.equal(fs.existsSync(snapshot.path), false, "snapshot directory was removed after inspection");
        }
    } finally {
        Object.defineProperty(fs, "rmSync", originalRmDescriptor);
        if (healthyDb.open) healthyDb.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

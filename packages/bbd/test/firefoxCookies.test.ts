import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
    assessJar,
    buildCookieHeader,
    foldCookies,
    IDENTITY_COOKIES,
    isBetterProfile,
    scoreJar,
    readFirefoxGoogleCookies as readFirefoxGoogleCookiesFromDisk,
    REQUIRED_COOKIES,
    ROTATING_COOKIE,
    STALE_AFTER_MS,
    FIREFOX_COOKIE_SNAPSHOT_PREFIX,
    sweepOrphanedFirefoxCookieSnapshots,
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

/**
 * The moz_cookies columns the reader uses, shaped like Firefox's own table. originAttributes is ''
 * for Firefox's default cookie store; container tabs and partitioned copies put a marker there.
 */
const MOZ_COOKIES_TABLE =
    "CREATE TABLE moz_cookies (" +
    "id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, " +
    "lastAccessed INTEGER, creationTime INTEGER)";

interface FixtureCookie {
    name: string;
    value: string;
    host: string;
    /** '' (the default store) unless the row belongs to a container tab or a partitioned copy. */
    originAttributes?: string;
    /** How long ago Firefox created and last used the cookie. Defaults to now. */
    ageMs?: number;
}

/** Write one Firefox profile's cookies.sqlite under `root`. Every value is a fake test string. */
function writeProfile(root: string, profile: string, cookies: readonly FixtureCookie[]): void {
    const directory = path.join(root, profile);
    fs.mkdirSync(directory);
    const db = new Database(path.join(directory, "cookies.sqlite"));
    try {
        db.exec(MOZ_COOKIES_TABLE);
        const insert = db.prepare(
            "INSERT INTO moz_cookies (originAttributes, name, value, host, lastAccessed, creationTime) " +
                "VALUES (?, ?, ?, ?, ?, ?)"
        );
        for (const cookie of cookies) {
            const timeUs = usAgo(cookie.ageMs ?? 0);
            insert.run(cookie.originAttributes ?? "", cookie.name, cookie.value, cookie.host, timeUs, timeUs);
        }
    } finally {
        db.close();
    }
}

/** Default-store `.google.com` rows for `names`, each value marked with `label`. */
const signedIn = (label: string, names: readonly string[] = REQUIRED_COOKIES): FixtureCookie[] =>
    names.map(name => ({ name, value: `fake-${name}-${label}`, host: ".google.com" }));

/** Run `body` against a fresh temporary profiles folder, and always remove it afterwards. */
function withProfilesRoot(body: (root: string) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-firefox-profiles-test-"));
    try {
        body(root);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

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

test("foldCookies keeps one value per name: messages.google.com's copy first, then the newest copy", () => {
    const copy = (name: string, value: string, host: string | undefined, createdMsAgo: number): CookieRow => ({
        name,
        value,
        host,
        lastAccessedUs: usAgo(0),
        creationTimeUs: usAgo(createdMsAgo)
    });
    const rows = [
        // mail.google.com's OSID is the newest, but a messages.google.com copy (either spelling) wins.
        copy("OSID", "fake-OSID-mail", "mail.google.com", 0),
        copy("OSID", "fake-OSID-messages-older", "messages.google.com", 120_000),
        copy("OSID", "fake-OSID-messages", ".messages.google.com", 60_000),
        // With no messages.google.com copy, the newest copy from any Google host is kept.
        copy("NID", "fake-NID-older", ".google.com", 120_000),
        copy("NID", "fake-NID-newer", "accounts.google.com", 60_000),
        copy("SID", "fake-SID", ".google.com", 0)
    ];
    const expected = { OSID: "fake-OSID-messages", NID: "fake-NID-newer", SID: "fake-SID" };
    assert.deepEqual(foldCookies(rows), expected);
    assert.deepEqual(foldCookies([...rows].reverse()), expected, "row order must not change the result");

    // Rows built without a host count as another Google host; a full tie keeps the row read first.
    const fullTie = [copy("HSID", "fake-first", undefined, 0), copy("HSID", "fake-second", undefined, 0)];
    assert.deepEqual(foldCookies(fullTie), { HSID: "fake-first" });
    assert.deepEqual(foldCookies([]), {});
});

test("isBetterProfile: more required cookies wins, then a clearly newer rotating cookie, else the first found", () => {
    const rank = (score: number, rotatingAgeMs: number | null) => ({
        score,
        rotatingUs: rotatingAgeMs === null ? null : usAgo(rotatingAgeMs)
    });
    const idleMs = 2 * 60 * 60_000; // a profile nobody has used for two hours
    // More required cookies always wins, however fresh the other profile looks.
    assert.equal(isBetterProfile(rank(6, null), rank(5, 0)), true);
    assert.equal(isBetterProfile(rank(5, 0), rank(6, null)), false);
    // Equal scores: a profile in use beats an idle one, whichever was found first.
    assert.equal(isBetterProfile(rank(6, 60_000), rank(6, idleMs)), true);
    assert.equal(isBetterProfile(rank(6, idleMs), rank(6, 60_000)), false);
    assert.equal(isBetterProfile(rank(6, idleMs), rank(6, null)), true, "any rotating cookie beats none");
    // Two profiles both in use, a minute apart: the one found first stays, in either order, so the pick
    // cannot flip from one refresh to the next.
    assert.equal(isBetterProfile(rank(6, 60_000), rank(6, 2 * 60_000)), false);
    assert.equal(isBetterProfile(rank(6, 2 * 60_000), rank(6, 60_000)), false);
    // The candidate must be MORE than STALE_AFTER_MS ahead.
    assert.equal(isBetterProfile(rank(6, 0), rank(6, STALE_AFTER_MS)), false);
    assert.equal(isBetterProfile(rank(6, 0), rank(6, STALE_AFTER_MS + 1)), true);
    // A full tie keeps the profile found first.
    assert.equal(isBetterProfile(rank(6, 60_000), rank(6, 60_000)), false);
    assert.equal(isBetterProfile(rank(6, null), rank(6, null)), false);
});

test("IDENTITY_COOKIES matches materialCookies in the sidecar's cookies.go", () => {
    // The sidecar reconnects as a different Google session when any of these change, so the
    // daemon's sign-in warning must watch exactly the same cookies.
    const cookiesGo = fs.readFileSync(new URL("../../rcs-sidecar/cookies.go", import.meta.url), "utf8");
    const declared = /var materialCookies = \[\]string\{([^}]*)\}/.exec(cookiesGo)?.[1];
    assert.ok(declared, "materialCookies was not found in cookies.go");
    assert.deepEqual(
        [...IDENTITY_COOKIES],
        [...declared.matchAll(/"([^"]+)"/g)].map(match => match[1])
    );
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
        db.exec(MOZ_COOKIES_TABLE);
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

for (const [store, originAttributes] of [
    ["a container tab", "^userContextId=1"],
    ["a partitioned third-party copy", "^partitionKey=(https,example.com)"]
] as const) {
    test(`readFirefoxGoogleCookies ignores cookies kept for ${store}`, () => {
        // Container tabs and partitioned copies are separate cookie stores and can hold a different
        // Google sign-in. Only Firefox's default store may reach the RCS bridge.
        withProfilesRoot(root => {
            writeProfile(root, "primary.default", [
                ...signedIn(
                    "default",
                    REQUIRED_COOKIES.filter(name => name !== "SAPISID")
                ),
                { name: "SAPISID", value: "fake-SAPISID-other-store", host: ".google.com", originAttributes },
                // Read last, so the old last-row-wins fold would have let it replace the real SID.
                { name: "SID", value: "fake-SID-other-store", host: ".google.com", originAttributes }
            ]);

            const jar = readFirefoxGoogleCookies({ profilesDir: root, nowMs: NOW });
            assert.equal(jar.cookies.SID, "fake-SID-default");
            assert.equal(jar.cookies.SAPISID, undefined, "a cookie found only in another store stays missing");
            assert.deepEqual(jar.missing, ["SAPISID"]);
        });
    });
}

test("readFirefoxGoogleCookies prefers messages.google.com's OSID over another Google site's, in either row order", () => {
    // Each Google site gets its own OSID. With last-row-wins, mail.google.com's copy replaced the
    // messages.google.com one whenever SQLite happened to return it last.
    const messages: FixtureCookie = {
        name: "OSID",
        value: "fake-OSID-messages",
        host: "messages.google.com",
        ageMs: 60 * 60_000
    };
    // Newer than the messages.google.com copy, so only the host rule can pick the right one.
    const mail: FixtureCookie = { name: "OSID", value: "fake-OSID-mail", host: "mail.google.com", ageMs: 60_000 };

    for (const osidRows of [
        [messages, mail],
        [mail, messages]
    ]) {
        withProfilesRoot(root => {
            writeProfile(root, "primary.default", [
                ...signedIn(
                    "default",
                    REQUIRED_COOKIES.filter(name => name !== "OSID")
                ),
                ...osidRows
            ]);

            const jar = readFirefoxGoogleCookies({ profilesDir: root, nowMs: NOW });
            assert.equal(jar.cookies.OSID, "fake-OSID-messages");
            assert.deepEqual(jar.missing, []);
        });
    }
});

test("readFirefoxGoogleCookies picks the equally complete profile in use over an idle one", () => {
    // Both profiles hold every required cookie, so the score cannot choose, and the first directory
    // entry used to win. Firefox keeps renewing the rotating cookie only where a Google tab is open,
    // so the idle profile's rotating cookie is hours behind the one in use.
    for (const liveProfile of ["alpha.default", "beta.default"]) {
        withProfilesRoot(root => {
            // Written in the same order both times, so only the live profile's directory position changes.
            for (const profile of ["alpha.default", "beta.default"]) {
                const label = profile === liveProfile ? "live" : "idle";
                writeProfile(root, profile, [
                    ...signedIn(label),
                    {
                        name: ROTATING_COOKIE,
                        value: `fake-rotating-${label}`,
                        host: ".google.com",
                        ageMs: label === "live" ? 60_000 : 2 * 60 * 60_000
                    }
                ]);
            }

            const jar = readFirefoxGoogleCookies({ profilesDir: root, nowMs: NOW });
            assert.equal(jar.profile, liveProfile);
            assert.equal(jar.cookies.SID, "fake-SID-live");
            assert.equal(jar.rotatingAgeMs, 60_000);
        });
    }
});

test("readFirefoxGoogleCookies scores each profile on the cookies its jar would keep", () => {
    // The score must use the same fold as the jar. In the "partial" profile, messages.google.com's OSID
    // is empty and is read before mail.google.com's copy. The fold keeps the messages.google.com copy,
    // so that profile has no usable OSID. Scoring on the row read last would count mail.google.com's
    // OSID instead, and the partial profile's newer rotating cookie would then win and send a jar
    // missing OSID.
    for (const partialProfile of ["alpha.default", "beta.default"]) {
        withProfilesRoot(root => {
            const partial: FixtureCookie[] = [
                ...signedIn(
                    "partial",
                    REQUIRED_COOKIES.filter(name => name !== "OSID")
                ),
                { name: "OSID", value: "", host: "messages.google.com" },
                { name: "OSID", value: "fake-OSID-mail", host: "mail.google.com" },
                { name: ROTATING_COOKIE, value: "fake-rotating-partial", host: ".google.com", ageMs: 60_000 }
            ];
            const complete: FixtureCookie[] = [
                ...signedIn("complete"),
                { name: ROTATING_COOKIE, value: "fake-rotating-complete", host: ".google.com", ageMs: 2 * 60 * 60_000 }
            ];
            for (const profile of ["alpha.default", "beta.default"]) {
                writeProfile(root, profile, profile === partialProfile ? partial : complete);
            }

            const jar = readFirefoxGoogleCookies({ profilesDir: root, nowMs: NOW });
            assert.equal(jar.cookies.SID, "fake-SID-complete");
            assert.deepEqual(jar.missing, []);
        });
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
        healthyDb.exec(MOZ_COOKIES_TABLE);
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

test("sweepOrphanedFirefoxCookieSnapshots removes only leftover snapshot copies", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-ffcookie-sweep-"));
    try {
        const orphan = fs.mkdtempSync(path.join(root, FIREFOX_COOKIE_SNAPSHOT_PREFIX));
        fs.writeFileSync(path.join(orphan, "cookies.sqlite"), "x");
        const unrelated = path.join(root, "other-private-temp");
        fs.mkdirSync(unrelated);
        fs.writeFileSync(path.join(root, `${FIREFOX_COOKIE_SNAPSHOT_PREFIX}stray-file`), "x");
        assert.equal(sweepOrphanedFirefoxCookieSnapshots(root), 2);
        assert.equal(fs.existsSync(orphan), false, "the orphaned copy is gone");
        assert.equal(fs.existsSync(unrelated), true, "other private temp entries are untouched");
        assert.equal(sweepOrphanedFirefoxCookieSnapshots(root), 0, "a second sweep finds nothing");
        assert.equal(sweepOrphanedFirefoxCookieSnapshots(path.join(root, "missing")), 0, "a missing root is not an error");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

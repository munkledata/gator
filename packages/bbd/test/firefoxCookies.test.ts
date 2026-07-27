import { test } from "node:test";
import assert from "node:assert/strict";
import {
    assessJar,
    buildCookieHeader,
    scoreJar,
    readFirefoxGoogleCookies,
    REQUIRED_COOKIES,
    ROTATING_COOKIE,
    STALE_AFTER_MS,
    type CookieRow
} from "../src/rcs/firefoxCookies";

const NOW = 1_800_000_000_000; // fixed clock
const usAgo = (ms: number): number => (NOW - ms) * 1000; // Firefox stores MICROseconds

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

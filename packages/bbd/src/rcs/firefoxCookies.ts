import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ensureOwnerOnlyDirectory, ownerOnlyFileStats } from "../core/ownerOnlyFs";

/**
 * Read the Google session cookies out of a logged-in Firefox profile, server-side.
 *
 * WHY THIS LIVES IN bbd. The old `com.gator.rcs-refresh` LaunchAgent scraped Firefox itself,
 * recovered an administrator token from the process table, and sent both over HTTP. That mixed
 * credential access with a broadly privileged transport and failed whenever process discovery did.
 *
 *  1. The phone could not ask for a re-auth. When RCS dropped, the app told the user to "visit the
 *     server dashboard" — a notification they could not act on from the device they were holding.
 *  2. That `ps` token scrape failed often: 644 of 1,891 recorded runs (34%) died with "no Gator
 *     local-auth token", i.e. a third of all refresh attempts never even reached the server.
 *
 * Doing the read in-process fixes both. The scheduled helper and the phone can only request the
 * fixed "refresh now" action; bbd reads the cookies on the Mac that already has them and hands
 * them straight to the loopback sidecar. Cookie values never cross either caller boundary.
 *
 * SECURITY: the values here are live Google account credentials. Nothing in this module ever
 * logs a value, and callers must keep them out of logs too. Only cookie NAMES are ever surfaced.
 */

/** Cookies Google requires for the account to be recognized (mirrors the sidecar's cookies.go). */
export const REQUIRED_COOKIES = ["SID", "HSID", "SSID", "OSID", "APISID", "SAPISID"] as const;

/**
 * The cookies that say WHICH Google sign-in a jar belongs to. Mirrors `materialCookies` in the
 * sidecar's cookies.go, in the same order (a test keeps the two lists equal). When any of these
 * changes, the sidecar treats the jar as a different Google session and reconnects. Cookies Google
 * renews by itself every few minutes, such as __Secure-1PSIDTS and SIDCC, are deliberately absent.
 */
export const IDENTITY_COOKIES = [
    "SID",
    "HSID",
    "SSID",
    "APISID",
    "SAPISID",
    "__Secure-1PSID",
    "__Secure-3PSID"
] as const;

/**
 * The one cookie whose staleness actually breaks the bridge. Firefox rotates it roughly every
 * 10 minutes while a Google tab is live; libgm has NO code to rotate it itself, so if the tab
 * wedges, the jar stops moving and every scrape after that ships a superseded value.
 */
export const ROTATING_COOKIE = "__Secure-1PSIDTS";

/**
 * How stale {@link ROTATING_COOKIE} may get before we call the Firefox session wedged. Firefox
 * re-sets it about every 10 minutes; 45 gives several missed rotations of slack so a laptop that
 * merely slept doesn't trip it. The profile tie-break ({@link isBetterProfile}) uses the same margin.
 */
export const STALE_AFTER_MS = 45 * 60_000;

/** Prefix of the private per-read copies of Firefox's cookie database. */
export const FIREFOX_COOKIE_SNAPSHOT_PREFIX = "gator-ffcookies-";

export interface CookieRow {
    name: string;
    value: string;
    /**
     * The Firefox host the cookie belongs to, such as ".google.com" or "messages.google.com".
     * Optional so hand-built rows still work; a row without one counts as "another Google host"
     * when copies of the same name are folded (see {@link foldCookies}).
     */
    host?: string;
    /** Firefox stores these in MICROseconds since epoch. */
    lastAccessedUs: number;
    creationTimeUs: number;
}

export interface CookieJar {
    /** name → value. Never log this. */
    cookies: Record<string, string>;
    /** Required cookie names that are absent (safe to log — names only). */
    missing: string[];
    /** Age of {@link ROTATING_COOKIE} in ms, or null when it is absent entirely. */
    rotatingAgeMs: number | null;
    /** True when the jar looks wedged — see {@link STALE_AFTER_MS}. */
    stale: boolean;
    /** Which profile directory it came from (path only, no values). */
    profile: string | null;
}

/** Default glob root for Firefox profiles on macOS. */
export function firefoxProfilesDir(home: string = os.homedir()): string {
    return path.join(home, "Library", "Application Support", "Firefox", "Profiles");
}

/**
 * Score a candidate jar by how many REQUIRED cookies it holds. Pure, so the
 * "which profile wins" rule is testable without a Firefox install. A user with several
 * profiles (or a stale logged-out one) must not have the empty profile win.
 */
export function scoreJar(cookies: Record<string, string>): number {
    return REQUIRED_COOKIES.filter(c => cookies[c] != null && cookies[c] !== "").length;
}

/** Build the `k=v; k=v` header the sidecar's /reauth-cookies expects. Never log the result. */
export function buildCookieHeader(cookies: Record<string, string>): string {
    return Object.entries(cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
}

/** messages.google.com is the site the RCS bridge stands in for, so its copy of a cookie counts most. */
function isMessagesHost(host: string | undefined): boolean {
    return host === "messages.google.com" || host === ".messages.google.com";
}

/** True when `candidate` should replace `current` as the copy kept for their shared name. */
function outranks(candidate: CookieRow, current: CookieRow): boolean {
    const candidateIsMessages = isMessagesHost(candidate.host);
    if (candidateIsMessages !== isMessagesHost(current.host)) return candidateIsMessages;
    return candidate.creationTimeUs > current.creationTimeUs;
}

/**
 * Keep ONE value per cookie name. Pure, and the only fold: the profile score and the final jar both
 * use it, so a profile is judged on exactly the cookies that would be sent.
 *
 * WHY A RULE IS NEEDED. Google gives some cookies a separate copy per site: mail.google.com,
 * myaccount.google.com and messages.google.com can each hold their own OSID. The old fold kept
 * whichever row SQLite happened to return last, so another site's copy could replace the one
 * messages.google.com uses. Now:
 *  1. a copy from messages.google.com beats a copy from any other google.com host;
 *  2. between copies of equal standing, the newest (latest creationTime) wins;
 *  3. on a full tie, the row read first is kept.
 * Copies from other hosts still count when messages.google.com has none, so this never loses a
 * cookie the old fold would have found.
 */
export function foldCookies(rows: readonly CookieRow[]): Record<string, string> {
    const kept = new Map<string, CookieRow>();
    for (const row of rows) {
        const current = kept.get(row.name);
        if (current === undefined || outranks(row, current)) kept.set(row.name, row);
    }
    const cookies: Record<string, string> = {};
    for (const [name, row] of kept) cookies[name] = row.value;
    return cookies;
}

/**
 * The latest time Firefox set or used {@link ROTATING_COOKIE} in these rows, in microseconds, or
 * null when there is none. The staleness check and the profile tie-break share it, so both judge
 * "is this sign-in still alive" the same way.
 */
function newestRotatingUs(rows: readonly CookieRow[]): number | null {
    const rotating = rows.filter(r => r.name === ROTATING_COOKIE);
    if (rotating.length === 0) return null;
    // Use the most recent of lastAccessed/creationTime: a re-set cookie gets a new creationTime,
    // while lastAccessed also moves on plain reads, so the max is the truest "Firefox is alive".
    return Math.max(...rotating.map(r => Math.max(r.lastAccessedUs, r.creationTimeUs)));
}

/** What the profile sweep compares between Firefox profiles. */
export interface ProfileRank {
    /** How many REQUIRED cookies the profile holds (see {@link scoreJar}). */
    score: number;
    /** When its {@link ROTATING_COOKIE} was last set or used, in microseconds; null when it has none. */
    rotatingUs: number | null;
}

/**
 * True when `candidate` should replace `best` as the profile to read. Pure, so the rule is
 * testable without a Firefox install.
 *
 * The profile holding more required cookies wins. When two hold the same number (say an old profile
 * that is still signed in next to the one the server uses), the candidate wins only when its rotating
 * cookie moved more than {@link STALE_AFTER_MS} later than the other's. Firefox renews and sends that
 * cookie only while Google pages are in use in that profile, so once a profile has been idle that
 * long, one in use is that far ahead of it. A rotating cookie of any age beats none. Otherwise the
 * profile found first is kept, as before.
 *
 * WHY NOT SIMPLY THE NEWEST. Two profiles in use at the same time both move their rotating cookie
 * every few minutes, so "newest" could pick a different one on each refresh. Two sign-ins never share
 * identity cookies, so every switch would make the sidecar reconnect and bbd log a sign-in warning.
 */
export function isBetterProfile(candidate: ProfileRank, best: ProfileRank): boolean {
    if (candidate.score !== best.score) return candidate.score > best.score;
    if (candidate.rotatingUs === null) return false;
    if (best.rotatingUs === null) return true;
    // rotatingUs is in microseconds and STALE_AFTER_MS in milliseconds.
    return candidate.rotatingUs - best.rotatingUs > STALE_AFTER_MS * 1000;
}

/**
 * Turn raw rows into a {@link CookieJar}, including the freshness verdict. Pure — this is the
 * half worth testing, since the staleness rule is what decides whether we nudge Firefox.
 */
export function assessJar(rows: readonly CookieRow[], nowMs: number, profile: string | null): CookieJar {
    const cookies = foldCookies(rows);
    const newestUs = newestRotatingUs(rows);
    const rotatingAgeMs = newestUs === null ? null : Math.max(0, nowMs - Math.floor(newestUs / 1000));
    return {
        cookies,
        missing: REQUIRED_COOKIES.filter(c => !cookies[c]),
        rotatingAgeMs,
        // An ABSENT rotating cookie is not "stale" — that is a not-signed-in jar, which `missing`
        // already describes. Only a present-but-frozen one means the Firefox session is wedged.
        stale: rotatingAgeMs != null && rotatingAgeMs > STALE_AFTER_MS,
        profile
    };
}

/** One row of Firefox's moz_cookies table, as {@link readFirefoxGoogleCookies} selects it. */
interface MozCookieRow {
    name: string;
    value: string;
    host: string;
    lastAccessed: number;
    creationTime: number;
}

/**
 * Read the best available Google cookie jar from disk. Returns a jar with `missing` populated
 * (and empty cookies) when nothing usable is found — never throws for the ordinary "Firefox is
 * closed / not logged in" cases, because this runs on a user-triggered path.
 */
export function readFirefoxGoogleCookies(opts: {
    profilesDir?: string;
    nowMs?: number;
    privateTemporaryDirectory: string;
}): CookieJar {
    const dir = opts.profilesDir ?? firefoxProfilesDir();
    const nowMs = opts.nowMs ?? Date.now();
    const privateTemporaryDirectory = opts.privateTemporaryDirectory;
    type ScoredCookieJar = ProfileRank & { rows: CookieRow[]; profile: string };
    let best: ScoredCookieJar | null = null;

    const inspectProfile = (entry: string): ScoredCookieJar | null => {
        const db = path.join(dir, entry, "cookies.sqlite");
        if (!fs.existsSync(db)) return null;
        // COPY beneath this daemon's owner-only userData scratch root before reading: Firefox holds
        // the live DB open with WAL, and opening it in place can block or read a torn state. The
        // -wal/-shm siblings must come along or recent writes are invisible.
        const temporaryRoot = ensureOwnerOnlyDirectory(privateTemporaryDirectory);
        const tmp = fs.mkdtempSync(path.join(temporaryRoot.path, FIREFOX_COOKIE_SNAPSHOT_PREFIX));
        let cleanupPath = tmp;
        let candidate: ScoredCookieJar | null = null;
        try {
            const snapshotDirectory = ensureOwnerOnlyDirectory(tmp);
            cleanupPath = snapshotDirectory.path;
            const copySnapshotFile = (source: string, fileName: string): void => {
                fs.copyFileSync(
                    source,
                    path.join(snapshotDirectory.path, fileName),
                    fs.constants.COPYFILE_EXCL
                );
                if (!ownerOnlyFileStats(snapshotDirectory, fileName)) {
                    throw new Error("Firefox cookie snapshot disappeared while it was secured");
                }
            };

            const snapshotName = "cookies.sqlite";
            const dst = path.join(snapshotDirectory.path, snapshotName);
            copySnapshotFile(db, snapshotName);
            for (const ext of ["-wal", "-shm"]) {
                if (fs.existsSync(db + ext)) copySnapshotFile(db + ext, snapshotName + ext);
            }
            const sqlite = new Database(dst, { readonly: true });
            try {
                // Only Firefox's DEFAULT cookie store, where originAttributes is ''. Container tabs,
                // partitioned third-party copies and private windows each keep their own separate
                // cookies (the first two are marked there, e.g. '^userContextId=1'; private ones never
                // reach this file), and those can hold a different Google sign-in. So the server's
                // messages.google.com tab must be a normal tab.
                // The parentheses matter: without them, AND would apply to the first host test only.
                const rows = sqlite
                    .prepare(
                        "SELECT name, value, host, lastAccessed, creationTime FROM moz_cookies " +
                            "WHERE originAttributes = '' AND (host = 'google.com' OR host LIKE '%.google.com')"
                    )
                    .all() as MozCookieRow[];
                const mapped: CookieRow[] = rows.map(r => ({
                    name: r.name,
                    value: r.value,
                    host: r.host,
                    lastAccessedUs: Number(r.lastAccessed) || 0,
                    creationTimeUs: Number(r.creationTime) || 0
                }));
                candidate = {
                    rows: mapped,
                    score: scoreJar(foldCookies(mapped)),
                    rotatingUs: newestRotatingUs(mapped),
                    profile: entry
                };
            } finally {
                sqlite.close();
            }
        } catch {
            // A locked or corrupt profile must never kill the sweep — try the next one.
        } finally {
            fs.rmSync(cleanupPath, { recursive: true, force: true });
        }
        return candidate;
    };

    let profiles: fs.Dir;
    try {
        profiles = fs.opendirSync(dir, { bufferSize: 1 });
    } catch {
        return assessJar([], nowMs, null);
    }

    let scanFailure: unknown;
    let scanFailed = false;
    let enumerationFailed = false;
    try {
        while (true) {
            let profile: fs.Dirent | null;
            try {
                profile = profiles.readSync();
            } catch (error) {
                scanFailure = error;
                scanFailed = true;
                enumerationFailed = true;
                break;
            }
            if (!profile) break;
            const candidate = inspectProfile(profile.name);
            if (candidate && (!best || isBetterProfile(candidate, best))) best = candidate;
        }
    } catch (error) {
        scanFailure = error;
        scanFailed = true;
    }
    try {
        profiles.closeSync();
    } catch (error) {
        if (!scanFailed) {
            scanFailure = error;
            scanFailed = true;
        }
    }
    if (scanFailed) {
        if (enumerationFailed) return assessJar([], nowMs, null);
        throw scanFailure;
    }

    return best ? assessJar(best.rows, nowMs, best.profile) : assessJar([], nowMs, null);
}

/**
 * Delete copies of Firefox's cookie jar that an earlier crash left under the private temporary
 * directory. Only entries with the exact prefix are touched. Returns how many were removed; every
 * failure is swallowed because a sweep must never stop the daemon from starting.
 */
export function sweepOrphanedFirefoxCookieSnapshots(privateTemporaryDirectory: string): number {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(privateTemporaryDirectory, { withFileTypes: true });
    } catch {
        return 0;
    }
    let removed = 0;
    for (const entry of entries) {
        if (!entry.name.startsWith(FIREFOX_COOKIE_SNAPSHOT_PREFIX)) continue;
        try {
            fs.rmSync(path.join(privateTemporaryDirectory, entry.name), { recursive: true, force: true });
            removed += 1;
        } catch {
            // A busy or vanished entry is left for the next start.
        }
    }
    return removed;
}

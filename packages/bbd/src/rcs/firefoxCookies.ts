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
 * The one cookie whose staleness actually breaks the bridge. Firefox rotates it roughly every
 * 10 minutes while a Google tab is live; libgm has NO code to rotate it itself, so if the tab
 * wedges, the jar stops moving and every scrape after that ships a superseded value.
 */
export const ROTATING_COOKIE = "__Secure-1PSIDTS";

/**
 * How stale {@link ROTATING_COOKIE} may get before we call the Firefox session wedged. Firefox
 * re-sets it about every 10 minutes; 45 gives several missed rotations of slack so a laptop that
 * merely slept doesn't trip it.
 */
export const STALE_AFTER_MS = 45 * 60_000;

export interface CookieRow {
    name: string;
    value: string;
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

/**
 * Turn raw rows into a {@link CookieJar}, including the freshness verdict. Pure — this is the
 * half worth testing, since the staleness rule is what decides whether we nudge Firefox.
 */
export function assessJar(rows: readonly CookieRow[], nowMs: number, profile: string | null): CookieJar {
    const cookies: Record<string, string> = {};
    for (const r of rows) cookies[r.name] = r.value; // last write wins per name
    const rotating = rows.filter(r => r.name === ROTATING_COOKIE);
    // Use the most recent of lastAccessed/creationTime: a re-set cookie gets a new creationTime,
    // while lastAccessed also moves on plain reads, so the max is the truest "Firefox is alive".
    let rotatingAgeMs: number | null = null;
    if (rotating.length > 0) {
        const newestUs = Math.max(...rotating.map(r => Math.max(r.lastAccessedUs, r.creationTimeUs)));
        rotatingAgeMs = Math.max(0, nowMs - Math.floor(newestUs / 1000));
    }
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
    type ScoredCookieJar = { rows: CookieRow[]; score: number; profile: string };
    let best: ScoredCookieJar | null = null;

    const inspectProfile = (entry: string): ScoredCookieJar | null => {
        const db = path.join(dir, entry, "cookies.sqlite");
        if (!fs.existsSync(db)) return null;
        // COPY beneath this daemon's owner-only userData scratch root before reading: Firefox holds
        // the live DB open with WAL, and opening it in place can block or read a torn state. The
        // -wal/-shm siblings must come along or recent writes are invisible.
        const temporaryRoot = ensureOwnerOnlyDirectory(privateTemporaryDirectory);
        const tmp = fs.mkdtempSync(path.join(temporaryRoot.path, "gator-ffcookies-"));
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
                const rows = sqlite
                    .prepare(
                        "SELECT name, value, lastAccessed, creationTime FROM moz_cookies " +
                            "WHERE host = 'google.com' OR host LIKE '%.google.com'"
                    )
                    .all() as { name: string; value: string; lastAccessed: number; creationTime: number }[];
                const mapped: CookieRow[] = rows.map(r => ({
                    name: r.name,
                    value: r.value,
                    lastAccessedUs: Number(r.lastAccessed) || 0,
                    creationTimeUs: Number(r.creationTime) || 0
                }));
                const cookies: Record<string, string> = {};
                for (const r of mapped) cookies[r.name] = r.value;
                const score = scoreJar(cookies);
                candidate = { rows: mapped, score, profile: entry };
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
            if (candidate && (!best || candidate.score > best.score)) best = candidate;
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

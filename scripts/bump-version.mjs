// Bump the Gator patch version so every packaged DMG gets a unique version number.
//
// electron-builder reads the version from packages/server/package.json (that value names the
// DMG, e.g. Gator-2.0.1-arm64.dmg). We keep EVERY workspace package.json (root, server, ui, bbd,
// protocol) in LOCKSTEP with it so nothing drifts apart. The first file in VERSION_FILES is the
// source of truth: its version is bumped, and the SAME new version is written to every file in
// the list. (bbd/protocol were formerly frozen at 0.0.0; they now track the shared version too.)
//
// Called at the start of every DMG-producing entry point: root `build`, root `release`, and
// build-x64.sh. The pure helpers below are exported so scripts/bump-version.test.mjs can cover
// them without touching the real package.json files.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The package.json files whose `version` we keep identical, in priority order. The FIRST entry
 * is the source of truth for the current version; the bumped value is written to all of them.
 */
export const VERSION_FILES = [
    new URL("../package.json", import.meta.url),
    new URL("../packages/server/package.json", import.meta.url),
    new URL("../packages/ui/package.json", import.meta.url),
    new URL("../packages/bbd/package.json", import.meta.url),
    new URL("../packages/protocol/package.json", import.meta.url)
];

/** Bump the patch component of a plain `X.Y.Z` semver string. Throws on anything else. */
export function nextPatch(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match) throw new Error(`bump-version: not a plain X.Y.Z version: "${version}"`);
    const [, major, minor, patch] = match;
    return `${major}.${minor}.${Number(patch) + 1}`;
}

/**
 * Read the current version from the first file, bump its patch, and write that same new version
 * back to EVERY file so they stay in lockstep (self-healing: even if the files started out of
 * sync, they end identical). `read`/`write` are injectable so tests can run in memory. Returns
 * `{ from, to }`.
 */
export function bumpVersionFiles(files, read = readFileSync, write = writeFileSync) {
    const pkgs = files.map(f => JSON.parse(read(f, "utf8")));
    const from = pkgs[0].version;
    const to = nextPatch(from);
    files.forEach((f, i) => {
        pkgs[i].version = to;
        write(f, `${JSON.stringify(pkgs[i], null, 2)}\n`);
    });
    return { from, to };
}

// Run the bump only when invoked directly (`node scripts/bump-version.mjs`), never on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const { from, to } = bumpVersionFiles(VERSION_FILES);
    console.log(`[bump-version] Gator ${from} -> ${to} (all ${VERSION_FILES.length} package.json in lockstep)`);
}

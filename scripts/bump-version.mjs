// Explicitly prepare one release version. Artifact builds never call this file: they consume
// the version already present in a reviewed commit. The release operator runs
// `npm run release:version` for the next patch, or
// `npm run release:version -- 2.1.0` for an explicit plain-semver version.
//
// electron-builder reads packages/server/package.json, while the daemon and workspace packages
// report their own manifest versions. Keep all six manifests plus their package-lock entries in
// lockstep so the reviewed version change is complete and a following `npm ci` stays reproducible.
// Only the version values change; each manifest keeps its own formatting.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const VERSION_TARGETS = [
    { file: new URL("../package.json", import.meta.url), lockKey: "" },
    { file: new URL("../packages/server/package.json", import.meta.url), lockKey: "packages/server" },
    { file: new URL("../packages/ui/package.json", import.meta.url), lockKey: "packages/ui" },
    { file: new URL("../packages/bbd/package.json", import.meta.url), lockKey: "packages/bbd" },
    {
        file: new URL("../packages/admin-contract/package.json", import.meta.url),
        lockKey: "packages/admin-contract"
    },
    { file: new URL("../packages/protocol/package.json", import.meta.url), lockKey: "packages/protocol" }
];

// Retain this small public list for tooling/tests that only need the manifest paths.
export const VERSION_FILES = VERSION_TARGETS.map(target => target.file);
export const LOCKFILE = new URL("../package-lock.json", import.meta.url);

function versionParts(version) {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
    if (!match) throw new Error(`release:version: not a plain X.Y.Z version: "${version}"`);
    // SemVer does not impose JavaScript's 53-bit Number ceiling on numeric identifiers.
    // BigInt keeps comparison and patch increments exact even for unusually large versions.
    return match.slice(1).map(BigInt);
}

/** Bump the patch component of a plain `X.Y.Z` semver string. */
export function nextPatch(version) {
    const [major, minor, patch] = versionParts(version);
    return `${major}.${minor}.${patch + 1n}`;
}

function compareVersions(left, right) {
    const a = versionParts(left);
    const b = versionParts(right);
    for (let index = 0; index < a.length; index += 1) {
        if (a[index] < b[index]) return -1;
        if (a[index] > b[index]) return 1;
    }
    return 0;
}

/**
 * Change only the top-level version value in a manifest's text, so its indentation and one-line
 * arrays stay exactly as they were. It edits the first line that starts with a "version" key, then
 * parses the result: anything other than the original with only its top-level version set to `to`
 * (for example because that line was a nested version) is refused with an error.
 */
function setManifestVersion(source, to, label) {
    const updated = source.replace(/^(\s*"version"\s*:\s*)"[^"]*"/m, (_match, prefix) => prefix + JSON.stringify(to));
    // Spreading keeps the original key order, so the two JSON strings below can be compared directly.
    const expected = { ...JSON.parse(source), version: to };
    if (JSON.stringify(JSON.parse(updated)) !== JSON.stringify(expected)) {
        throw new Error(`release:version: could not change only the top-level version in ${label}`);
    }
    return updated;
}

/**
 * Update every intended release manifest and its lockfile entry after validating all inputs.
 * `read`/`write` and the target paths are injectable so tests never touch real manifests.
 * Omitting `requestedVersion` advances the root patch; passing one supports deliberate
 * major/minor releases. Repeating an already-complete explicit version is a no-op.
 */
export function updateReleaseVersion({
    requestedVersion,
    targets = VERSION_TARGETS,
    lockFile = LOCKFILE,
    read = readFileSync,
    write = writeFileSync
} = {}) {
    if (targets.length === 0) throw new Error("release:version: no version targets configured");

    const originalManifests = targets.map(target => read(target.file, "utf8"));
    const manifests = originalManifests.map((source, index) => {
        const manifest = JSON.parse(source);
        if (typeof manifest.version !== "string") {
            throw new Error(`release:version: target ${String(targets[index].file)} has no version`);
        }
        versionParts(manifest.version);
        return manifest;
    });

    const originalLock = read(lockFile, "utf8");
    const lock = JSON.parse(originalLock);
    if (typeof lock.version !== "string") {
        throw new Error("release:version: package-lock.json has no top-level version");
    }
    versionParts(lock.version);
    if (!lock.packages || typeof lock.packages !== "object") {
        throw new Error("release:version: package-lock.json has no packages map");
    }
    for (const target of targets) {
        const entry = lock.packages[target.lockKey];
        if (!entry || typeof entry.version !== "string") {
            throw new Error(`release:version: package-lock.json is missing ${target.lockKey || "the root package"}`);
        }
        versionParts(entry.version);
    }

    const from = manifests[0].version;
    const startingVersions = [
        ...manifests.map((manifest, index) => ({
            source: String(targets[index].file),
            version: manifest.version
        })),
        { source: `${String(lockFile)}#version`, version: lock.version },
        ...targets.map(target => ({
            source: `${String(lockFile)}#packages[${JSON.stringify(target.lockKey)}]`,
            version: lock.packages[target.lockKey].version
        }))
    ];
    const drifted = startingVersions.filter(entry => entry.version !== from);
    if (drifted.length > 0) {
        const details = drifted.map(entry => `${entry.source}=${entry.version}`).join(", ");
        throw new Error(`release:version: starting versions are out of lockstep with ${from}: ${details}`);
    }

    const to = requestedVersion === undefined ? nextPatch(from) : requestedVersion;
    versionParts(to);
    if (compareVersions(to, from) < 0) {
        throw new Error(`release:version: refusing to move backwards from ${from} to ${to}`);
    }

    lock.version = to;
    for (const target of targets) lock.packages[target.lockKey].version = to;

    // Render every file before the first write, so a refused manifest leaves nothing half-done.
    const rendered = [
        ...originalManifests.map((source, index) => setManifestVersion(source, to, String(targets[index].file))),
        // package-lock.json is npm's own 2-space JSON with a final newline, so re-rendering it keeps that format.
        `${JSON.stringify(lock, null, 2)}\n`
    ];
    const originals = [...originalManifests, originalLock];
    const files = [...targets.map(target => target.file), lockFile];
    let changedFiles = 0;
    const attempted = [];
    try {
        for (let index = 0; index < files.length; index += 1) {
            if (rendered[index] === originals[index]) continue;
            attempted.push(index);
            write(files[index], rendered[index]);
            changedFiles += 1;
        }
    } catch (writeError) {
        const rollbackErrors = [];
        for (const index of attempted.toReversed()) {
            try {
                write(files[index], originals[index]);
            } catch (rollbackError) {
                rollbackErrors.push(rollbackError);
            }
        }
        if (rollbackErrors.length > 0) {
            throw new AggregateError(
                [writeError, ...rollbackErrors],
                "release:version: write failed and rollback was incomplete"
            );
        }
        throw writeError;
    }

    return { from, to, changedFiles };
}

// Importing this module is side-effect free. Only the explicit release command reaches this block.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const args = process.argv.slice(2);
    if (args.length > 1) throw new Error("release:version: expected at most one X.Y.Z argument");
    const { from, to, changedFiles } = updateReleaseVersion({ requestedVersion: args[0] });
    console.log(`[release:version] Gator ${from} -> ${to}; updated ${changedFiles} reviewed version files`);
    console.log("[release:version] Review the diff, then commit and tag it before building artifacts.");
}

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const {
    BUILD_METADATA_FILE,
    WORKSPACE_MANIFESTS,
    createBuildMetadata,
    loadReviewedBuildInputs,
    normalizeArchitecture,
    normalizedBuildTime,
    resolveGitSourceIdentity,
    validateBuildMetadata,
    validateReviewedBuildInputs,
    writeMetadataAtomically,
    writePackagedBuildMetadata
} = require("../packages/server/scripts/build-metadata.js");

const temporaryRoots = [];
const COMMIT = "a".repeat(40);
const VERSION = "2.0.15";
const NODE_VERSION = fs.readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
const ELECTRON_VERSION = "45.6.1";

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function reviewedFixture(overrides = {}) {
    const manifests = WORKSPACE_MANIFESTS.map(entry => ({
        ...entry,
        manifest: {
            name: entry.name,
            version: VERSION,
            ...(entry.name === "server" ? { devDependencies: { electron: ELECTRON_VERSION } } : {})
        }
    }));
    const lockfile = {
        version: VERSION,
        packages: Object.fromEntries(WORKSPACE_MANIFESTS.map(entry => [entry.lockKey, { version: VERSION }]))
    };
    return {
        manifests,
        lockfile,
        nvmrc: `${NODE_VERSION}\n`,
        configuredElectronVersion: ELECTRON_VERSION,
        ...overrides
    };
}

function metadata(overrides = {}) {
    return createBuildMetadata({
        version: VERSION,
        commit: COMMIT,
        sourceDirty: false,
        architecture: "arm64",
        nodeVersion: NODE_VERSION,
        reviewedNodeVersion: NODE_VERSION,
        electronVersion: ELECTRON_VERSION,
        reviewedElectronVersion: ELECTRON_VERSION,
        sourceDateEpoch: "1700000000",
        ...overrides
    });
}

test("reviewed manifests, lock entries, .nvmrc, and Electron config resolve one toolchain", () => {
    assert.deepEqual(validateReviewedBuildInputs(reviewedFixture()), {
        version: VERSION,
        reviewedNodeVersion: NODE_VERSION,
        reviewedElectronVersion: ELECTRON_VERSION
    });

    // The real manifests carry whatever release version was last prepared, so this half compares
    // with the root manifest rather than the fixture's version.
    const rootVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    const actual = loadReviewedBuildInputs({ configuredElectronVersion: ELECTRON_VERSION });
    assert.deepEqual(actual, {
        version: rootVersion,
        reviewedNodeVersion: NODE_VERSION,
        reviewedElectronVersion: ELECTRON_VERSION
    });
});

test("reviewed input validation rejects version drift, ranges, and incomplete inventory", () => {
    const drifted = reviewedFixture();
    drifted.manifests[2].manifest.version = "2.0.16";
    assert.throws(() => validateReviewedBuildInputs(drifted), /ui package version is not in lockstep/);

    const rangedElectron = reviewedFixture();
    rangedElectron.manifests.find(entry => entry.name === "server").manifest.devDependencies.electron = "^45.6.1";
    assert.throws(() => validateReviewedBuildInputs(rangedElectron), /exact X\.Y\.Z/);

    const driftedLock = reviewedFixture();
    driftedLock.lockfile.packages["packages/bbd"].version = "2.0.16";
    assert.throws(() => validateReviewedBuildInputs(driftedLock), /package-lock packages\/bbd version/);

    const reordered = reviewedFixture();
    [reordered.manifests[0], reordered.manifests[1]] = [reordered.manifests[1], reordered.manifests[0]];
    assert.throws(() => validateReviewedBuildInputs(reordered), /inventory is out of order/);
});

test("metadata is canonical, ARM64-only, and reproducible under SOURCE_DATE_EPOCH", () => {
    assert.deepEqual(metadata(), {
        schemaVersion: 1,
        product: "Gator",
        version: VERSION,
        commit: COMMIT,
        sourceDirty: false,
        architecture: "arm64",
        toolchain: {
            node: NODE_VERSION,
            electron: ELECTRON_VERSION
        },
        buildTime: "2023-11-14T22:13:20.000Z",
        buildTimeSource: "source-date-epoch"
    });
    assert.equal(normalizeArchitecture(3), "arm64");
    assert.throws(() => normalizeArchitecture(1), /only arm64 artifacts/);
    assert.throws(() => normalizeArchitecture("x64"), /only arm64 artifacts/);
    assert.deepEqual(normalizedBuildTime({ now: () => 1700000000789 }), {
        buildTime: "2023-11-14T22:13:20.000Z",
        buildTimeSource: "clock"
    });
});

test("metadata rejects unreviewed commits, architectures, versions, toolchains, times, and fields", () => {
    assert.throws(() => metadata({ commit: "short" }), /full hexadecimal object ID/);
    assert.throws(() => metadata({ architecture: 1 }), /only arm64 artifacts/);
    assert.throws(() => metadata({ architecture: "x64" }), /only arm64 artifacts/);
    assert.throws(() => metadata({ architecture: "ia32" }), /only arm64 artifacts/);
    assert.throws(() => metadata({ version: "2.0.15-beta" }), /exact X\.Y\.Z/);
    assert.throws(() => metadata({ nodeVersion: "24.20.0" }), /does not match reviewed/);
    assert.throws(() => metadata({ electronVersion: "42.10.2" }), /does not match reviewed/);
    assert.throws(() => metadata({ sourceDateEpoch: "-1" }), /non-negative integer seconds/);
    assert.throws(() => metadata({ sourceDirty: "false" }), /must be a boolean/);
    assert.throws(() => validateBuildMetadata({ ...metadata(), hostPath: "/Users/private/repo" }), /unreviewed fields/);
    assert.throws(() => validateBuildMetadata({ ...metadata(), buildTime: "not-a-date" }), /canonical UTC/);
    assert.throws(() => validateBuildMetadata({ ...metadata(), commit: COMMIT.toUpperCase() }), /canonical lowercase/);
    assert.throws(() => validateBuildMetadata({ ...metadata(), architecture: 3 }), /canonical string/);
});

test("Git provenance records dirty state without forwarding shell secrets", () => {
    const calls = [];
    const result = resolveGitSourceIdentity({
        repoRoot: "/reviewed/repository",
        environment: {
            PATH: "/usr/bin:/bin",
            HOME: "/Users/reviewer",
            BBD_PASSWORD: "must-not-reach-git"
        },
        run: (command, args, options) => {
            calls.push({ command, args, options });
            return args[0] === "rev-parse" ? `${COMMIT}\n` : " M package.json\n";
        }
    });

    assert.deepEqual(result, { commit: COMMIT, sourceDirty: true });
    assert.deepEqual(
        calls.map(call => call.args),
        [
            ["rev-parse", "--verify", "HEAD"],
            ["status", "--porcelain=v1", "--untracked-files=all"]
        ]
    );
    assert.ok(calls.every(call => call.options.env.BBD_PASSWORD === undefined));
});

test("afterPack writes only allowlisted metadata before signing without source mutation", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-build-metadata-test-"));
    temporaryRoots.push(root);
    const appOutDir = path.join(root, "mac-arm64");
    const privateCanary = "BUILD_METADATA_SECRET_CANARY_8f13";
    const logs = [];
    const context = {
        arch: 3,
        appOutDir,
        packager: {
            appInfo: { version: VERSION, productName: "Gator", productFilename: "Gator" },
            config: { electronVersion: ELECTRON_VERSION }
        }
    };

    const result = writePackagedBuildMetadata(context, {
        loadInputs: () => ({
            version: VERSION,
            reviewedNodeVersion: NODE_VERSION,
            reviewedElectronVersion: ELECTRON_VERSION
        }),
        resolveSourceIdentity: () => ({ commit: COMMIT, sourceDirty: false }),
        nodeVersion: NODE_VERSION,
        environment: {
            SOURCE_DATE_EPOCH: "1700000000",
            BBD_PASSWORD: privateCanary,
            CSC_KEY_PASSWORD: privateCanary,
            HOME: root
        },
        log: line => logs.push(line)
    });

    assert.deepEqual(result, metadata());
    const output = path.join(appOutDir, "Gator.app", "Contents", "Resources", BUILD_METADATA_FILE);
    const rendered = readFileSync(output, "utf8");
    assert.deepEqual(JSON.parse(rendered), metadata());
    assert.equal(fs.statSync(output).mode & 0o777, 0o644);
    assert.equal(rendered.includes(privateCanary), false);
    assert.equal(rendered.includes(root), false, "metadata must not embed a host path");
    assert.deepEqual(logs, [`[build-metadata] embedded schema=1 arch=arm64 commit=${COMMIT}`]);
    assert.equal(fs.existsSync(`${output}.${process.pid}.tmp`), false);
});

test("atomic metadata writes do not delete a temporary path they did not create", () => {
    let unlinkCalls = 0;
    const collision = Object.assign(new Error("temporary path already exists"), { code: "EEXIST" });
    const fileSystem = {
        mkdirSync() {},
        writeFileSync() {
            throw collision;
        },
        unlinkSync() {
            unlinkCalls += 1;
        }
    };

    assert.throws(
        () => writeMetadataAtomically("/private/tmp/Gator.app/metadata.json", metadata(), fileSystem),
        error => error === collision
    );
    assert.equal(unlinkCalls, 0);
});

test("Electron packaging resolves the metadata hooks and targets only ARM64", () => {
    // Load the config as the ad-hoc profile, so a GATOR_SIGNING_PROFILE left in the shell that
    // runs the tests cannot make it throw.
    const previousProfile = process.env.GATOR_SIGNING_PROFILE;
    const previousSignId = process.env.GATOR_SIGN_ID;
    process.env.GATOR_SIGNING_PROFILE = "local-compatible";
    process.env.GATOR_SIGN_ID = "-";
    let base;
    try {
        base = require("../packages/server/scripts/electron-builder-config.js");
    } finally {
        if (previousProfile === undefined) delete process.env.GATOR_SIGNING_PROFILE;
        else process.env.GATOR_SIGNING_PROFILE = previousProfile;
        if (previousSignId === undefined) delete process.env.GATOR_SIGN_ID;
        else process.env.GATOR_SIGN_ID = previousSignId;
    }

    assert.equal(base.afterPack, "./scripts/build-metadata.js");
    assert.equal(base.afterSign, "./scripts/adhoc-sign.js");
    assert.deepEqual(base.mac.target, [{ target: "dmg", arch: ["arm64"] }]);
    const resolvedHook = require("../packages/server/scripts/build-metadata.js");
    assert.equal(typeof resolvedHook, "function");
    assert.equal(resolvedHook, writePackagedBuildMetadata);
});

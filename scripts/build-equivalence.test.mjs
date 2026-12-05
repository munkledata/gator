import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
    compareArtifactDirectories,
    createArtifactManifest,
    normalizeArtifactFile,
    proveTwoBuildEquivalence
} from "./build-equivalence.mjs";

const require = createRequire(import.meta.url);
const { BUILD_METADATA_FILE, createBuildMetadata } = require("../packages/server/scripts/build-metadata.js");

const temporaryRoots = [];
const COMMIT = "b".repeat(40);
const VERSION = "2.0.15";
const NODE_VERSION = fs.readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
const ELECTRON_VERSION = "42.8.0";

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temporaryRoots.push(root);
    return root;
}

function buildMetadata(overrides = {}) {
    return createBuildMetadata({
        version: VERSION,
        commit: COMMIT,
        sourceDirty: false,
        architecture: "arm64",
        nodeVersion: NODE_VERSION,
        reviewedNodeVersion: NODE_VERSION,
        electronVersion: ELECTRON_VERSION,
        reviewedElectronVersion: ELECTRON_VERSION,
        now: () => 1700000000000,
        ...overrides
    });
}

function writeApp(app, { metadata = buildMetadata(), payload = "same payload", linkTarget = "A" } = {}) {
    const resources = path.join(app, "Contents", "Resources");
    const versions = path.join(app, "Contents", "Frameworks", "Example.framework", "Versions");
    fs.mkdirSync(resources, { recursive: true });
    fs.mkdirSync(path.join(versions, "A"), { recursive: true });
    fs.writeFileSync(path.join(resources, BUILD_METADATA_FILE), `${JSON.stringify(metadata, null, 2)}\n`, {
        mode: 0o644
    });
    fs.writeFileSync(path.join(resources, "payload.txt"), payload, { mode: 0o644 });
    fs.writeFileSync(path.join(versions, "A", "Example"), "framework bytes", { mode: 0o755 });
    fs.symlinkSync(linkTarget, path.join(versions, "Current"));
}

function renderMetadata(value) {
    return Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
}

function reviewedInputs() {
    return {
        version: VERSION,
        reviewedNodeVersion: NODE_VERSION,
        reviewedElectronVersion: ELECTRON_VERSION
    };
}

function createProofRepository(prefix) {
    const root = temporaryRoot(prefix);
    const repoRoot = path.join(root, "repo");
    const packagedApp = path.join(repoRoot, "packages", "server", "releases", "mac-arm64", "Gator.app");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.writeFileSync(
        path.join(repoRoot, "package.json"),
        JSON.stringify({
            scripts: {
                "package:smoke": "electron-builder build --dir --mac --arm64 --publish never",
                "build:equivalence": "node ./scripts/build-equivalence.mjs"
            }
        })
    );
    return { repoRoot, packagedApp };
}

function cleanGitResult(args, _options) {
    if (args[0] === "status") return "";
    if (args[0] === "rev-parse") return `${COMMIT}\n`;
    if (args[0] === "show") return "1700000000\n";
    throw new Error("unexpected git call");
}

test("artifact manifests hash file contents and symlink targets while ignoring timestamps and roots", () => {
    const root = temporaryRoot("gator-equivalence-manifest-");
    const first = path.join(root, "private-host-path-one", "Gator.app");
    const second = path.join(root, "private-host-path-two", "Gator.app");
    writeApp(first, { metadata: buildMetadata({ now: () => 1700000000123 }) });
    writeApp(second, { metadata: buildMetadata({ now: () => 1800000000987 }) });
    fs.utimesSync(path.join(first, "Contents", "Resources", "payload.txt"), new Date(1_000), new Date(2_000));
    fs.utimesSync(path.join(second, "Contents", "Resources", "payload.txt"), new Date(3_000), new Date(4_000));

    const result = compareArtifactDirectories(first, second);
    assert.equal(result.equivalent, true);
    assert.match(result.manifestSha256, /^[0-9a-f]{64}$/);
    const rendered = JSON.stringify(createArtifactManifest(first));
    assert.equal(rendered.includes(root), false, "manifest must contain relative paths only");
    assert.match(rendered, /"kind":"symlink","target":"A"/);
    assert.match(rendered, /"mode":"755"/);
});

test("normalization changes only the declared metadata build-time field", () => {
    const first = renderMetadata(buildMetadata({ now: () => 1700000000000 }));
    const second = renderMetadata(buildMetadata({ now: () => 1800000000000 }));
    assert.deepEqual(normalizeArtifactFile(`Contents/Resources/${BUILD_METADATA_FILE}`, first),
        normalizeArtifactFile(`Contents/Resources/${BUILD_METADATA_FILE}`, second));

    const changedCommit = renderMetadata(buildMetadata({ commit: "c".repeat(40) }));
    assert.notDeepEqual(
        normalizeArtifactFile(`Contents/Resources/${BUILD_METADATA_FILE}`, first),
        normalizeArtifactFile(`Contents/Resources/${BUILD_METADATA_FILE}`, changedCommit)
    );
    assert.strictEqual(normalizeArtifactFile("Contents/Resources/other.json", first), first);

    const reformatted = Buffer.from(JSON.stringify(buildMetadata()));
    assert.throws(
        () => normalizeArtifactFile(`Contents/Resources/${BUILD_METADATA_FILE}`, reformatted),
        /canonical JSON serialization/
    );
});

test("any other file, mode, symlink, or metadata difference fails with relative paths", () => {
    const root = temporaryRoot("gator-equivalence-difference-");
    const baseline = path.join(root, "baseline.app");
    writeApp(baseline);

    const payloadChanged = path.join(root, "payload-changed.app");
    writeApp(payloadChanged, { payload: "changed payload" });
    assert.throws(
        () => compareArtifactDirectories(baseline, payloadChanged),
        /Contents\/Resources\/payload\.txt/
    );

    const linkChanged = path.join(root, "link-changed.app");
    writeApp(linkChanged, { linkTarget: "B" });
    assert.throws(
        () => compareArtifactDirectories(baseline, linkChanged),
        /Example\.framework\/Versions\/Current/
    );

    const metadataChanged = path.join(root, "metadata-changed.app");
    writeApp(metadataChanged, { metadata: buildMetadata({ sourceDirty: true }) });
    assert.throws(
        () => compareArtifactDirectories(baseline, metadataChanged),
        new RegExp(BUILD_METADATA_FILE.replace(".", "\\."))
    );

    const modeChanged = path.join(root, "mode-changed.app");
    writeApp(modeChanged);
    fs.chmodSync(path.join(modeChanged, "Contents", "Resources", "payload.txt"), 0o600);
    assert.throws(() => compareArtifactDirectories(baseline, modeChanged), /payload\.txt/);

    const rootModeChanged = path.join(root, "root-mode-changed.app");
    writeApp(rootModeChanged);
    fs.chmodSync(rootModeChanged, 0o700);
    assert.throws(() => compareArtifactDirectories(baseline, rootModeChanged), /differing relative paths: \./);

    const specialModeChanged = path.join(root, "special-mode-changed.app");
    writeApp(specialModeChanged);
    fs.chmodSync(path.join(specialModeChanged, "Contents", "Resources"), 0o1755);
    assert.throws(() => compareArtifactDirectories(baseline, specialModeChanged), /Contents\/Resources/);
});

test("malformed or missing metadata and escaping symlinks fail closed", () => {
    const root = temporaryRoot("gator-equivalence-invalid-");
    const missing = path.join(root, "missing.app");
    fs.mkdirSync(path.join(missing, "Contents", "Resources"), { recursive: true });
    assert.throws(() => createArtifactManifest(missing), /metadata is missing/);

    const malformed = path.join(root, "malformed.app");
    writeApp(malformed);
    fs.writeFileSync(path.join(malformed, "Contents", "Resources", BUILD_METADATA_FILE), "not json");
    assert.throws(() => createArtifactManifest(malformed), /metadata is not valid JSON/);

    const unsafe = path.join(root, "unsafe.app");
    writeApp(unsafe);
    fs.symlinkSync("/Users/private/secret", path.join(unsafe, "Contents", "absolute-link"));
    assert.throws(() => createArtifactManifest(unsafe), /unsafe symlink target at Contents\/absolute-link/);

    const relativeEscape = path.join(root, "relative-escape.app");
    writeApp(relativeEscape);
    fs.symlinkSync("../../outside", path.join(relativeEscape, "Contents", "relative-link"));
    assert.throws(() => createArtifactManifest(relativeEscape), /unsafe symlink target at Contents\/relative-link/);
});

test("the proof runs exactly two clean nonpublishing builds with one minimal fixed-time environment", () => {
    const { repoRoot, packagedApp } = createProofRepository("gator-equivalence-proof-");

    const gitCalls = [];
    const runGit = (args, options) => {
        gitCalls.push({ args, options });
        return cleanGitResult(args);
    };
    const buildCalls = [];
    const runBuildCommand = (command, args, options) => {
        buildCalls.push({ command, args, options });
        writeApp(packagedApp, {
            metadata: buildMetadata({ sourceDateEpoch: "1700000000" })
        });
    };
    const environment = {
        HOME: "/Users/example",
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        BBD_PASSWORD: "must-not-reach-build",
        CSC_KEY_PASSWORD: "must-not-reach-build",
        AWS_SECRET_ACCESS_KEY: "must-not-reach-build"
    };

    const result = proveTwoBuildEquivalence({
        repoRoot,
        packagedApp,
        environment,
        runGit,
        runBuildCommand,
        loadInputs: reviewedInputs
    });

    assert.equal(result.equivalent, true);
    assert.equal(result.commit, COMMIT);
    assert.equal(result.sourceDateEpoch, "1700000000");
    assert.equal(buildCalls.length, 2);
    for (const call of buildCalls) {
        assert.equal(call.command, "npm");
        assert.deepEqual(call.args, ["run", "package:smoke"]);
        assert.equal(call.options.cwd, repoRoot);
        assert.deepEqual(call.options.env, {
            HOME: environment.HOME,
            PATH: environment.PATH,
            LANG: environment.LANG,
            SOURCE_DATE_EPOCH: "1700000000"
        });
    }
    assert.deepEqual(gitCalls.map(call => call.args), [
        ["status", "--porcelain=v1", "--untracked-files=all"],
        ["rev-parse", "--verify", "HEAD"],
        ["show", "-s", "--format=%ct", COMMIT],
        ["status", "--porcelain=v1", "--untracked-files=all"],
        ["rev-parse", "--verify", "HEAD"],
        ["status", "--porcelain=v1", "--untracked-files=all"],
        ["rev-parse", "--verify", "HEAD"]
    ]);
    assert.ok(gitCalls.every(call => call.options.env.BBD_PASSWORD === undefined));
});

test("the proof removes stale output and requires both builds to recreate the app", () => {
    const { repoRoot, packagedApp } = createProofRepository("gator-equivalence-stale-");
    writeApp(packagedApp, { metadata: buildMetadata({ commit: "c".repeat(40) }) });
    let builds = 0;

    assert.throws(
        () =>
            proveTwoBuildEquivalence({
                repoRoot,
                packagedApp,
                runGit: cleanGitResult,
                runBuildCommand: () => {
                    builds += 1;
                },
                loadInputs: reviewedInputs
            }),
        /packaged build metadata is missing or invalid/
    );
    assert.equal(builds, 1);
    assert.equal(fs.existsSync(packagedApp), false);
});

test("the proof binds every captured app to the reviewed source identity", () => {
    const { repoRoot, packagedApp } = createProofRepository("gator-equivalence-identity-");
    let builds = 0;
    assert.throws(
        () =>
            proveTwoBuildEquivalence({
                repoRoot,
                packagedApp,
                runGit: cleanGitResult,
                runBuildCommand: () => {
                    builds += 1;
                    writeApp(packagedApp, {
                        metadata: buildMetadata({
                            commit: "c".repeat(40),
                            sourceDirty: true,
                            sourceDateEpoch: "1800000000"
                        })
                    });
                },
                loadInputs: reviewedInputs
            }),
        /artifact identity does not match the reviewed source and toolchain/
    );
    assert.equal(builds, 1);
});

test("the proof stops if a build dirties the worktree or switches HEAD", () => {
    const dirty = createProofRepository("gator-equivalence-source-dirty-");
    let dirtyStatuses = 0;
    let dirtyBuilds = 0;
    assert.throws(
        () =>
            proveTwoBuildEquivalence({
                ...dirty,
                runGit: args => {
                    if (args[0] === "status") {
                        dirtyStatuses += 1;
                        return dirtyStatuses === 1 ? "" : " M package.json\n";
                    }
                    return cleanGitResult(args);
                },
                runBuildCommand: () => {
                    dirtyBuilds += 1;
                    writeApp(dirty.packagedApp, { metadata: buildMetadata({ sourceDateEpoch: "1700000000" }) });
                },
                loadInputs: reviewedInputs
            }),
        /a build changed the source worktree/
    );
    assert.equal(dirtyBuilds, 1);

    const switched = createProofRepository("gator-equivalence-head-switch-");
    let revParses = 0;
    let switchedBuilds = 0;
    assert.throws(
        () =>
            proveTwoBuildEquivalence({
                ...switched,
                runGit: args => {
                    if (args[0] === "rev-parse") {
                        revParses += 1;
                        return `${revParses === 1 ? COMMIT : "c".repeat(40)}\n`;
                    }
                    return cleanGitResult(args);
                },
                runBuildCommand: () => {
                    switchedBuilds += 1;
                    writeApp(switched.packagedApp, {
                        metadata: buildMetadata({ sourceDateEpoch: "1700000000" })
                    });
                },
                loadInputs: reviewedInputs
            }),
        /Git HEAD changed during the two-build proof/
    );
    assert.equal(switchedBuilds, 1);
});

test("dirty source or a publishing/version-mutating smoke command prevents both builds", () => {
    const root = temporaryRoot("gator-equivalence-refusal-");
    const packageFile = path.join(root, "package.json");
    fs.writeFileSync(
        packageFile,
        JSON.stringify({ scripts: { "package:smoke": "electron-builder --dir --arm64 --publish never" } })
    );
    let builds = 0;
    assert.throws(
        () =>
            proveTwoBuildEquivalence({
                repoRoot: root,
                runGit: args => (args[0] === "status" ? " M package.json\n" : ""),
                runBuildCommand: () => {
                    builds += 1;
                }
            }),
        /worktree must be clean/
    );
    assert.equal(builds, 0);

    fs.writeFileSync(
        packageFile,
        JSON.stringify({
            scripts: {
                "package:smoke": "npm run release:version && electron-builder --dir --arm64 --publish never"
            }
        })
    );
    assert.throws(
        () => proveTwoBuildEquivalence({ repoRoot: root, runBuildCommand: () => (builds += 1) }),
        /version or publishing action/
    );
    assert.equal(builds, 0);
});

test("root equivalence and ordinary build entry points cannot version or publish", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.scripts["build:equivalence"], "node ./scripts/build-equivalence.mjs");
    for (const name of ["build", "build:equivalence", "package:smoke", "package:local-signed"]) {
        const command = pkg.scripts[name];
        assert.doesNotMatch(command, /bump-version\.mjs|npm\s+version|release:version/);
        assert.doesNotMatch(command, /--publish(?:=|\s+)always\b/);
    }
    assert.match(pkg.scripts["package:smoke"], /--publish\s+never/);
    assert.match(pkg.scripts["package:local-signed"], /--publish\s+never/);
});

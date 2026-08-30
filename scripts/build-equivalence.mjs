import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { minimalChildProcessEnv } = require("../packages/server/scripts/child-process-env.js");
const { BUILD_METADATA_FILE, loadReviewedBuildInputs, validateBuildMetadata } = require(
    "../packages/server/scripts/build-metadata.js"
);

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PACKAGED_APP_RELATIVE_PATH = "packages/server/releases/mac-arm64/Gator.app";
const METADATA_PATH = `Contents/Resources/${BUILD_METADATA_FILE}`;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FILE_HASH_BUFFER_BYTES = 1024 * 1024;
const MAX_BUILD_METADATA_BYTES = 1024 * 1024;

function compareText(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalMetadata(metadata, { normalizeBuildTime = false } = {}) {
    validateBuildMetadata(metadata);
    return {
        schemaVersion: metadata.schemaVersion,
        product: metadata.product,
        version: metadata.version,
        commit: metadata.commit,
        sourceDirty: metadata.sourceDirty,
        architecture: metadata.architecture,
        toolchain: {
            node: metadata.toolchain.node,
            electron: metadata.toolchain.electron
        },
        buildTime: normalizeBuildTime ? "<normalized-build-time>" : metadata.buildTime,
        buildTimeSource: metadata.buildTimeSource
    };
}

export function normalizeArtifactFile(relativePath, contents) {
    if (relativePath !== METADATA_PATH) return contents;
    let metadata;
    try {
        metadata = JSON.parse(contents.toString("utf8"));
    } catch {
        throw new Error("artifact equivalence: build metadata is not valid JSON");
    }
    const canonical = Buffer.from(`${JSON.stringify(canonicalMetadata(metadata), null, 2)}\n`, "utf8");
    if (!contents.equals(canonical)) {
        throw new Error("artifact equivalence: build metadata must use canonical JSON serialization");
    }
    return Buffer.from(
        `${JSON.stringify(canonicalMetadata(metadata, { normalizeBuildTime: true }), null, 2)}\n`,
        "utf8"
    );
}

function reviewedMode(stats) {
    return (stats.mode & 0o7777).toString(8);
}

function symlinkEscapesArtifact(relativePath, target) {
    if (path.isAbsolute(target) || target.includes("\0")) return true;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relativePath), target));
    return resolved === ".." || resolved.startsWith("../");
}

function assertSameStableFile(expected, actual, relativePath) {
    const fields = ["dev", "ino", "mode", "size", "mtimeMs", "ctimeMs"];
    if (
        !actual.isFile() ||
        actual.isSymbolicLink() ||
        fields.some(field => actual[field] !== expected[field])
    ) {
        throw new Error(`artifact equivalence: file changed while hashing ${relativePath}`);
    }
}

function hashRegularFile(absolutePath, relativePath, initialStats, fileSystem) {
    const noFollow = fs.constants.O_NOFOLLOW;
    if (typeof noFollow !== "number" || noFollow === 0) {
        throw new Error("artifact equivalence: this platform cannot open files without following symlinks");
    }
    const descriptor = fileSystem.openSync(absolutePath, fs.constants.O_RDONLY | noFollow);
    try {
        const openedStats = fileSystem.fstatSync(descriptor);
        assertSameStableFile(initialStats, openedStats, relativePath);
        if (relativePath === METADATA_PATH && openedStats.size > MAX_BUILD_METADATA_BYTES) {
            throw new Error("artifact equivalence: build metadata exceeds the reviewed size bound");
        }

        const digest = createHash("sha256");
        const chunks = relativePath === METADATA_PATH ? [] : undefined;
        const buffer = Buffer.allocUnsafe(FILE_HASH_BUFFER_BYTES);
        let position = 0;
        while (position < openedStats.size) {
            const bytesRead = fileSystem.readSync(
                descriptor,
                buffer,
                0,
                Math.min(buffer.length, openedStats.size - position),
                position
            );
            if (bytesRead <= 0) {
                throw new Error(`artifact equivalence: file changed while hashing ${relativePath}`);
            }
            if (chunks) chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
            else digest.update(buffer.subarray(0, bytesRead));
            position += bytesRead;
        }
        if (position !== openedStats.size) {
            throw new Error(`artifact equivalence: file changed while hashing ${relativePath}`);
        }

        assertSameStableFile(openedStats, fileSystem.fstatSync(descriptor), relativePath);
        assertSameStableFile(openedStats, fileSystem.lstatSync(absolutePath), relativePath);
        if (chunks) {
            const normalized = normalizeArtifactFile(
                relativePath,
                Buffer.concat(chunks, openedStats.size)
            );
            return {
                size: normalized.length,
                sha256: createHash("sha256").update(normalized).digest("hex")
            };
        }
        return { size: openedStats.size, sha256: digest.digest("hex") };
    } finally {
        fileSystem.closeSync(descriptor);
    }
}

export function createArtifactManifest(root, fileSystem = fs) {
    let rootStats;
    try {
        rootStats = fileSystem.lstatSync(root);
    } catch {
        throw new Error("artifact equivalence: artifact root is unavailable");
    }
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
        throw new Error("artifact equivalence: artifact root must be a real directory");
    }

    const files = [{ path: ".", kind: "directory", mode: reviewedMode(rootStats) }];
    const visit = (directory, relativeDirectory) => {
        const entries = fileSystem
            .readdirSync(directory, { withFileTypes: true })
            .sort((left, right) => compareText(left.name, right.name));
        for (const entry of entries) {
            const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
            const absolutePath = path.join(directory, entry.name);
            const stats = fileSystem.lstatSync(absolutePath);
            if (stats.isSymbolicLink()) {
                const target = fileSystem.readlinkSync(absolutePath);
                if (symlinkEscapesArtifact(relativePath, target)) {
                    throw new Error(`artifact equivalence: unsafe symlink target at ${relativePath}`);
                }
                files.push({ path: relativePath, kind: "symlink", target });
                continue;
            }
            if (stats.isDirectory()) {
                files.push({ path: relativePath, kind: "directory", mode: reviewedMode(stats) });
                visit(absolutePath, relativePath);
                continue;
            }
            if (!stats.isFile()) {
                throw new Error(`artifact equivalence: unsupported filesystem entry at ${relativePath}`);
            }
            const hashed = hashRegularFile(absolutePath, relativePath, stats, fileSystem);
            files.push({
                path: relativePath,
                kind: "file",
                mode: reviewedMode(stats),
                size: hashed.size,
                sha256: hashed.sha256
            });
        }
    };
    visit(root, "");

    if (!files.some(entry => entry.path === METADATA_PATH && entry.kind === "file")) {
        throw new Error("artifact equivalence: packaged build metadata is missing");
    }
    return {
        schemaVersion: 1,
        normalization: {
            filesystemTimes: "ignored",
            ownership: "ignored",
            buildMetadataTime: "normalized"
        },
        files
    };
}

function manifestDigest(manifest) {
    return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

function differingPaths(left, right) {
    const leftEntries = new Map(left.files.map(entry => [entry.path, JSON.stringify(entry)]));
    const rightEntries = new Map(right.files.map(entry => [entry.path, JSON.stringify(entry)]));
    return [...new Set([...leftEntries.keys(), ...rightEntries.keys()])]
        .sort(compareText)
        .filter(entryPath => leftEntries.get(entryPath) !== rightEntries.get(entryPath));
}

export function compareArtifactDirectories(leftRoot, rightRoot, fileSystem = fs) {
    const left = createArtifactManifest(leftRoot, fileSystem);
    const right = createArtifactManifest(rightRoot, fileSystem);
    const differences = differingPaths(left, right);
    if (differences.length > 0) {
        const displayed = differences.slice(0, 20);
        const suffix = differences.length > displayed.length ? ` (+${differences.length - displayed.length} more)` : "";
        throw new Error(`artifact equivalence: differing relative paths: ${displayed.join(", ")}${suffix}`);
    }
    return {
        equivalent: true,
        fileCount: left.files.length,
        manifestSha256: manifestDigest(left)
    };
}

function defaultGit(args, options) {
    return execFileSync("git", args, { ...options, encoding: "utf8", timeout: 10_000 });
}

function cleanSourceIdentity({ repoRoot, environment, runGit }) {
    const options = { cwd: repoRoot, env: minimalChildProcessEnv(environment) };
    const status = runGit(["status", "--porcelain=v1", "--untracked-files=all"], options);
    if (status.trim() !== "") {
        throw new Error("build equivalence: worktree must be clean before either build");
    }
    const commit = runGit(["rev-parse", "--verify", "HEAD"], options).trim().toLowerCase();
    if (!COMMIT_ID.test(commit)) {
        throw new Error("build equivalence: Git returned an invalid full commit ID");
    }
    const sourceDateEpoch = runGit(["show", "-s", "--format=%ct", commit], options).trim();
    if (!/^(?:0|[1-9]\d*)$/.test(sourceDateEpoch) || !Number.isSafeInteger(Number(sourceDateEpoch))) {
        throw new Error("build equivalence: Git returned an invalid commit timestamp");
    }
    const buildDate = new Date(Number(sourceDateEpoch) * 1000);
    if (!Number.isFinite(buildDate.getTime())) {
        throw new Error("build equivalence: Git returned a commit timestamp outside the supported date range");
    }
    return { commit, sourceDateEpoch, buildTime: buildDate.toISOString() };
}

function assertSourceIdentityUnchanged({ repoRoot, environment, runGit, expectedCommit }) {
    const options = { cwd: repoRoot, env: minimalChildProcessEnv(environment) };
    const status = runGit(["status", "--porcelain=v1", "--untracked-files=all"], options);
    if (status.trim() !== "") {
        throw new Error("build equivalence: a build changed the source worktree");
    }
    const commit = runGit(["rev-parse", "--verify", "HEAD"], options).trim().toLowerCase();
    if (commit !== expectedCommit) {
        throw new Error("build equivalence: Git HEAD changed during the two-build proof");
    }
}

function assertNonPublishingSmokeCommand(repoRoot, fileSystem = fs) {
    const pkg = JSON.parse(fileSystem.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const command = pkg.scripts?.["package:smoke"];
    if (
        typeof command !== "string" ||
        !/--dir\b/.test(command) ||
        !/--arm64\b/.test(command) ||
        !/--publish\s+never\b/.test(command)
    ) {
        throw new Error("build equivalence: package:smoke is not the reviewed nonpublishing directory build");
    }
    if (/bump-version\.mjs|npm\s+version|release:version|--publish(?:=|\s+)always\b/.test(command)) {
        throw new Error("build equivalence: package:smoke contains a version or publishing action");
    }
}

function defaultBuildCommand(command, args, options) {
    execFileSync(command, args, { ...options, stdio: "inherit" });
}

function copyArtifact(source, destination, fileSystem = fs) {
    let stats;
    try {
        stats = fileSystem.lstatSync(source);
    } catch {
        throw new Error("build equivalence: package:smoke did not produce the expected unpacked app");
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("build equivalence: package:smoke output is not a real app directory");
    }
    fileSystem.cpSync(source, destination, {
        recursive: true,
        dereference: false,
        errorOnExist: true,
        preserveTimestamps: false,
        verbatimSymlinks: true
    });
}

function removeExpectedArtifact(repoRoot, packagedApp, fileSystem = fs) {
    const expected = path.resolve(repoRoot, PACKAGED_APP_RELATIVE_PATH);
    if (path.resolve(packagedApp) !== expected) {
        throw new Error("build equivalence: packaged app path is outside the reviewed output location");
    }

    let current = path.resolve(repoRoot);
    for (const segment of PACKAGED_APP_RELATIVE_PATH.split("/").slice(0, -1)) {
        current = path.join(current, segment);
        let stats;
        try {
            stats = fileSystem.lstatSync(current);
        } catch (error) {
            if (error?.code === "ENOENT") return;
            throw error;
        }
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
            throw new Error("build equivalence: reviewed output path contains an unsafe parent");
        }
    }

    let stats;
    try {
        stats = fileSystem.lstatSync(expected);
    } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("build equivalence: expected app output is not a real directory");
    }
    fileSystem.rmSync(expected, { recursive: true, force: true });
}

function validateArtifactIdentity(appRoot, expected, fileSystem = fs) {
    let metadata;
    try {
        const directories = [appRoot, path.join(appRoot, "Contents"), path.join(appRoot, "Contents", "Resources")];
        for (const directory of directories) {
            const stats = fileSystem.lstatSync(directory);
            if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("unsafe metadata parent");
        }
        const metadataPath = path.join(appRoot, METADATA_PATH);
        const metadataStats = fileSystem.lstatSync(metadataPath);
        if (!metadataStats.isFile() || metadataStats.isSymbolicLink()) throw new Error("unsafe metadata file");
        metadata = JSON.parse(fileSystem.readFileSync(metadataPath, "utf8"));
        validateBuildMetadata(metadata);
    } catch {
        throw new Error("build equivalence: packaged build metadata is missing or invalid");
    }
    const matches =
        metadata.version === expected.version &&
        metadata.commit === expected.commit &&
        metadata.sourceDirty === false &&
        metadata.architecture === "arm64" &&
        metadata.toolchain.node === expected.reviewedNodeVersion &&
        metadata.toolchain.electron === expected.reviewedElectronVersion &&
        metadata.buildTime === expected.buildTime &&
        metadata.buildTimeSource === "source-date-epoch";
    if (!matches) {
        throw new Error("build equivalence: artifact identity does not match the reviewed source and toolchain");
    }
}

export function proveTwoBuildEquivalence({
    repoRoot = REPO_ROOT,
    packagedApp,
    environment = process.env,
    runGit = (args, options) => defaultGit(args, options),
    runBuildCommand = (command, args, options) => defaultBuildCommand(command, args, options),
    fileSystem = fs,
    makeTemporaryRoot = () => fileSystem.mkdtempSync(path.join(os.tmpdir(), "gator-build-equivalence-")),
    removeTemporaryRoot = temporaryRoot => fileSystem.rmSync(temporaryRoot, { recursive: true, force: true }),
    loadInputs = options => loadReviewedBuildInputs(options),
    compare = (left, right) => compareArtifactDirectories(left, right, fileSystem)
} = {}) {
    assertNonPublishingSmokeCommand(repoRoot, fileSystem);
    const source = cleanSourceIdentity({ repoRoot, environment, runGit });
    const artifactPath = packagedApp ?? path.join(repoRoot, PACKAGED_APP_RELATIVE_PATH);
    const reviewed = loadInputs({ repoRoot });
    const expectedIdentity = { ...source, ...reviewed };
    const childEnvironment = minimalChildProcessEnv(environment, {
        SOURCE_DATE_EPOCH: source.sourceDateEpoch
    });
    const temporaryRoot = makeTemporaryRoot();
    const builds = [];
    try {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            removeExpectedArtifact(repoRoot, artifactPath, fileSystem);
            runBuildCommand("npm", ["run", "package:smoke"], { cwd: repoRoot, env: childEnvironment });
            assertSourceIdentityUnchanged({
                repoRoot,
                environment,
                runGit,
                expectedCommit: source.commit
            });
            validateArtifactIdentity(artifactPath, expectedIdentity, fileSystem);
            const captured = path.join(temporaryRoot, `build-${attempt}`, "Gator.app");
            copyArtifact(artifactPath, captured, fileSystem);
            builds.push(captured);
        }
        const comparison = compare(builds[0], builds[1]);
        return { ...comparison, commit: source.commit, sourceDateEpoch: source.sourceDateEpoch };
    } finally {
        removeTemporaryRoot(temporaryRoot);
    }
}

function reportSuccess(result) {
    const identity = `commit=${result.commit ?? "provided"} files=${result.fileCount}`;
    console.log(`[build:equivalence] PASS ${identity} manifest_sha256=${result.manifestSha256}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const args = process.argv.slice(2);
        if (args.length === 0) {
            reportSuccess(proveTwoBuildEquivalence());
        } else if (args.length === 3 && args[0] === "compare") {
            reportSuccess(compareArtifactDirectories(args[1], args[2]));
        } else {
            throw new Error("usage: build-equivalence.mjs [compare <first.app> <second.app>]");
        }
    } catch (error) {
        const reviewedError =
            error instanceof Error && /^(?:build equivalence:|artifact equivalence:|usage:)/.test(error.message);
        const message = reviewedError
            ? error.message
            : "build equivalence: build or comparison failed; inspect the preceding command output";
        console.error(`[build:equivalence] FAIL ${message}`);
        process.exitCode = 1;
    }
}

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { minimalChildProcessEnv } = require("./child-process-env");

const BUILD_METADATA_FILE = "gator-build-metadata.json";
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PLAIN_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WORKSPACE_MANIFESTS = [
    { name: "root", relativePath: "package.json", lockKey: "" },
    { name: "server", relativePath: "packages/server/package.json", lockKey: "packages/server" },
    { name: "ui", relativePath: "packages/ui/package.json", lockKey: "packages/ui" },
    { name: "bbd", relativePath: "packages/bbd/package.json", lockKey: "packages/bbd" },
    {
        name: "admin-contract",
        relativePath: "packages/admin-contract/package.json",
        lockKey: "packages/admin-contract"
    },
    { name: "protocol", relativePath: "packages/protocol/package.json", lockKey: "packages/protocol" }
];

function parseJson(source, label) {
    try {
        return JSON.parse(source);
    } catch {
        throw new Error(`build metadata: ${label} is not valid JSON`);
    }
}

function requirePlainVersion(value, label) {
    if (typeof value !== "string" || !PLAIN_SEMVER.test(value)) {
        throw new Error(`build metadata: ${label} must be an exact X.Y.Z version`);
    }
    return value;
}

function validateReviewedBuildInputs({ manifests, lockfile, nvmrc, configuredElectronVersion }) {
    if (!Array.isArray(manifests) || manifests.length !== WORKSPACE_MANIFESTS.length) {
        throw new Error("build metadata: reviewed workspace manifest inventory is incomplete");
    }
    for (let index = 0; index < WORKSPACE_MANIFESTS.length; index += 1) {
        const actual = manifests[index];
        const expected = WORKSPACE_MANIFESTS[index];
        if (actual?.name !== expected.name || actual?.lockKey !== expected.lockKey) {
            throw new Error("build metadata: reviewed workspace manifest inventory is out of order");
        }
    }
    const rootVersion = requirePlainVersion(manifests[0]?.manifest?.version, "root package version");
    for (const entry of manifests) {
        const version = requirePlainVersion(entry.manifest?.version, `${entry.name} package version`);
        if (version !== rootVersion) {
            throw new Error(`build metadata: ${entry.name} package version is not in lockstep with ${rootVersion}`);
        }
    }

    const lockVersion = requirePlainVersion(lockfile?.version, "package-lock version");
    if (lockVersion !== rootVersion) {
        throw new Error("build metadata: package-lock top-level version is not in lockstep");
    }
    if (!lockfile?.packages || typeof lockfile.packages !== "object") {
        throw new Error("build metadata: package-lock packages map is missing");
    }
    for (const entry of manifests) {
        const lockedVersion = requirePlainVersion(
            lockfile.packages[entry.lockKey]?.version,
            `package-lock ${entry.lockKey || "root"} version`
        );
        if (lockedVersion !== rootVersion) {
            throw new Error(`build metadata: package-lock ${entry.lockKey || "root"} version is not in lockstep`);
        }
    }

    const reviewedNodeVersion = requirePlainVersion(nvmrc.trim(), ".nvmrc");
    const server = manifests.find(entry => entry.name === "server")?.manifest;
    const reviewedElectronVersion = requirePlainVersion(
        server?.devDependencies?.electron,
        "server Electron dependency"
    );
    if (configuredElectronVersion !== undefined) {
        const configured = requirePlainVersion(configuredElectronVersion, "electron-builder Electron version");
        if (configured !== reviewedElectronVersion) {
            throw new Error("build metadata: electron-builder and server manifest Electron versions differ");
        }
    }

    return { version: rootVersion, reviewedNodeVersion, reviewedElectronVersion };
}

function loadReviewedBuildInputs({ repoRoot = REPO_ROOT, readFile = fs.readFileSync, configuredElectronVersion } = {}) {
    const manifests = WORKSPACE_MANIFESTS.map(entry => ({
        ...entry,
        manifest: parseJson(readFile(path.join(repoRoot, entry.relativePath), "utf8"), entry.relativePath)
    }));
    const lockfile = parseJson(readFile(path.join(repoRoot, "package-lock.json"), "utf8"), "package-lock.json");
    const nvmrc = readFile(path.join(repoRoot, ".nvmrc"), "utf8");
    return validateReviewedBuildInputs({ manifests, lockfile, nvmrc, configuredElectronVersion });
}

function normalizeArchitecture(value) {
    // electron-builder's reviewed builder-util Arch enum uses arm64=3. Gator's packaged macOS
    // product is ARM64-only, so reject every other enum/string instead of recording an artifact
    // architecture that the release policy does not support.
    if (value === "arm64" || value === 3) return "arm64";
    throw new Error("build metadata: only arm64 artifacts are supported");
}

function normalizeCommit(value) {
    if (typeof value !== "string" || !COMMIT_ID.test(value.trim().toLowerCase())) {
        throw new Error("build metadata: Git commit must be a full hexadecimal object ID");
    }
    return value.trim().toLowerCase();
}

function normalizedBuildTime({ sourceDateEpoch, now = Date.now } = {}) {
    if (sourceDateEpoch !== undefined) {
        if (typeof sourceDateEpoch !== "string" || !/^(?:0|[1-9]\d*)$/.test(sourceDateEpoch)) {
            throw new Error("build metadata: SOURCE_DATE_EPOCH must be non-negative integer seconds");
        }
        const seconds = Number(sourceDateEpoch);
        if (!Number.isSafeInteger(seconds)) {
            throw new Error("build metadata: SOURCE_DATE_EPOCH is outside the supported range");
        }
        const date = new Date(seconds * 1000);
        if (!Number.isFinite(date.getTime())) {
            throw new Error("build metadata: SOURCE_DATE_EPOCH is outside the supported date range");
        }
        return { buildTime: date.toISOString(), buildTimeSource: "source-date-epoch" };
    }

    const milliseconds = now();
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
        throw new Error("build metadata: build clock returned an invalid time");
    }
    return {
        buildTime: new Date(Math.floor(milliseconds / 1000) * 1000).toISOString(),
        buildTimeSource: "clock"
    };
}

function createBuildMetadata({
    version,
    commit,
    sourceDirty,
    architecture,
    nodeVersion,
    reviewedNodeVersion,
    electronVersion,
    reviewedElectronVersion,
    sourceDateEpoch,
    now
}) {
    const exactVersion = requirePlainVersion(version, "artifact version");
    const exactNodeVersion = requirePlainVersion(nodeVersion, "build Node version");
    const expectedNodeVersion = requirePlainVersion(reviewedNodeVersion, "reviewed Node version");
    if (exactNodeVersion !== expectedNodeVersion) {
        throw new Error(`build metadata: Node ${exactNodeVersion} does not match reviewed ${expectedNodeVersion}`);
    }
    const exactElectronVersion = requirePlainVersion(electronVersion, "build Electron version");
    const expectedElectronVersion = requirePlainVersion(reviewedElectronVersion, "reviewed Electron version");
    if (exactElectronVersion !== expectedElectronVersion) {
        throw new Error(
            `build metadata: Electron ${exactElectronVersion} does not match reviewed ${expectedElectronVersion}`
        );
    }
    const time = normalizedBuildTime({ sourceDateEpoch, now });
    if (typeof sourceDirty !== "boolean") {
        throw new Error("build metadata: sourceDirty must be a boolean");
    }
    return {
        schemaVersion: 1,
        product: "Gator",
        version: exactVersion,
        commit: normalizeCommit(commit),
        sourceDirty,
        architecture: normalizeArchitecture(architecture),
        toolchain: {
            node: exactNodeVersion,
            electron: exactElectronVersion
        },
        ...time
    };
}

function validateBuildMetadata(metadata) {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        throw new Error("build metadata: document must be an object");
    }
    const expectedKeys = [
        "architecture",
        "buildTime",
        "buildTimeSource",
        "commit",
        "product",
        "schemaVersion",
        "sourceDirty",
        "toolchain",
        "version"
    ];
    if (Object.keys(metadata).sort().join("\n") !== expectedKeys.join("\n")) {
        throw new Error("build metadata: document contains missing or unreviewed fields");
    }
    if (metadata.schemaVersion !== 1 || metadata.product !== "Gator") {
        throw new Error("build metadata: unsupported schema or product");
    }
    requirePlainVersion(metadata.version, "artifact version");
    if (metadata.commit !== normalizeCommit(metadata.commit)) {
        throw new Error("build metadata: Git commit must use canonical lowercase hexadecimal form");
    }
    if (metadata.sourceDirty !== true && metadata.sourceDirty !== false) {
        throw new Error("build metadata: sourceDirty must be a boolean");
    }
    if (metadata.architecture !== normalizeArchitecture(metadata.architecture)) {
        throw new Error("build metadata: architecture must use the canonical string form");
    }
    if (!metadata.toolchain || typeof metadata.toolchain !== "object" || Array.isArray(metadata.toolchain)) {
        throw new Error("build metadata: toolchain must be an object");
    }
    if (Object.keys(metadata.toolchain).sort().join("\n") !== "electron\nnode") {
        throw new Error("build metadata: toolchain contains missing or unreviewed fields");
    }
    requirePlainVersion(metadata.toolchain.node, "build Node version");
    requirePlainVersion(metadata.toolchain.electron, "build Electron version");
    if (metadata.buildTimeSource !== "clock" && metadata.buildTimeSource !== "source-date-epoch") {
        throw new Error("build metadata: unsupported build-time source");
    }
    let canonicalBuildTime = null;
    try {
        canonicalBuildTime = new Date(metadata.buildTime).toISOString();
    } catch {
        // Report the same reviewed error for invalid dates instead of exposing parser details.
    }
    if (typeof metadata.buildTime !== "string" || canonicalBuildTime !== metadata.buildTime) {
        throw new Error("build metadata: build time must be a canonical UTC timestamp");
    }
    return metadata;
}

function resolveGitCommit({ repoRoot = REPO_ROOT, run = execFileSync, environment = process.env } = {}) {
    const output = run("git", ["rev-parse", "--verify", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
        env: minimalChildProcessEnv(environment),
        timeout: 5_000
    });
    return normalizeCommit(output);
}

function resolveGitSourceIdentity({ repoRoot = REPO_ROOT, run = execFileSync, environment = process.env } = {}) {
    const env = minimalChildProcessEnv(environment);
    const commit = resolveGitCommit({ repoRoot, run, environment });
    const status = run("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
        cwd: repoRoot,
        encoding: "utf8",
        env,
        timeout: 10_000
    });
    return { commit, sourceDirty: status.trim() !== "" };
}

function writeMetadataAtomically(destination, metadata, fileSystem = fs) {
    validateBuildMetadata(metadata);
    fileSystem.mkdirSync(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.${process.pid}.tmp`;
    let temporaryCreated = false;
    try {
        fileSystem.writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o644,
            flag: "wx"
        });
        temporaryCreated = true;
        fileSystem.renameSync(temporary, destination);
        temporaryCreated = false;
        fileSystem.chmodSync(destination, 0o644);
    } catch (error) {
        if (temporaryCreated) {
            try {
                fileSystem.unlinkSync(temporary);
            } catch {
                // Preserve the original build error if cleanup also fails.
            }
        }
        throw error;
    }
}

function writePackagedBuildMetadata(context, dependencies = {}) {
    const configuredElectronVersion = context?.packager?.config?.electronVersion;
    const reviewed = (dependencies.loadInputs ?? loadReviewedBuildInputs)({
        repoRoot: dependencies.repoRoot,
        readFile: dependencies.readFile,
        configuredElectronVersion
    });
    const appInfo = context?.packager?.appInfo;
    if (!appInfo || appInfo.version !== reviewed.version) {
        throw new Error("build metadata: electron-builder artifact version does not match reviewed manifests");
    }
    if (appInfo.productName !== "Gator" || appInfo.productFilename !== "Gator") {
        throw new Error("build metadata: unexpected Electron product identity");
    }

    const source = (dependencies.resolveSourceIdentity ?? resolveGitSourceIdentity)({
        repoRoot: dependencies.repoRoot,
        run: dependencies.run,
        environment: dependencies.environment
    });
    const metadata = createBuildMetadata({
        version: reviewed.version,
        commit: source.commit,
        sourceDirty: source.sourceDirty,
        architecture: context.arch,
        nodeVersion: dependencies.nodeVersion ?? process.versions.node,
        reviewedNodeVersion: reviewed.reviewedNodeVersion,
        electronVersion: configuredElectronVersion,
        reviewedElectronVersion: reviewed.reviewedElectronVersion,
        sourceDateEpoch: (dependencies.environment ?? process.env).SOURCE_DATE_EPOCH,
        now: dependencies.now
    });

    const resources = path.join(context.appOutDir, "Gator.app", "Contents", "Resources");
    writeMetadataAtomically(path.join(resources, BUILD_METADATA_FILE), metadata, dependencies.fileSystem);
    (dependencies.log ?? console.log)(
        `[build-metadata] embedded schema=1 arch=${metadata.architecture} commit=${metadata.commit}`
    );
    return metadata;
}

module.exports = writePackagedBuildMetadata;
module.exports.BUILD_METADATA_FILE = BUILD_METADATA_FILE;
module.exports.WORKSPACE_MANIFESTS = WORKSPACE_MANIFESTS;
module.exports.createBuildMetadata = createBuildMetadata;
module.exports.loadReviewedBuildInputs = loadReviewedBuildInputs;
module.exports.normalizeArchitecture = normalizeArchitecture;
module.exports.normalizedBuildTime = normalizedBuildTime;
module.exports.resolveGitCommit = resolveGitCommit;
module.exports.resolveGitSourceIdentity = resolveGitSourceIdentity;
module.exports.validateBuildMetadata = validateBuildMetadata;
module.exports.validateReviewedBuildInputs = validateReviewedBuildInputs;
module.exports.writeMetadataAtomically = writeMetadataAtomically;
module.exports.writePackagedBuildMetadata = writePackagedBuildMetadata;

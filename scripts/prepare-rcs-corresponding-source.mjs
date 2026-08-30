import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARCHIVE_ROOT = "gator-rcs-corresponding-source";
const INTERNAL_MANIFEST = "SOURCE-MANIFEST.json";
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRY_COUNT = 100_000;
const COMMIT = /^[0-9a-f]{40}$/;
const SEMVER_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const GO_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const TOP_LEVEL_SOURCE_NAMES = new Set(["LICENSE", "README.md", "go.mod", "go.sum"]);

export const RCS_CORRESPONDING_SOURCE_ASSET = "gator-rcs-corresponding-source.tar.gz";

function sha256(contents) {
    return createHash("sha256").update(contents).digest("hex");
}

function sha256File(file) {
    return sha256(fs.readFileSync(file));
}

function requirePlainObject(value, label) {
    assert.ok(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
    return value;
}

function exactKeys(value, keys, label) {
    assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${label} contains missing or unreviewed fields`);
}

function safeChildPath(relative, label) {
    assert.equal(typeof relative, "string", `${label} path must be a string`);
    assert.ok(
        relative.length > 0 &&
            relative.length <= 255 &&
            !relative.includes("\\") &&
            !relative.includes("\0") &&
            !path.posix.isAbsolute(relative) &&
            path.posix.normalize(relative) === relative &&
            relative !== ".." &&
            !relative.startsWith("../"),
        `${label} contains an unsafe path`
    );
    return relative;
}

function octal(value, width, label) {
    assert.ok(Number.isSafeInteger(value) && value >= 0, `${label} must be a non-negative safe integer`);
    const digits = value.toString(8);
    assert.ok(digits.length <= width - 1, `${label} does not fit in a tar header`);
    return `${digits.padStart(width - 1, "0")}\0`;
}

function splitTarPath(relative) {
    const encoded = Buffer.byteLength(relative);
    if (encoded <= 100) return { name: relative, prefix: "" };
    for (let index = relative.lastIndexOf("/"); index > 0; index = relative.lastIndexOf("/", index - 1)) {
        const prefix = relative.slice(0, index);
        const name = relative.slice(index + 1);
        if (Buffer.byteLength(name) <= 100 && Buffer.byteLength(prefix) <= 155) return { name, prefix };
    }
    throw new Error(`source archive path does not fit in ustar: ${relative}`);
}

function tarHeader(relative, { mode, size, type, epoch }) {
    const header = Buffer.alloc(512);
    const { name, prefix } = splitTarPath(relative);
    header.write(name, 0, 100, "utf8");
    header.write(octal(mode, 8, "mode"), 100, 8, "ascii");
    header.write(octal(0, 8, "uid"), 108, 8, "ascii");
    header.write(octal(0, 8, "gid"), 116, 8, "ascii");
    header.write(octal(size, 12, "size"), 124, 12, "ascii");
    header.write(octal(epoch, 12, "mtime"), 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(type, 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 32, "ascii");
    header.write("root", 297, 32, "ascii");
    if (prefix) header.write(prefix, 345, 155, "utf8");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return header;
}

function collectTree(root) {
    const entries = [];
    let totalBytes = 0;
    const visit = relativeDirectory => {
        const absoluteDirectory = relativeDirectory ? path.join(root, ...relativeDirectory.split("/")) : root;
        for (const entry of fs
            .readdirSync(absoluteDirectory, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name, "en"))) {
            const relative = safeChildPath(
                relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name,
                "source tree"
            );
            const absolute = path.join(root, ...relative.split("/"));
            const stat = fs.lstatSync(absolute);
            assert.equal(stat.isSymbolicLink(), false, `source tree contains a symbolic link: ${relative}`);
            if (stat.isDirectory()) {
                entries.push({ relative: `${relative}/`, absolute, type: "directory", size: 0, mode: 0o755 });
                visit(relative);
            } else {
                assert.ok(stat.isFile(), `source tree contains a non-file entry: ${relative}`);
                assert.ok(stat.size > 0, `source tree contains an empty file: ${relative}`);
                totalBytes += stat.size;
                assert.ok(totalBytes <= MAX_EXPANDED_BYTES, "source tree exceeds the expanded byte limit");
                entries.push({ relative, absolute, type: "file", size: stat.size, mode: 0o644 });
            }
            assert.ok(entries.length <= MAX_ENTRY_COUNT, "source tree exceeds the entry limit");
        }
    };
    visit("");
    return entries.sort((left, right) => left.relative.localeCompare(right.relative, "en"));
}

function createTar(root, epoch) {
    const chunks = [tarHeader(`${ARCHIVE_ROOT}/`, { mode: 0o755, size: 0, type: "5", epoch })];
    for (const entry of collectTree(root)) {
        const archivePath = `${ARCHIVE_ROOT}/${entry.relative}`;
        chunks.push(
            tarHeader(archivePath, {
                mode: entry.mode,
                size: entry.size,
                type: entry.type === "directory" ? "5" : "0",
                epoch
            })
        );
        if (entry.type === "file") {
            const contents = fs.readFileSync(entry.absolute);
            chunks.push(contents);
            const padding = (512 - (contents.length % 512)) % 512;
            if (padding > 0) chunks.push(Buffer.alloc(padding));
        }
    }
    chunks.push(Buffer.alloc(1024));
    return Buffer.concat(chunks);
}

function canonicalGzip(tar) {
    const compressed = gzipSync(tar, { level: 9, mtime: 0 });
    // The gzip OS byte describes the build host, not the source. Normalize it to unknown.
    compressed[9] = 0xff;
    return compressed;
}

function reviewedChildEnvironment(extra = {}) {
    const environment = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        ...extra
    };
    return Object.fromEntries(Object.entries(environment).filter(([, value]) => typeof value === "string"));
}

function selectTopLevelSourceFiles(sourceRoot) {
    const selected = [];
    for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name.endsWith(".go") || TOP_LEVEL_SOURCE_NAMES.has(entry.name)) selected.push(entry.name);
    }
    selected.sort((left, right) => left.localeCompare(right, "en"));
    for (const required of TOP_LEVEL_SOURCE_NAMES) {
        assert.ok(selected.includes(required), `RCS source is missing ${required}`);
    }
    assert.ok(
        selected.some(name => name.endsWith(".go")),
        "RCS source contains no Go files"
    );
    return selected;
}

function sourceInventory(stageRoot) {
    return collectTree(stageRoot)
        .filter(entry => entry.type === "file" && entry.relative !== INTERNAL_MANIFEST)
        .map(entry => ({
            path: entry.relative,
            size: entry.size,
            sha256: sha256File(entry.absolute)
        }));
}

function readTarString(header, offset, length) {
    const end = header.indexOf(0, offset);
    return header.subarray(offset, end >= offset && end < offset + length ? end : offset + length).toString("utf8");
}

function readTarOctal(header, offset, length, label) {
    const raw = readTarString(header, offset, length).trim();
    assert.match(raw, /^[0-7]+$/, `source archive ${label} is not canonical octal`);
    const value = Number.parseInt(raw, 8);
    assert.ok(Number.isSafeInteger(value), `source archive ${label} is too large`);
    return value;
}

function parseTar(compressed) {
    assert.ok(compressed.length > 0 && compressed.length <= MAX_ARCHIVE_BYTES, "source archive has an unsafe size");
    const tar = gunzipSync(compressed, { maxOutputLength: MAX_EXPANDED_BYTES });
    const entries = new Map();
    let offset = 0;
    let sawEnd = false;
    while (offset + 512 <= tar.length) {
        const header = tar.subarray(offset, offset + 512);
        offset += 512;
        if (header.every(byte => byte === 0)) {
            sawEnd = true;
            break;
        }
        const storedChecksum = readTarOctal(header, 148, 8, "checksum");
        const checksumHeader = Buffer.from(header);
        checksumHeader.fill(0x20, 148, 156);
        let actualChecksum = 0;
        for (const byte of checksumHeader) actualChecksum += byte;
        assert.equal(actualChecksum, storedChecksum, "source archive contains an invalid tar checksum");
        assert.equal(readTarString(header, 257, 6), "ustar", "source archive is not canonical ustar");
        const name = readTarString(header, 0, 100);
        const prefix = readTarString(header, 345, 155);
        const archivePath = safeChildPath(prefix ? `${prefix}/${name}` : name, "source archive");
        assert.ok(
            archivePath === `${ARCHIVE_ROOT}/` || archivePath.startsWith(`${ARCHIVE_ROOT}/`),
            "source archive entry is outside the reviewed root"
        );
        assert.equal(entries.has(archivePath), false, `source archive contains a duplicate entry: ${archivePath}`);
        const size = readTarOctal(header, 124, 12, "size");
        const type = String.fromCharCode(header[156]);
        assert.ok(type === "0" || type === "5", `source archive contains an unsupported entry type: ${archivePath}`);
        if (type === "5") assert.equal(size, 0, `source archive directory has data: ${archivePath}`);
        assert.ok(offset + size <= tar.length, "source archive entry exceeds the tar boundary");
        const contents = type === "0" ? Buffer.from(tar.subarray(offset, offset + size)) : null;
        entries.set(archivePath, { type: type === "0" ? "file" : "directory", contents, size });
        offset += size + ((512 - (size % 512)) % 512);
        assert.ok(entries.size <= MAX_ENTRY_COUNT, "source archive exceeds the entry limit");
    }
    assert.equal(sawEnd, true, "source archive is missing its tar terminator");
    assert.ok(
        tar.subarray(offset).every(byte => byte === 0),
        "source archive has data after its tar terminator"
    );
    return entries;
}

export function verifyRcsCorrespondingSourceArchive(archive, { tag, commit, goVersion, binarySha256 }) {
    assert.match(tag, SEMVER_TAG, "source archive tag must be vX.Y.Z");
    assert.match(commit, COMMIT, "source archive commit must be a lowercase full SHA-1");
    assert.match(goVersion, GO_VERSION, "source archive Go version must be exact");
    assert.match(binarySha256, /^[0-9a-f]{64}$/, "source archive binary SHA-256 must be exact");
    const entries = parseTar(fs.readFileSync(archive));
    const manifestPath = `${ARCHIVE_ROOT}/${INTERNAL_MANIFEST}`;
    const manifestEntry = entries.get(manifestPath);
    assert.equal(manifestEntry?.type, "file", "source archive is missing its internal manifest");
    let manifest;
    try {
        manifest = JSON.parse(manifestEntry.contents.toString("utf8"));
    } catch {
        throw new Error("source archive internal manifest is not valid JSON");
    }
    requirePlainObject(manifest, "source archive internal manifest");
    exactKeys(
        manifest,
        [
            "schemaVersion",
            "product",
            "tag",
            "commit",
            "goVersion",
            "license",
            "offlineBuildCommand",
            "binarySha256",
            "files"
        ],
        "source archive internal manifest"
    );
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.product, "gator-rcs");
    assert.equal(manifest.tag, tag);
    assert.equal(manifest.commit, commit);
    assert.equal(manifest.goVersion, goVersion);
    assert.equal(manifest.license, "AGPL-3.0-or-later");
    assert.equal(manifest.binarySha256, binarySha256);
    const expectedBuild =
        "GOTOOLCHAIN=local GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 " +
        "go build -mod=vendor -trimpath -buildvcs=false -o gator-rcs .";
    assert.equal(manifest.offlineBuildCommand, expectedBuild);
    assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, "source archive inventory is empty");

    const actualFiles = [...entries]
        .filter(([entryPath, entry]) => entry.type === "file" && entryPath !== manifestPath)
        .map(([entryPath, entry]) => ({
            path: entryPath.slice(`${ARCHIVE_ROOT}/`.length),
            size: entry.size,
            sha256: sha256(entry.contents)
        }))
        .sort((left, right) => left.path.localeCompare(right.path, "en"));
    assert.deepEqual(manifest.files, actualFiles, "source archive inventory does not match its files");
    for (const required of [
        "BUILDING.md",
        "LICENSE",
        "README.md",
        "SOURCE-REVISION",
        "go.mod",
        "go.sum",
        "vendor/modules.txt"
    ]) {
        assert.ok(
            actualFiles.some(file => file.path === required),
            `source archive is missing ${required}`
        );
    }
    assert.ok(
        actualFiles.some(file => file.path.endsWith(".go")),
        "source archive has no Go source"
    );
    assert.equal(
        actualFiles.some(file => /(?:^|\/)session\.json$/.test(file.path)),
        false
    );
    assert.equal(
        actualFiles.some(file => file.path === "gator-rcs"),
        false
    );
    return manifest;
}

export function createRcsCorrespondingSourceArchive({
    repoRoot = REPO_ROOT,
    output,
    tag,
    commit,
    sourceDateEpoch,
    run = execFileSync
}) {
    assert.ok(path.isAbsolute(repoRoot), "repository root must be absolute");
    assert.ok(path.isAbsolute(output) && !fs.existsSync(output), "source archive output must be a new absolute path");
    assert.equal(path.basename(output), RCS_CORRESPONDING_SOURCE_ASSET, "source archive has the wrong asset name");
    assert.match(tag, SEMVER_TAG, "source archive tag must be vX.Y.Z");
    assert.match(commit, COMMIT, "source archive commit must be a lowercase full SHA-1");
    assert.match(sourceDateEpoch, /^(?:0|[1-9]\d*)$/, "source archive epoch must be integer seconds");
    const epoch = Number(sourceDateEpoch);
    assert.ok(Number.isSafeInteger(epoch), "source archive epoch is outside the supported range");
    const moduleRoot = path.join(repoRoot, "packages", "rcs-sidecar");
    const goMod = fs.readFileSync(path.join(moduleRoot, "go.mod"), "utf8");
    const goVersion = /^go ([0-9]+\.[0-9]+\.[0-9]+)$/m.exec(goMod)?.[1];
    assert.match(goVersion, GO_VERSION, "RCS go.mod must pin an exact Go patch release");

    const gitEnvironment = reviewedChildEnvironment();
    const actualCommit = String(
        run("git", ["rev-parse", "--verify", "HEAD"], {
            cwd: repoRoot,
            encoding: "utf8",
            env: gitEnvironment,
            timeout: 5_000
        })
    ).trim();
    assert.equal(actualCommit, commit, "source archive checkout does not match the release commit");
    const status = String(
        run("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
            cwd: repoRoot,
            encoding: "utf8",
            env: gitEnvironment,
            timeout: 10_000
        })
    );
    assert.equal(status.trim(), "", "source archive requires a clean checkout");
    const goEnvironment = reviewedChildEnvironment({ GOTOOLCHAIN: "local", GOWORK: "off" });
    const goReport = String(
        run("go", ["version"], {
            cwd: moduleRoot,
            encoding: "utf8",
            env: goEnvironment,
            timeout: 10_000
        })
    );
    assert.match(goReport, new RegExp(`^go version go${goVersion}\\b`), "source archive uses the wrong Go toolchain");

    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gator-rcs-source-"));
    const stageRoot = path.join(temporaryRoot, ARCHIVE_ROOT);
    const buildOutput = path.join(temporaryRoot, "gator-rcs");
    try {
        fs.mkdirSync(stageRoot, { mode: 0o700 });
        for (const name of selectTopLevelSourceFiles(moduleRoot)) {
            fs.copyFileSync(path.join(moduleRoot, name), path.join(stageRoot, name), fs.constants.COPYFILE_EXCL);
            fs.chmodSync(path.join(stageRoot, name), 0o644);
        }
        const offlineBuildCommand =
            "GOTOOLCHAIN=local GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 " +
            "go build -mod=vendor -trimpath -buildvcs=false -o gator-rcs .";
        fs.writeFileSync(
            path.join(stageRoot, "BUILDING.md"),
            `# Rebuild gator-rcs\n\nUse Go ${goVersion} on macOS ARM64, then run:\n\n` +
                `\`\`\`bash\n${offlineBuildCommand}\n\`\`\`\n`,
            { encoding: "utf8", mode: 0o644, flag: "wx" }
        );
        fs.writeFileSync(path.join(stageRoot, "SOURCE-REVISION"), `${commit}\n`, {
            encoding: "utf8",
            mode: 0o644,
            flag: "wx"
        });

        run("go", ["mod", "vendor", "-o", path.join(stageRoot, "vendor")], {
            cwd: moduleRoot,
            encoding: "utf8",
            env: reviewedChildEnvironment({
                GOTOOLCHAIN: "local",
                GOWORK: "off",
                GOPROXY: "https://proxy.golang.org,direct",
                GOSUMDB: "sum.golang.org"
            }),
            timeout: 180_000,
            maxBuffer: 8 * 1024 * 1024
        });
        assert.ok(
            fs.statSync(path.join(stageRoot, "vendor", "modules.txt")).isFile(),
            "Go vendor output is incomplete"
        );
        collectTree(stageRoot);

        run("go", ["build", "-mod=vendor", "-trimpath", "-buildvcs=false", "-o", buildOutput, "."], {
            cwd: stageRoot,
            encoding: "utf8",
            env: reviewedChildEnvironment({
                GOTOOLCHAIN: "local",
                GOWORK: "off",
                GOPROXY: "off",
                GOSUMDB: "off",
                CGO_ENABLED: "0",
                GOOS: "darwin",
                GOARCH: "arm64"
            }),
            timeout: 180_000,
            maxBuffer: 8 * 1024 * 1024
        });
        const binarySha256 = sha256File(
            path.join(repoRoot, "packages/server/appResources/macos/daemons/gator-rcs/arm64/gator-rcs")
        );
        assert.equal(
            sha256File(buildOutput),
            binarySha256,
            "offline vendored source does not rebuild the tracked sidecar"
        );

        const manifest = {
            schemaVersion: 1,
            product: "gator-rcs",
            tag,
            commit,
            goVersion,
            license: "AGPL-3.0-or-later",
            offlineBuildCommand,
            binarySha256,
            files: sourceInventory(stageRoot)
        };
        fs.writeFileSync(path.join(stageRoot, INTERNAL_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o644,
            flag: "wx"
        });
        const archive = canonicalGzip(createTar(stageRoot, epoch));
        assert.ok(archive.length > 0 && archive.length <= MAX_ARCHIVE_BYTES, "source archive exceeds the byte limit");
        fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
        const temporaryOutput = `${output}.tmp-${process.pid}`;
        fs.writeFileSync(temporaryOutput, archive, { mode: 0o644, flag: "wx" });
        fs.renameSync(temporaryOutput, output);
        verifyRcsCorrespondingSourceArchive(output, { tag, commit, goVersion, binarySha256 });
        return manifest;
    } finally {
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
}

function parseArguments(argv) {
    const names = new Set(["--output", "--tag", "--commit", "--source-date-epoch"]);
    if (argv.length !== names.size * 2) throw new Error("expected four exact source-archive arguments");
    const result = {};
    for (let index = 0; index < argv.length; index += 2) {
        const name = argv[index];
        const value = argv[index + 1];
        if (!names.has(name) || Object.hasOwn(result, name) || !value) {
            throw new Error("source-archive arguments are missing, duplicated, or unsupported");
        }
        result[name.slice(2).replaceAll("-", "_")] = value;
    }
    return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const args = parseArguments(process.argv.slice(2));
        const manifest = createRcsCorrespondingSourceArchive({
            output: args.output,
            tag: args.tag,
            commit: args.commit,
            sourceDateEpoch: args.source_date_epoch
        });
        console.log(
            `Prepared ${RCS_CORRESPONDING_SOURCE_ASSET}; files=${manifest.files.length}; binary=${manifest.binarySha256}`
        );
    } catch (error) {
        console.error(`RCS corresponding source failed: ${error instanceof Error ? error.message : "unknown error"}`);
        process.exitCode = 1;
    }
}

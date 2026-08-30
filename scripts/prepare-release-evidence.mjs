import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    RCS_CORRESPONDING_SOURCE_ASSET,
    verifyRcsCorrespondingSourceArchive
} from "./prepare-rcs-corresponding-source.mjs";

const require = createRequire(import.meta.url);
const { validateBuildMetadata } = require("../packages/server/scripts/build-metadata.js");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_ROOT = path.join(REPO_ROOT, "packages", "server", "releases");
const SEMVER_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}$/;
const OPTIONS = new Set([
    "--dmg",
    "--app",
    "--sbom",
    "--rcs-source",
    "--rcs-source-sha256",
    "--output",
    "--tag",
    "--commit"
]);
const MAX_RCS_SOURCE_ARCHIVE_BYTES = 256 * 1024 * 1024;

function parseArguments(argv) {
    if (argv.length !== OPTIONS.size * 2) {
        throw new Error(
            "expected --dmg, --app, --sbom, --rcs-source, --rcs-source-sha256, --output, --tag, and --commit exactly once"
        );
    }
    const values = new Map();
    for (let index = 0; index < argv.length; index += 2) {
        const option = argv[index];
        const value = argv[index + 1];
        if (!OPTIONS.has(option) || values.has(option) || !value) {
            throw new Error("release evidence arguments are missing, duplicated, or unsupported");
        }
        values.set(option, value);
    }
    return Object.fromEntries(
        [...values].map(([key, value]) => [
            key === "--rcs-source" ? "rcsSource" : key === "--rcs-source-sha256" ? "rcsSourceSha256" : key.slice(2),
            value
        ])
    );
}

function readJson(file, label) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        throw new Error(`${label} is not valid JSON`);
    }
}

function requireRegularFile(file, label) {
    if (!path.isAbsolute(file)) throw new Error(`${label} path must be absolute`);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
        throw new Error(`${label} must be a nonempty regular, non-symlink file`);
    }
    return fs.realpathSync(file);
}

function requireDirectory(directory, label) {
    if (!path.isAbsolute(directory)) throw new Error(`${label} path must be absolute`);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`${label} must be a regular, non-symlink directory`);
    }
    return fs.realpathSync(directory);
}

function requireInside(candidate, root, label) {
    const relative = path.relative(root, candidate);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`${label} must be inside the packaged release directory`);
    }
}

function validateSbom(sbom, version) {
    if (
        !sbom ||
        typeof sbom !== "object" ||
        Array.isArray(sbom) ||
        sbom.bomFormat !== "CycloneDX" ||
        typeof sbom.specVersion !== "string" ||
        !Array.isArray(sbom.components) ||
        sbom.components.length === 0 ||
        sbom.metadata?.component?.name !== "gator" ||
        sbom.metadata.component.version !== version
    ) {
        throw new Error("release SBOM is not the expected nonempty CycloneDX document for Gator");
    }
}

function validateNativeManifest(manifest) {
    if (
        !manifest ||
        typeof manifest !== "object" ||
        Array.isArray(manifest) ||
        manifest.schemaVersion !== 1 ||
        !Array.isArray(manifest.files) ||
        manifest.files.length === 0
    ) {
        throw new Error("packaged native-binary manifest is missing or invalid");
    }
}

export function rcsSourceBindingFromNativeManifest(nativeManifest) {
    validateNativeManifest(nativeManifest);
    const rcsEntry = nativeManifest.files.find(entry => entry?.product === "gator-rcs");
    if (
        rcsEntry?.license?.correspondingSourceAsset !== RCS_CORRESPONDING_SOURCE_ASSET ||
        rcsEntry.license.sourceRevision !== "same-commit" ||
        rcsEntry.provenance?.sourceRevision !== "same-commit" ||
        !/^[0-9a-f]{64}$/.test(rcsEntry.provenance?.sourceBinarySha256 ?? "") ||
        !/^[0-9a-f]{64}$/.test(rcsEntry.sha256 ?? "")
    ) {
        throw new Error("native-binary manifest does not bind the reviewed RCS source asset");
    }
    const goVersion = /^GOTOOLCHAIN=go([0-9]+\.[0-9]+\.[0-9]+)\b/.exec(rcsEntry.provenance?.buildCommand ?? "")?.[1];
    if (!goVersion) throw new Error("native-binary manifest does not bind the RCS Go toolchain");
    return {
        goVersion,
        binarySha256: rcsEntry.provenance.sourceBinarySha256
    };
}

async function sha256(file) {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest("hex");
}

export async function stageAndVerifyRcsSource({ source, destination, expectedSha256, verify }) {
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(destination, 0o644);
    if ((await sha256(destination)) !== expectedSha256) {
        throw new Error("RCS corresponding source changed after its verified generation step");
    }
    verify(destination);
}

async function main() {
    const args = parseArguments(process.argv.slice(2));
    const tagMatch = SEMVER_TAG.exec(args.tag);
    const commit = args.commit.toLowerCase();
    if (!tagMatch) throw new Error("release tag must use the exact form vX.Y.Z");
    if (!COMMIT.test(commit) || commit !== args.commit) {
        throw new Error("release commit must be a canonical full lowercase SHA-1");
    }
    if (!/^[0-9a-f]{64}$/.test(args.rcsSourceSha256)) {
        throw new Error("RCS corresponding source SHA-256 must be canonical lowercase hex");
    }
    if (!path.isAbsolute(args.output) || fs.existsSync(args.output)) {
        throw new Error("release evidence output must be a new absolute path");
    }

    const version = args.tag.slice(1);
    const rootManifest = readJson(path.join(REPO_ROOT, "package.json"), "root package manifest");
    if (rootManifest.version !== version) throw new Error("release tag and package version differ");

    const releaseRoot = fs.realpathSync(RELEASE_ROOT);
    const dmg = requireRegularFile(args.dmg, "DMG");
    const app = requireDirectory(args.app, "app");
    const sbomFile = requireRegularFile(args.sbom, "SBOM");
    const rcsSourceFile = requireRegularFile(args.rcsSource, "RCS corresponding source");
    if (
        path.basename(rcsSourceFile) !== RCS_CORRESPONDING_SOURCE_ASSET ||
        fs.statSync(rcsSourceFile).size > MAX_RCS_SOURCE_ARCHIVE_BYTES
    ) {
        throw new Error("RCS corresponding source has the wrong name or exceeds its byte limit");
    }
    requireInside(dmg, releaseRoot, "DMG");
    requireInside(app, releaseRoot, "app");

    const expectedDmgName = `Gator-${version}-arm64.dmg`;
    if (path.basename(dmg) !== expectedDmgName) {
        throw new Error(`release DMG must be named ${expectedDmgName}`);
    }
    if (path.basename(app) !== "Gator.app" || path.basename(path.dirname(app)) !== "mac-arm64") {
        throw new Error("release app must be the exact mac-arm64/Gator.app package output");
    }

    const resources = path.join(app, "Contents", "Resources");
    const metadataFile = requireRegularFile(path.join(resources, "gator-build-metadata.json"), "build metadata");
    const nativeManifestFile = requireRegularFile(
        path.join(resources, "appResources", "native-binary-manifest.json"),
        "native-binary manifest"
    );
    const metadata = validateBuildMetadata(readJson(metadataFile, "build metadata"));
    if (
        metadata.version !== version ||
        metadata.commit !== commit ||
        metadata.sourceDirty !== false ||
        metadata.architecture !== "arm64"
    ) {
        throw new Error("embedded build metadata does not match the clean tagged ARM64 release input");
    }
    const nativeManifest = readJson(nativeManifestFile, "native-binary manifest");
    const sourceBinding = rcsSourceBindingFromNativeManifest(nativeManifest);
    const sbom = readJson(sbomFile, "release SBOM");
    validateSbom(sbom, version);

    const outputParent = path.dirname(args.output);
    fs.mkdirSync(outputParent, { recursive: true, mode: 0o700 });
    const temporary = `${args.output}.tmp-${process.pid}`;
    fs.mkdirSync(temporary, { mode: 0o700 });
    try {
        const prefix = `Gator-${args.tag}-arm64`;
        const names = {
            installer: `${prefix}.dmg`,
            sbom: `${prefix}.sbom.cdx.json`,
            nativeBinaryManifest: `${prefix}.native-binary-manifest.json`,
            buildMetadata: `${prefix}.build-metadata.json`,
            correspondingSource: RCS_CORRESPONDING_SOURCE_ASSET
        };
        const stagedRcsSource = path.join(temporary, names.correspondingSource);
        await stageAndVerifyRcsSource({
            source: rcsSourceFile,
            destination: stagedRcsSource,
            expectedSha256: args.rcsSourceSha256,
            verify: stagedSource =>
                verifyRcsCorrespondingSourceArchive(stagedSource, {
                    tag: args.tag,
                    commit,
                    ...sourceBinding
                })
        });
        const files = [
            { name: names.installer, source: dmg },
            { name: names.sbom, source: sbomFile },
            { name: names.nativeBinaryManifest, source: nativeManifestFile },
            { name: names.buildMetadata, source: metadataFile }
        ];
        for (const file of files) {
            fs.copyFileSync(file.source, path.join(temporary, file.name), fs.constants.COPYFILE_EXCL);
            fs.chmodSync(path.join(temporary, file.name), 0o644);
        }

        const evidenceName = `${prefix}.release-evidence.json`;
        const evidence = {
            schemaVersion: 2,
            product: "Gator",
            version,
            tag: args.tag,
            commit,
            architecture: "arm64",
            buildMetadata: names.buildMetadata,
            nativeBinaryManifest: names.nativeBinaryManifest,
            sbom: names.sbom,
            installer: names.installer,
            correspondingSource: names.correspondingSource
        };
        fs.writeFileSync(path.join(temporary, evidenceName), `${JSON.stringify(evidence, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o644,
            flag: "wx"
        });

        const checksumNames = [...files.map(file => file.name), names.correspondingSource, evidenceName].sort();
        const checksumLines = [];
        for (const name of checksumNames) {
            checksumLines.push(`${await sha256(path.join(temporary, name))}  ${name}`);
        }
        fs.writeFileSync(path.join(temporary, "SHA256SUMS"), `${checksumLines.join("\n")}\n`, {
            encoding: "utf8",
            mode: 0o644,
            flag: "wx"
        });
        fs.renameSync(temporary, args.output);
        fs.chmodSync(args.output, 0o755);
    } catch (error) {
        fs.rmSync(temporary, { recursive: true, force: true });
        throw error;
    }

    console.log(`Prepared seven fixed release-evidence files for ${args.tag} (${commit}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(`Release evidence failed: ${error instanceof Error ? error.message : "unknown error"}`);
        process.exitCode = 1;
    });
}

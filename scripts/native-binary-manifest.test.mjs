import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const payloadRoot = path.join(repositoryRoot, "packages/server/appResources");
const privateApiRoot = path.join(payloadRoot, "private-api");
const privateApiAuditRoot = path.join(privateApiRoot, "local-audit");
const approvedMessagesHelperPath = path.join(privateApiRoot, "macos11", "BlueBubblesHelper.dylib");
const manifest = JSON.parse(fs.readFileSync(path.join(payloadRoot, "native-binary-manifest.json"), "utf8"));
const expectedLicenses = {
    "gator-rcs": {
        spdx: "AGPL-3.0-or-later",
        sourceFile: "packages/rcs-sidecar/LICENSE",
        packagedPath: "licenses/gator-rcs-AGPL-3.0-or-later.txt",
        sha256: "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0",
        correspondingSourceAsset: "gator-rcs-corresponding-source.tar.gz",
        sourceRevision: "same-commit"
    },
    zrok: {
        spdx: "Apache-2.0",
        sourceFile: "packages/server/appResources/licenses/zrok-2.0.4-Apache-2.0.txt",
        packagedPath: "licenses/zrok-2.0.4-Apache-2.0.txt",
        sha256: "a1ac6968b53d0542a930420fc9933ee1ec3644bcf4278c77e8909c1876349dee"
    },
    BlueBubblesHelper: {
        spdx: "Apache-2.0",
        sourceFile: "packages/server/appResources/licenses/bluebubbles-helper-Apache-2.0.txt",
        packagedPath: "licenses/bluebubbles-helper-Apache-2.0.txt",
        sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"
    },
    "gator-video-poster": {
        spdx: "Apache-2.0",
        sourceFile: "LICENSE",
        packagedPath: "licenses/gator-video-poster-Apache-2.0.txt",
        sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"
    }
};
const expectedBundledLicenses = {
    BlueBubblesHelper: [
        {
            spdx: "LicenseRef-Public-Domain OR BSD-3-Clause",
            sourceFile:
                "packages/server/appResources/licenses/CocoaAsyncSocket-7.6.5-Public-Domain-or-BSD-3-Clause.txt",
            packagedPath: "licenses/CocoaAsyncSocket-7.6.5-Public-Domain-or-BSD-3-Clause.txt",
            sha256: "a591e14acf21833e30d4dc8206bbbeaa36bc29e0447c6d05e544ea2f3ae4581d"
        }
    ]
};
const expectedZrokEntry = {
    path: "packages/server/appResources/macos/daemons/zrok/arm64/zrok",
    product: "zrok",
    version: "2.0.4",
    size: 91046448,
    sha256: "e33e92b5510bf7854e38548c5e2f54f535bac62af8db5996ec65152378787104",
    architectures: ["arm64"],
    sourceSignature: {
        kind: "adhoc",
        identifier: "zrok2",
        hardenedRuntime: true,
        entitlements: [],
        verification: "valid"
    },
    license: expectedLicenses.zrok,
    provenance: {
        status: "verified-upstream-release",
        sourceRepository: "https://github.com/openziti/zrok",
        sourceRevision: "6ff920390e77bf04b8e64871a049400cc417d871",
        releaseUrl: "https://github.com/openziti/zrok/releases/tag/v2.0.4",
        archiveUrl: "https://github.com/openziti/zrok/releases/download/v2.0.4/zrok_2.0.4_darwin_arm64.tar.gz",
        archiveSha256: "ad90ee0730bdd066a0a95c1f57bb250bac1b2d5c474ba662043820ea0d2b7e86",
        archiveMember: "zrok2",
        upstreamPayloadSha256: "82fd31ae9f4c7e73dfd96f1206f4ec828a235c5ea1f9af3e9ed0131a11e1bb17",
        sourceBinarySha256: "e33e92b5510bf7854e38548c5e2f54f535bac62af8db5996ec65152378787104",
        sourceArchiveUrl: "https://github.com/openziti/zrok/releases/download/v2.0.4/source-v2.0.4.tar.gz",
        sourceArchiveSha256: "4da44266316277b4f4b219dd22098534d273f52b08950fca1b22914aebf6f393",
        sbomUrl: "https://github.com/openziti/zrok/releases/download/v2.0.4/sbom-v2.0.4.spdx.json",
        sbomSha256: "ca672b464d946a166579a717e0951c12cf6435c379711e398d92cadf971d2bd6",
        attestation: {
            predicateType: "https://slsa.dev/provenance/v1",
            signerWorkflow: "https://github.com/openziti/zrok/.github/workflows/release.yml@refs/tags/v2.0.4",
            sourceRef: "refs/tags/v2.0.4",
            sourceRevision: "6ff920390e77bf04b8e64871a049400cc417d871",
            runnerEnvironment: "github-hosted",
            transparencyLog: "https://rekor.sigstore.dev"
        },
        upstreamSourceSignature: {
            kind: "developer-id",
            teamIdentifier: "MN5S649TXM",
            verification: "invalid",
            note: "The checksum- and attestation-matched upstream payload reports this Team ID but fails macOS strict code-signature verification."
        },
        admissionTransform:
            "codesign --force --sign - --identifier zrok2 --options runtime --timestamp=none <verified-upstream-payload>"
    },
    securityReview: {
        status: "reviewed-v2-release",
        note: "The adapter uses only the reviewed v2 public-share path with explicit open, headless, and force-local flags. Package verification is a release gate; live-tunnel verification is required only when zrok is selected for deployment."
    }
};
const messagesHelperBuildCommand =
    "pod install --deployment && xcodebuild -workspace BlueBubblesHelper.xcworkspace -scheme 'BlueBubblesHelper DyLib' -configuration Release -destination 'generic/platform=macOS' -derivedDataPath <derived-data> ARCHS=arm64e ONLY_ACTIVE_ARCH=NO EXCLUDED_ARCHS= MACOSX_DEPLOYMENT_TARGET=26.0 CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO ENABLE_USER_SCRIPT_SANDBOXING=NO SKIP_INSTALL=YES build";
const expectedMessagesHelperContract = {
    path: "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib",
    product: "BlueBubblesHelper",
    version: "0.0.20",
    size: 676752,
    sha256: "1377ed65360b52fa2d7c026848a2f593f69c5a18e08da439181d7ec6edc0cf78",
    architectures: ["arm64e"],
    helperRole: "messages",
    helperProtocolVersion: 3,
    minimumMacOS: "26.0",
    sdk: "27.0",
    installName: "@rpath/BlueBubblesHelper.dylib",
    machOUuid: "37755A18-AF94-3692-9947-695CD72B824D",
    packagingPolicy: { allowedTransforms: ["developer-id-resign-v1", "local-adhoc-resign-v1"] },
    sourceSignature: {
        kind: "apple-development",
        identifier: "BlueBubblesHelper",
        teamIdentifier: "L7FS2LN3TW",
        certificateSha1: "250D123DD98D8292B2CB88D9224F9CF88496494D",
        hardenedRuntime: true,
        entitlements: [],
        verification: "valid"
    },
    license: expectedLicenses.BlueBubblesHelper,
    bundledLicenses: expectedBundledLicenses.BlueBubblesHelper,
    provenance: {
        status: "pinned-repository-bundle",
        sourceRepository: "https://github.com/BlueBubblesApp/bluebubbles-helper.git",
        sourceRevision: "008ba90f154793a86a706ece536f8a1947bcb0f3",
        sourceDirectory: "Messages/MacOS-11+",
        sourceBundlePath:
            "provenance/bluebubbles-helper/bluebubbles-helper-008ba90f154793a86a706ece536f8a1947bcb0f3.bundle",
        sourceBundleSha256: "2818acd0946a32ee2f87c988b4c59ea1b768e0880d39b06d0d184e5ec2d03b53",
        sourceBinarySize: 676752,
        sourceBinarySha256: "1377ed65360b52fa2d7c026848a2f593f69c5a18e08da439181d7ec6edc0cf78",
        unsignedBuildSha256: "35eef3d2527e81af8db0e31671c58b63e37e9a6caeb6c8261db078e832cbb9fe",
        buildCommand: messagesHelperBuildCommand,
        buildEnvironment: {
            xcode: "27.1 (27A9275)",
            cocoaPods: "1.17.0"
        },
        admissionTransform:
            "codesign --force --sign 250D123DD98D8292B2CB88D9224F9CF88496494D --identifier BlueBubblesHelper --options runtime --timestamp=none <verified-build-output>"
    },
    securityReviewStatus: "source-reviewed"
};

function sha256(file) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** One digest over the non-test Go files directly in `sourceRoot`, by name and content. */
function goSourceDigest(sourceRoot) {
    const digest = createHash("sha256");
    const names = fs
        .readdirSync(sourceRoot)
        .filter(name => name.endsWith(".go") && !name.endsWith("_test.go"))
        .sort();
    for (const name of names) digest.update(`${name}\0${sha256(path.join(sourceRoot, name))}\n`);
    return digest.digest("hex");
}

function nativePayloads(directory) {
    const found = [];
    const visit = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            // Packaging admits one exact reviewed Messages dylib. Historical audit copies and all
            // other Private API files remain outside the native payload inventory.
            if (entry.isDirectory() && absolute !== privateApiAuditRoot) visit(absolute);
            else if (entry.isFile()) {
                const isPrivateApiFile = absolute.startsWith(`${privateApiRoot}${path.sep}`);
                if (isPrivateApiFile && absolute !== approvedMessagesHelperPath) continue;
                const mode = fs.statSync(absolute).mode;
                if ((mode & 0o111) !== 0 || entry.name.endsWith(".dylib")) {
                    found.push(path.relative(repositoryRoot, absolute).split(path.sep).join("/"));
                }
            }
        }
    };
    visit(directory);
    return found.sort();
}

function manifestViolations(document, { hash = sha256 } = {}) {
    const violations = [];
    if (document?.schemaVersion !== 1) violations.push("unsupported schemaVersion");
    if (!Array.isArray(document?.files)) return [...violations, "files must be an array"];

    const paths = document.files.map(entry => entry?.path);
    if (new Set(paths).size !== paths.length) violations.push("manifest paths must be unique");
    const expected = nativePayloads(payloadRoot);
    const declared = paths.filter(value => typeof value === "string").sort();
    if (JSON.stringify(declared) !== JSON.stringify(expected)) {
        violations.push("manifest inventory does not match packaged native payloads");
    }

    for (const entry of document.files) {
        const label = typeof entry?.path === "string" ? entry.path : "<missing path>";
        if (
            typeof entry?.path !== "string" ||
            path.posix.normalize(entry.path) !== entry.path ||
            !entry.path.startsWith("packages/server/appResources/")
        ) {
            violations.push(`${label}: unsafe or missing path`);
            continue;
        }
        if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? "")) {
            violations.push(`${label}: missing or invalid SHA-256`);
        }
        if (!Number.isSafeInteger(entry.size) || entry.size <= 0) {
            violations.push(`${label}: invalid size`);
        }
        if (!Array.isArray(entry.architectures) || entry.architectures.length === 0) {
            violations.push(`${label}: missing architecture inventory`);
        }
        if (
            !entry.sourceSignature ||
            typeof entry.sourceSignature !== "object" ||
            typeof entry.sourceSignature.kind !== "string" ||
            entry.sourceSignature.kind.length === 0
        ) {
            violations.push(`${label}: missing source signature metadata`);
        }
        if (entry.signature !== undefined) {
            violations.push(`${label}: ambiguous packaged signature metadata must not be present`);
        }
        const expectedLicense = expectedLicenses[entry.product];
        if (!expectedLicense) {
            violations.push(`${label}: unknown native product license policy`);
        } else if (
            !entry.license ||
            typeof entry.license !== "object" ||
            Array.isArray(entry.license) ||
            JSON.stringify(entry.license) !== JSON.stringify(expectedLicense)
        ) {
            violations.push(`${label}: native license metadata does not match the reviewed policy`);
        } else {
            const sourceFile = entry.license.sourceFile;
            const packagedPath = entry.license.packagedPath;
            if (
                path.posix.normalize(sourceFile) !== sourceFile ||
                path.posix.isAbsolute(sourceFile) ||
                sourceFile === ".." ||
                sourceFile.startsWith("../")
            ) {
                violations.push(`${label}: unsafe native license source path`);
            }
            if (
                path.posix.normalize(packagedPath) !== packagedPath ||
                path.posix.isAbsolute(packagedPath) ||
                !packagedPath.startsWith("licenses/")
            ) {
                violations.push(`${label}: unsafe packaged native license path`);
            }
            const absoluteLicense = path.join(repositoryRoot, ...sourceFile.split("/"));
            if (!fs.existsSync(absoluteLicense) || !fs.lstatSync(absoluteLicense).isFile()) {
                violations.push(`${label}: native license source file is missing`);
            } else if (sha256(absoluteLicense) !== entry.license.sha256) {
                violations.push(`${label}: native license SHA-256 mismatch`);
            }
        }
        const expectedAdditionalLicenses = expectedBundledLicenses[entry.product] ?? [];
        const actualAdditionalLicenses = entry.bundledLicenses ?? [];
        if (JSON.stringify(actualAdditionalLicenses) !== JSON.stringify(expectedAdditionalLicenses)) {
            violations.push(`${label}: bundled native license metadata does not match the reviewed policy`);
        } else {
            for (const bundledLicense of actualAdditionalLicenses) {
                const sourceFile = bundledLicense.sourceFile;
                const packagedPath = bundledLicense.packagedPath;
                if (
                    typeof sourceFile !== "string" ||
                    path.posix.normalize(sourceFile) !== sourceFile ||
                    path.posix.isAbsolute(sourceFile) ||
                    sourceFile === ".." ||
                    sourceFile.startsWith("../")
                ) {
                    violations.push(`${label}: unsafe bundled native license source path`);
                    continue;
                }
                if (
                    typeof packagedPath !== "string" ||
                    path.posix.normalize(packagedPath) !== packagedPath ||
                    path.posix.isAbsolute(packagedPath) ||
                    !packagedPath.startsWith("licenses/")
                ) {
                    violations.push(`${label}: unsafe packaged bundled native license path`);
                    continue;
                }
                const absoluteLicense = path.join(repositoryRoot, ...sourceFile.split("/"));
                if (!fs.existsSync(absoluteLicense) || !fs.lstatSync(absoluteLicense).isFile()) {
                    violations.push(`${label}: bundled native license source file is missing`);
                } else if (sha256(absoluteLicense) !== bundledLicense.sha256) {
                    violations.push(`${label}: bundled native license SHA-256 mismatch`);
                }
            }
        }
        if (typeof entry.version !== "string" || entry.version.length === 0) {
            violations.push(`${label}: missing version`);
        }
        const absolute = path.join(repositoryRoot, entry.path);
        if (!fs.existsSync(absolute) || !fs.lstatSync(absolute).isFile()) {
            violations.push(`${label}: payload is missing or is not a regular file`);
            continue;
        }
        if (fs.statSync(absolute).size !== entry.size) violations.push(`${label}: size mismatch`);
        if (/^[0-9a-f]{64}$/.test(entry.sha256 ?? "") && hash(absolute) !== entry.sha256) {
            violations.push(`${label}: SHA-256 mismatch`);
        }

        const status = entry.provenance?.status;
        if (status === "same-commit-source") {
            for (const key of [
                "sourceDirectory",
                "sourceRevision",
                "sourceBinarySha256",
                "goModSha256",
                "goSumSha256",
                "goSourceSha256",
                "buildCommand"
            ]) {
                if (typeof entry.provenance[key] !== "string" || entry.provenance[key].length === 0) {
                    violations.push(`${label}: incomplete same-commit provenance (${key})`);
                }
            }
            const sourceDirectory = entry.provenance.sourceDirectory;
            if (
                typeof sourceDirectory !== "string" ||
                path.posix.normalize(sourceDirectory) !== sourceDirectory ||
                path.posix.isAbsolute(sourceDirectory) ||
                sourceDirectory === ".." ||
                sourceDirectory.startsWith("../")
            ) {
                violations.push(`${label}: unsafe same-commit source directory`);
            } else {
                const sourceRoot = path.join(repositoryRoot, ...sourceDirectory.split("/"));
                if (!fs.existsSync(sourceRoot) || !fs.lstatSync(sourceRoot).isDirectory()) {
                    violations.push(`${label}: same-commit source directory is missing`);
                } else {
                    for (const [key, filename] of [
                        ["goModSha256", "go.mod"],
                        ["goSumSha256", "go.sum"]
                    ]) {
                        const declaredHash = entry.provenance[key];
                        const sourceFile = path.join(sourceRoot, filename);
                        if (!/^[0-9a-f]{64}$/.test(declaredHash ?? "")) {
                            violations.push(`${label}: invalid same-commit ${filename} SHA-256`);
                        } else if (!fs.existsSync(sourceFile) || !fs.lstatSync(sourceFile).isFile()) {
                            violations.push(`${label}: same-commit ${filename} is missing`);
                        } else if (sha256(sourceFile) !== declaredHash) {
                            violations.push(`${label}: same-commit ${filename} SHA-256 mismatch`);
                        }
                    }
                    // The binary is committed, so its tests pass without it. This digest fails the
                    // check when the Go source changes and the binary was not rebuilt with it.
                    if (!/^[0-9a-f]{64}$/.test(entry.provenance.goSourceSha256 ?? "")) {
                        violations.push(`${label}: invalid same-commit Go source SHA-256`);
                    } else if (goSourceDigest(sourceRoot) !== entry.provenance.goSourceSha256) {
                        violations.push(
                            `${label}: the Go source changed since the binary was built; rebuild the binary and update goSourceSha256`
                        );
                    }
                    const goModFile = path.join(sourceRoot, "go.mod");
                    if (fs.existsSync(goModFile) && fs.lstatSync(goModFile).isFile()) {
                        const goMod = fs.readFileSync(goModFile, "utf8");
                        const goVersion = /^go ([0-9]+\.[0-9]+\.[0-9]+)$/m.exec(goMod)?.[1];
                        const expectedBuildCommand = goVersion
                            ? `GOTOOLCHAIN=go${goVersion} GOWORK=off GOPROXY=https://proxy.golang.org,direct GOSUMDB=sum.golang.org go mod vendor && GOTOOLCHAIN=go${goVersion} GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -mod=vendor -trimpath -buildvcs=false -o <output> .`
                            : undefined;
                        if (!goVersion) {
                            violations.push(`${label}: same-commit go.mod must pin an exact Go patch release`);
                        } else if (entry.provenance.buildCommand !== expectedBuildCommand) {
                            violations.push(`${label}: same-commit build command does not match go.mod`);
                        }
                    }
                }
            }
            if (entry.provenance.sourceRevision !== "same-commit") {
                violations.push(`${label}: invalid same-commit source revision`);
            }
            if (!/^[0-9a-f]{64}$/.test(entry.provenance.sourceBinarySha256 ?? "")) {
                violations.push(`${label}: invalid same-commit source binary SHA-256`);
            } else if (hash(absolute) !== entry.provenance.sourceBinarySha256) {
                violations.push(`${label}: same-commit source binary SHA-256 mismatch`);
            }
        } else if (status === "same-commit-swift-source") {
            // Gator's own Swift tool (packages/video-poster). Every source file's hash is pinned, so
            // changing the source without rebuilding and re-pinning the bundled program fails here.
            for (const key of ["sourceDirectory", "sourceRevision", "sourceBinarySha256", "buildCommand"]) {
                if (typeof entry.provenance[key] !== "string" || entry.provenance[key].length === 0) {
                    violations.push(`${label}: incomplete Swift same-commit provenance (${key})`);
                }
            }
            if (entry.provenance.sourceRevision !== "same-commit") {
                violations.push(`${label}: invalid same-commit source revision`);
            }
            if (!/^[0-9a-f]{64}$/.test(entry.provenance.sourceBinarySha256 ?? "")) {
                violations.push(`${label}: invalid same-commit source binary SHA-256`);
            } else if (hash(absolute) !== entry.provenance.sourceBinarySha256) {
                violations.push(`${label}: same-commit source binary SHA-256 mismatch`);
            }
            const sourceDirectory = entry.provenance.sourceDirectory;
            const sourceFiles = entry.provenance.sourceFiles;
            if (
                typeof sourceDirectory !== "string" ||
                path.posix.normalize(sourceDirectory) !== sourceDirectory ||
                path.posix.isAbsolute(sourceDirectory) ||
                sourceDirectory === ".." ||
                sourceDirectory.startsWith("../")
            ) {
                violations.push(`${label}: unsafe same-commit source directory`);
            } else if (entry.provenance.buildCommand !== `bash ${sourceDirectory}/build.sh <output>`) {
                violations.push(`${label}: Swift build command must be the package's build.sh`);
            }
            if (!sourceFiles || typeof sourceFiles !== "object" || Array.isArray(sourceFiles)) {
                violations.push(`${label}: missing Swift source file hashes`);
            } else if (typeof sourceDirectory === "string") {
                const sourceRoot = path.join(repositoryRoot, ...sourceDirectory.split("/"));
                const onDisk = fs.existsSync(sourceRoot)
                    ? fs
                          .readdirSync(sourceRoot)
                          .filter(name => name.endsWith(".swift") || name === "build.sh")
                          .sort()
                    : [];
                if (JSON.stringify(Object.keys(sourceFiles).sort()) !== JSON.stringify(onDisk)) {
                    violations.push(`${label}: Swift source file list does not match ${sourceDirectory}`);
                }
                for (const [name, declaredHash] of Object.entries(sourceFiles)) {
                    const sourceFile = path.join(sourceRoot, name);
                    if (name.includes("/") || !fs.existsSync(sourceFile) || !fs.lstatSync(sourceFile).isFile()) {
                        violations.push(`${label}: Swift source file ${name} is missing`);
                    } else if (sha256(sourceFile) !== declaredHash) {
                        violations.push(`${label}: Swift source file ${name} SHA-256 mismatch`);
                    }
                }
            }
            const environment = entry.provenance.buildEnvironment;
            if (typeof environment?.xcode !== "string" || typeof environment?.swift !== "string") {
                violations.push(`${label}: missing Swift build environment`);
            }
            if (entry.securityReview?.status !== "source-reviewed") {
                violations.push(`${label}: Swift same-commit payload must be source-reviewed`);
            }
        } else if (status === "verified-upstream-release") {
            for (const key of ["sourceRepository", "sourceRevision", "releaseUrl", "archiveUrl", "archiveSha256"]) {
                if (typeof entry.provenance[key] !== "string" || entry.provenance[key].length === 0) {
                    violations.push(`${label}: incomplete upstream provenance (${key})`);
                }
            }
            if (!/^[0-9a-f]{64}$/.test(entry.provenance.archiveSha256 ?? "")) {
                violations.push(`${label}: invalid upstream archive SHA-256`);
            }
        } else if (status === "pinned-repository-bundle") {
            for (const key of [
                "sourceRepository",
                "sourceRevision",
                "sourceDirectory",
                "sourceBundlePath",
                "sourceBundleSha256",
                "sourceBinarySha256",
                "unsignedBuildSha256",
                "buildCommand",
                "admissionTransform"
            ]) {
                if (typeof entry.provenance[key] !== "string" || entry.provenance[key].length === 0) {
                    violations.push(`${label}: incomplete repository-bundle provenance (${key})`);
                }
            }
            if (!/^[0-9a-f]{40}$/.test(entry.provenance.sourceRevision ?? "")) {
                violations.push(`${label}: invalid repository-bundle source revision`);
            }
            for (const key of ["sourceBundleSha256", "sourceBinarySha256", "unsignedBuildSha256"]) {
                if (!/^[0-9a-f]{64}$/.test(entry.provenance[key] ?? "")) {
                    violations.push(`${label}: invalid repository-bundle ${key}`);
                }
            }
            if (!Number.isSafeInteger(entry.provenance.sourceBinarySize) || entry.provenance.sourceBinarySize <= 0) {
                violations.push(`${label}: invalid repository-bundle sourceBinarySize`);
            }
            if (
                /^[0-9a-f]{64}$/.test(entry.provenance.sourceBinarySha256 ?? "") &&
                hash(absolute) !== entry.provenance.sourceBinarySha256
            ) {
                violations.push(`${label}: repository-bundle source binary SHA-256 mismatch`);
            }
            if (entry.provenance.sourceBinarySize !== fs.statSync(absolute).size) {
                violations.push(`${label}: repository-bundle source binary size mismatch`);
            }
            if (
                entry.product === "BlueBubblesHelper" &&
                (JSON.stringify(entry.packagingPolicy) !==
                    JSON.stringify({ allowedTransforms: ["developer-id-resign-v1", "local-adhoc-resign-v1"] }) ||
                    entry.packagingTransform !== undefined)
            ) {
                violations.push(`${label}: tracked helper packaging policy is invalid`);
            }
            const sourceDirectory = entry.provenance.sourceDirectory;
            if (
                typeof sourceDirectory !== "string" ||
                path.posix.normalize(sourceDirectory) !== sourceDirectory ||
                path.posix.isAbsolute(sourceDirectory) ||
                sourceDirectory === ".." ||
                sourceDirectory.startsWith("../")
            ) {
                violations.push(`${label}: unsafe repository-bundle source directory`);
            }
            const sourceBundlePath = entry.provenance.sourceBundlePath;
            if (
                typeof sourceBundlePath !== "string" ||
                path.posix.normalize(sourceBundlePath) !== sourceBundlePath ||
                path.posix.isAbsolute(sourceBundlePath) ||
                !sourceBundlePath.startsWith("provenance/bluebubbles-helper/")
            ) {
                violations.push(`${label}: unsafe repository source bundle path`);
            } else {
                const sourceBundle = path.join(repositoryRoot, ...sourceBundlePath.split("/"));
                if (!fs.existsSync(sourceBundle) || !fs.lstatSync(sourceBundle).isFile()) {
                    violations.push(`${label}: repository source bundle is missing`);
                } else if (sha256(sourceBundle) !== entry.provenance.sourceBundleSha256) {
                    violations.push(`${label}: repository source bundle SHA-256 mismatch`);
                } else {
                    const bundleCheck = spawnSync("git", ["bundle", "verify", sourceBundle], { encoding: "utf8" });
                    const bundleDetails = `${bundleCheck.stdout}\n${bundleCheck.stderr}`;
                    if (bundleCheck.status !== 0) {
                        violations.push(`${label}: repository source bundle is invalid`);
                    } else if (!bundleDetails.includes(`${entry.provenance.sourceRevision} refs/heads/master`)) {
                        violations.push(`${label}: repository source bundle does not contain the reviewed revision`);
                    }
                }
            }
            if (
                !entry.provenance.buildEnvironment ||
                typeof entry.provenance.buildEnvironment !== "object" ||
                Array.isArray(entry.provenance.buildEnvironment)
            ) {
                violations.push(`${label}: missing repository-bundle build environment`);
            }
            if (entry.securityReview?.status !== "source-reviewed") {
                violations.push(`${label}: repository-bundle payload must be source-reviewed`);
            }
        } else if (status === "hash-only") {
            if (typeof entry.provenance.limitation !== "string" || entry.provenance.limitation.length < 20) {
                violations.push(`${label}: hash-only provenance must state its limitation`);
            }
            if (entry.securityReview?.status !== "provenance-incomplete") {
                violations.push(`${label}: hash-only payload must remain visibly incomplete`);
            }
        } else {
            violations.push(`${label}: unknown provenance status`);
        }
    }
    return violations;
}

test("every packaged native payload has exact, honest integrity metadata", () => {
    assert.deepEqual(manifestViolations(manifest), []);
});

test("native inventory admits only the exact reviewed helper path from the Private API tree", () => {
    const privateApiPayloads = nativePayloads(payloadRoot).filter(value =>
        value.startsWith("packages/server/appResources/private-api/")
    );
    assert.deepEqual(privateApiPayloads, [expectedMessagesHelperContract.path]);
});

test("zrok source provenance and admission transform stay pinned to the reviewed v2.0.4 payload", () => {
    const zrokEntries = manifest.files.filter(entry => entry?.product === "zrok");
    assert.equal(zrokEntries.length, 1, "the native manifest must contain exactly one zrok payload");
    assert.deepEqual(zrokEntries[0], expectedZrokEntry);
});

test("the admitted Messages helper stays pinned to its reviewed protocol, source, and signing boundary", () => {
    const entries = manifest.files.filter(entry => entry?.product === "BlueBubblesHelper");
    assert.equal(entries.length, 1, "the native manifest must contain exactly one Messages helper");
    const entry = entries[0];
    assert.deepEqual(
        {
            path: entry.path,
            product: entry.product,
            version: entry.version,
            size: entry.size,
            sha256: entry.sha256,
            architectures: entry.architectures,
            helperRole: entry.helperRole,
            helperProtocolVersion: entry.helperProtocolVersion,
            minimumMacOS: entry.minimumMacOS,
            sdk: entry.sdk,
            installName: entry.installName,
            machOUuid: entry.machOUuid,
            packagingPolicy: entry.packagingPolicy,
            sourceSignature: entry.sourceSignature,
            license: entry.license,
            bundledLicenses: entry.bundledLicenses,
            provenance: entry.provenance,
            securityReviewStatus: entry.securityReview?.status
        },
        expectedMessagesHelperContract
    );
});

test("the tracked source manifest cannot contain forged final Developer-ID evidence", () => {
    const fixture = structuredClone(manifest);
    const entry = fixture.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.packagingTransform = { kind: "developer-id-resign-v1" };
    assert.ok(manifestViolations(fixture).some(violation => violation.includes("packaging policy is invalid")));
});

test("manifest architectures and source signatures match each pre-packaging Mach-O payload", () => {
    for (const entry of manifest.files) {
        const absolute = path.join(repositoryRoot, entry.path);
        const architectureCheck = spawnSync("/usr/bin/lipo", ["-archs", absolute], {
            encoding: "utf8"
        });
        assert.equal(architectureCheck.status, 0, `${entry.path}: lipo inspection failed`);
        assert.deepEqual(
            new Set(architectureCheck.stdout.trim().split(/\s+/)),
            new Set(entry.architectures),
            `${entry.path}: architecture inventory drifted`
        );

        const signatureCheck = spawnSync("/usr/bin/codesign", ["-dvv", absolute], {
            encoding: "utf8"
        });
        assert.equal(signatureCheck.status, 0, `${entry.path}: signature inspection failed`);
        const details = `${signatureCheck.stdout}\n${signatureCheck.stderr}`;
        if (entry.sourceSignature.kind === "developer-id" || entry.sourceSignature.kind === "apple-development") {
            assert.match(details, new RegExp(`TeamIdentifier=${entry.sourceSignature.teamIdentifier}\\b`));
            if (entry.sourceSignature.identifier) {
                assert.match(details, new RegExp(`Identifier=${entry.sourceSignature.identifier}\\b`));
            }
            const verification = spawnSync("/usr/bin/codesign", ["--verify", "--strict", absolute], {
                encoding: "utf8"
            });
            assert.equal(verification.status, 0, `${entry.path}: source signature is invalid`);
            if (entry.sourceSignature.certificateSha1) {
                const certificateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "gator-native-cert-"));
                try {
                    const certificatePrefix = path.join(certificateDirectory, "certificate");
                    const extraction = spawnSync(
                        "/usr/bin/codesign",
                        ["-d", `--extract-certificates=${certificatePrefix}`, absolute],
                        { encoding: "utf8" }
                    );
                    assert.equal(extraction.status, 0, `${entry.path}: certificate extraction failed`);
                    assert.equal(
                        createHash("sha1")
                            .update(fs.readFileSync(`${certificatePrefix}0`))
                            .digest("hex")
                            .toUpperCase(),
                        entry.sourceSignature.certificateSha1,
                        `${entry.path}: signing certificate SHA-1 drifted`
                    );
                } finally {
                    fs.rmSync(certificateDirectory, { recursive: true, force: true });
                }
            }
        } else {
            assert.match(details, /Signature=adhoc\b/, `${entry.path}: expected an ad-hoc signature`);
            if (entry.sourceSignature.kind === "linker-signed-adhoc") {
                assert.match(details, /\blinker-signed\b/);
            } else {
                assert.equal(entry.sourceSignature.kind, "adhoc", `${entry.path}: unknown signature kind`);
            }
        }

        if (entry.product === "BlueBubblesHelper") {
            assert.equal(entry.sourceSignature.hardenedRuntime, true);
            assert.match(details, /flags=0x[0-9a-f]*10000\(runtime\)/, `${entry.path}: hardened-runtime flags drifted`);
            const entitlementsCheck = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", "-", absolute], {
                encoding: "utf8"
            });
            assert.equal(entitlementsCheck.status, 0, `${entry.path}: entitlement inspection failed`);
            assert.equal(entitlementsCheck.stdout.trim(), "", `${entry.path}: unexpected entitlements`);

            const buildCheck = spawnSync("/usr/bin/xcrun", ["vtool", "-show-build", absolute], {
                encoding: "utf8"
            });
            assert.equal(buildCheck.status, 0, `${entry.path}: build-version inspection failed`);
            assert.match(buildCheck.stdout, new RegExp(`\\bminos\\s+${entry.minimumMacOS.replace(".", "\\.")}\\b`));
            assert.match(buildCheck.stdout, new RegExp(`\\bsdk\\s+${entry.sdk.replace(".", "\\.")}\\b`));

            const installNameCheck = spawnSync("/usr/bin/otool", ["-D", absolute], { encoding: "utf8" });
            assert.equal(installNameCheck.status, 0, `${entry.path}: install-name inspection failed`);
            assert.equal(installNameCheck.stdout.trim().split(/\r?\n/).at(-1), entry.installName);

            const uuidCheck = spawnSync("/usr/bin/dwarfdump", ["--uuid", absolute], { encoding: "utf8" });
            assert.equal(uuidCheck.status, 0, `${entry.path}: Mach-O UUID inspection failed`);
            assert.match(uuidCheck.stdout, new RegExp(`UUID: ${entry.machOUuid} \\(${entry.architectures[0]}\\)`));
        }
    }
});

test("the native payload gate rejects a missing binary hash", () => {
    const fixture = structuredClone(manifest);
    delete fixture.files[0].sha256;
    assert.ok(
        manifestViolations(fixture, { hash: () => fixture.files[0].sha256 }).some(violation =>
            violation.includes("missing or invalid SHA-256")
        )
    );
});

test("same-commit provenance rejects stale Go module hashes", () => {
    const fixture = structuredClone(manifest);
    fixture.files[0].provenance.goModSha256 = "0".repeat(64);
    assert.ok(manifestViolations(fixture).some(violation => violation.includes("go.mod SHA-256 mismatch")));
});

test("same-commit provenance rejects a stale pre-sign source binary hash", () => {
    const fixture = structuredClone(manifest);
    fixture.files[0].provenance.sourceBinarySha256 = "0".repeat(64);
    assert.ok(manifestViolations(fixture).some(violation => violation.includes("source binary SHA-256 mismatch")));
});

test("same-commit provenance rejects a stale Go toolchain command", () => {
    const fixture = structuredClone(manifest);
    const entry = fixture.files.find(candidate => candidate.provenance?.status === "same-commit-source");
    assert.ok(entry);
    entry.provenance.buildCommand = entry.provenance.buildCommand.replace(/GOTOOLCHAIN=go\S+/, "GOTOOLCHAIN=go0.0.0");
    assert.ok(manifestViolations(fixture).some(violation => violation.includes("build command does not match go.mod")));
});

test("Swift same-commit provenance rejects a changed source, an unpinned source and a stale binary", () => {
    const posterEntry = document => document.files.find(entry => entry.product === "gator-video-poster");

    const changedSource = structuredClone(manifest);
    posterEntry(changedSource).provenance.sourceFiles["main.swift"] = "0".repeat(64);
    assert.ok(manifestViolations(changedSource).some(violation => violation.includes("main.swift SHA-256 mismatch")));

    const unpinnedSource = structuredClone(manifest);
    delete posterEntry(unpinnedSource).provenance.sourceFiles["build.sh"];
    assert.ok(
        manifestViolations(unpinnedSource).some(violation =>
            violation.includes("Swift source file list does not match")
        )
    );

    const staleBinary = structuredClone(manifest);
    posterEntry(staleBinary).provenance.sourceBinarySha256 = "0".repeat(64);
    assert.ok(manifestViolations(staleBinary).some(violation => violation.includes("source binary SHA-256 mismatch")));

    const otherCommand = structuredClone(manifest);
    posterEntry(otherCommand).provenance.buildCommand = "swiftc main.swift";
    assert.ok(manifestViolations(otherCommand).some(violation => violation.includes("must be the package's build.sh")));
});

// The exact Xcode recorded in the manifest, when this Mac has it. Checked with xcode-select first,
// because on a Mac without developer tools a bare xcrun opens an install window instead of failing.
function recordedXcodeIsInstalled(environment) {
    if (process.platform !== "darwin") return false;
    if (spawnSync("xcode-select", ["-p"], { stdio: "ignore" }).status !== 0) return false;
    const xcode = spawnSync("xcodebuild", ["-version"], { encoding: "utf8" });
    const swift = spawnSync("xcrun", ["swiftc", "--version"], { encoding: "utf8" });
    const version = /^Xcode (\S+)\s+Build version (\S+)/.exec(xcode.stdout ?? "");
    return (
        xcode.status === 0 &&
        swift.status === 0 &&
        version !== null &&
        `${version[1]} (${version[2]})` === environment?.xcode &&
        `${swift.stdout}${swift.stderr}`.includes(environment?.swift)
    );
}

const videoPosterEntry = manifest.files.find(entry => entry?.product === "gator-video-poster");

test(
    "the bundled video poster rebuilds byte-for-byte from its source with the recorded Xcode",
    {
        skip: recordedXcodeIsInstalled(videoPosterEntry?.provenance?.buildEnvironment)
            ? false
            : `needs Xcode ${videoPosterEntry?.provenance?.buildEnvironment?.xcode} to reproduce the bundled bytes`
    },
    () => {
        const output = fs.mkdtempSync(path.join(os.tmpdir(), "gator-video-poster-rebuild-"));
        try {
            const build = spawnSync(
                "bash",
                [path.join(repositoryRoot, videoPosterEntry.provenance.sourceDirectory, "build.sh"), output],
                { encoding: "utf8" }
            );
            assert.equal(build.status, 0, build.stderr);
            assert.equal(
                sha256(path.join(output, "gator-video-poster")),
                videoPosterEntry.provenance.sourceBinarySha256,
                "rebuild the bundled copy with build.sh and update the manifest"
            );
        } finally {
            fs.rmSync(output, { recursive: true, force: true });
        }
    }
);

test("native license metadata rejects missing, changed, and unsafe evidence", () => {
    const missing = structuredClone(manifest);
    delete missing.files[0].license;
    assert.ok(manifestViolations(missing).some(violation => violation.includes("license metadata")));

    const changed = structuredClone(manifest);
    changed.files[1].license.sha256 = "0".repeat(64);
    assert.ok(manifestViolations(changed).some(violation => violation.includes("license metadata")));

    const unsafe = structuredClone(manifest);
    unsafe.files[0].license.packagedPath = "../LICENSE";
    assert.ok(manifestViolations(unsafe).some(violation => violation.includes("license metadata")));

    const missingBundled = structuredClone(manifest);
    delete missingBundled.files.find(entry => entry.product === "BlueBubblesHelper").bundledLicenses;
    assert.ok(manifestViolations(missingBundled).some(violation => violation.includes("bundled native license")));

    const changedBundled = structuredClone(manifest);
    changedBundled.files.find(entry => entry.product === "BlueBubblesHelper").bundledLicenses[0].sha256 = "0".repeat(
        64
    );
    assert.ok(manifestViolations(changedBundled).some(violation => violation.includes("bundled native license")));
});

test("legacy adjacent MD5 files cannot substitute for the trusted manifest", () => {
    const md5Files = [];
    const visit = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            if (entry.isDirectory()) visit(absolute);
            else if (entry.isFile() && entry.name.endsWith(".md5")) md5Files.push(absolute);
        }
    };
    visit(payloadRoot);
    assert.deepEqual(md5Files, []);
});

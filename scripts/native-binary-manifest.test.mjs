import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const payloadRoot = path.join(repositoryRoot, "packages/server/appResources");
const packagingExcludedRoot = path.join(payloadRoot, "private-api");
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
    }
};

function sha256(file) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function nativePayloads(directory) {
    const found = [];
    const visit = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            // Electron Builder excludes this entire tree. Ignored historical helpers may remain
            // here for local audit, but they are not packaged native payloads and must not be
            // mistaken for manifest inventory.
            if (entry.isDirectory() && absolute !== packagingExcludedRoot) visit(absolute);
            else if (entry.isFile()) {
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
        } else if (status === "verified-upstream-release") {
            for (const key of ["sourceRepository", "sourceRevision", "releaseUrl", "archiveUrl", "archiveSha256"]) {
                if (typeof entry.provenance[key] !== "string" || entry.provenance[key].length === 0) {
                    violations.push(`${label}: incomplete upstream provenance (${key})`);
                }
            }
            if (!/^[0-9a-f]{64}$/.test(entry.provenance.archiveSha256 ?? "")) {
                violations.push(`${label}: invalid upstream archive SHA-256`);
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
            const verification = spawnSync("/usr/bin/codesign", ["--verify", "--strict", absolute], {
                encoding: "utf8"
            });
            assert.equal(verification.status, 0, `${entry.path}: source signature is invalid`);
        } else {
            assert.match(details, /Signature=adhoc\b/, `${entry.path}: expected an ad-hoc signature`);
            if (entry.sourceSignature.kind === "linker-signed-adhoc") {
                assert.match(details, /\blinker-signed\b/);
            } else {
                assert.equal(entry.sourceSignature.kind, "adhoc", `${entry.path}: unknown signature kind`);
            }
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

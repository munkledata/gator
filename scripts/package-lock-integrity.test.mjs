import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lockfile = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package-lock.json"), "utf8"));

function isInstalledPackagePath(packagePath) {
    return packagePath.startsWith("node_modules/") || packagePath.includes("/node_modules/");
}

test("every registry package has trusted HTTPS provenance and a SHA-512 integrity hash", () => {
    assert.equal(lockfile.lockfileVersion, 3);

    let registryPackages = 0;
    let workspaceLinks = 0;

    for (const [packagePath, packageMetadata] of Object.entries(lockfile.packages ?? {})) {
        if (!isInstalledPackagePath(packagePath)) continue;

        if (packageMetadata.link === true) {
            workspaceLinks += 1;
            continue;
        }

        if (typeof packageMetadata.version !== "string") continue;
        registryPackages += 1;

        assert.equal(
            typeof packageMetadata.resolved,
            "string",
            `${packagePath} is missing its registry tarball URL`
        );
        assert.equal(
            typeof packageMetadata.integrity,
            "string",
            `${packagePath} is missing its integrity hash`
        );

        const tarballUrl = new URL(packageMetadata.resolved);
        assert.equal(tarballUrl.protocol, "https:", `${packagePath} must use HTTPS`);
        assert.equal(tarballUrl.hostname, "registry.npmjs.org", `${packagePath} uses an untrusted registry`);
        assert.equal(tarballUrl.port, "", `${packagePath} must not use a custom registry port`);
        assert.equal(tarballUrl.username, "", `${packagePath} must not embed registry credentials`);
        assert.equal(tarballUrl.password, "", `${packagePath} must not embed registry credentials`);
        assert.equal(tarballUrl.search, "", `${packagePath} must not include a registry query string`);
        assert.equal(tarballUrl.hash, "", `${packagePath} must not include a registry URL fragment`);
        assert.match(tarballUrl.pathname, /\.tgz$/, `${packagePath} must resolve to an npm tarball`);

        const integrityTokens = packageMetadata.integrity.trim().split(/\s+/u);
        assert.ok(
            integrityTokens.some((token) => /^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(token)),
            `${packagePath} must include a SHA-512 Subresource Integrity hash`
        );
    }

    assert.ok(registryPackages > 0, "expected at least one external registry package");
    assert.ok(workspaceLinks > 0, "expected workspace link entries to remain exempt");
});

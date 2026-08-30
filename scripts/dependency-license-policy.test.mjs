import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const repositoryRoot = new URL("../", import.meta.url);
const lock = JSON.parse(readFileSync(new URL("package-lock.json", repositoryRoot), "utf8"));
const policy = JSON.parse(
    readFileSync(new URL("config/dependency-license-policy.json", repositoryRoot), "utf8")
);

function registryPackage(location, entry) {
    return (
        (location.startsWith("node_modules/") || location.includes("/node_modules/")) &&
        typeof entry.version === "string" &&
        entry.link !== true
    );
}

function sha256(contents) {
    return createHash("sha256").update(contents).digest("hex");
}

function licenseInventory(lockDocument, allowed) {
    const registryEntries = Object.entries(lockDocument.packages).filter(([location, entry]) =>
        registryPackage(location, entry)
    );
    const missing = [];
    const disallowed = [];
    for (const [location, entry] of registryEntries) {
        if (typeof entry.license !== "string" || entry.license.trim() === "") {
            missing.push(location);
        } else if (!allowed.has(entry.license)) {
            disallowed.push(`${location}@${entry.version}: ${entry.license}`);
        }
    }
    return { registryEntries, missing, disallowed };
}

test("every npm dependency has a reviewed license or one exact evidence-backed exception", () => {
    assert.equal(policy.schemaVersion, 1);
    assert.equal(new Set(policy.allowedExpressions).size, policy.allowedExpressions.length);

    const allowed = new Set(policy.allowedExpressions);
    const exceptions = new Map(
        policy.missingMetadataExceptions.map(exception => [exception.path, exception])
    );
    assert.equal(exceptions.size, policy.missingMetadataExceptions.length);

    const { registryEntries, missing, disallowed } = licenseInventory(lock, allowed);
    assert.ok(registryEntries.length > 0, "expected npm registry packages in package-lock.json");

    assert.deepEqual(
        [...missing].sort(),
        [...exceptions.keys()].sort(),
        "missing license metadata must match the exact reviewed exception inventory"
    );
    assert.deepEqual(disallowed, [], "unreviewed npm license expressions are not allowed");

    for (const [location, exception] of exceptions) {
        const entry = lock.packages[location];
        assert.ok(entry, `license exception package is absent: ${location}`);
        assert.equal(entry.license, undefined, `${location} now declares a license; remove its exception`);
        assert.equal(entry.version, exception.version, `${location} exception version drifted`);
        assert.equal(entry.resolved, exception.resolved, `${location} exception source drifted`);
        assert.equal(entry.integrity, exception.integrity, `${location} exception integrity drifted`);
        assert.ok(
            allowed.has(exception.expectedLicense),
            `${location} exception claims an unapproved license`
        );

        const licenseContents = readFileSync(
            new URL(`${location}/${exception.licenseFile}`, repositoryRoot)
        );
        assert.equal(
            sha256(licenseContents),
            exception.licenseFileSha256,
            `${location} license evidence drifted`
        );
    }
});

test("the license gate rejects an unreviewed dependency fixture", () => {
    const fixture = structuredClone(lock);
    fixture.packages["node_modules/unreviewed-license-fixture"] = {
        version: "1.0.0",
        license: "GPL-3.0-only"
    };

    const result = licenseInventory(fixture, new Set(policy.allowedExpressions));
    assert.deepEqual(result.disallowed, [
        "node_modules/unreviewed-license-fixture@1.0.0: GPL-3.0-only"
    ]);
});

test("every npm workspace declares a reviewed license", () => {
    const workspaces = Object.entries(lock.packages).filter(
        ([location, entry]) =>
            (location === "" || location.startsWith("packages/")) &&
            typeof entry.name === "string" &&
            entry.link !== true
    );
    assert.ok(workspaces.length > 1, "expected the root package and npm workspaces");

    const violations = workspaces
        .filter(([, entry]) => !policy.allowedExpressions.includes(entry.license))
        .map(([location, entry]) => `${location || "."} (${entry.name}): ${entry.license ?? "missing"}`);
    assert.deepEqual(violations, [], "every workspace must declare a reviewed license");
});

import assert from "node:assert/strict";
import test from "node:test";
import { auditFindings, evaluateAudit, parseAllowlist, pinnedToolchainBin } from "./check-security.mjs";

const report = {
    vulnerabilities: {
        glob: { via: [{ name: "glob", source: 1244013, severity: "moderate" }, "minimatch"] },
        minimatch: { via: [{ name: "minimatch", source: 1244623, severity: "moderate" }] },
        "electron-builder": { via: ["glob"] }
    }
};

const allowlistText = JSON.stringify({
    entries: [
        { package: "glob", advisory: 1244013, reason: "development-only, waiting for electron-builder 27", owner: "owner", expires: "2027-01-15" },
        { package: "minimatch", advisory: 1244623, reason: "development-only, waiting for electron-builder 27", owner: "owner", expires: "2027-01-15" }
    ]
});

test("audit findings are the distinct advisories, not the packages they reach through", () => {
    assert.deepEqual(auditFindings(report), [
        { package: "glob", advisory: 1244013, severity: "moderate" },
        { package: "minimatch", advisory: 1244623, severity: "moderate" }
    ]);
});

test("a listed, current entry allows a finding; the day after its expiry it fails again", () => {
    const allowlist = parseAllowlist(allowlistText);
    assert.equal(evaluateAudit(report, allowlist, "2027-01-15").ok, true, "the expiry day itself still allows");
    const expired = evaluateAudit(report, allowlist, "2027-01-16");
    assert.equal(expired.ok, false);
    assert.deepEqual(expired.findings.map(f => f.status), ["expired", "expired"]);
});

test("an advisory the allowlist does not name fails, even for a listed package", () => {
    const allowlist = parseAllowlist(allowlistText);
    const other = { vulnerabilities: { glob: { via: [{ name: "glob", source: 999, severity: "high" }] } } };
    const verdict = evaluateAudit(other, allowlist, "2026-11-06");
    assert.equal(verdict.ok, false);
    assert.equal(verdict.findings[0].status, "unlisted");
});

test("the allowlist refuses entries without a reason, an owner or a dated expiry", () => {
    const base = { package: "x", advisory: 1, reason: "a reason that is long enough to explain", owner: "o", expires: "2027-01-01" };
    assert.equal(parseAllowlist(JSON.stringify({ entries: [base] })).length, 1);
    for (const broken of [
        { ...base, reason: "short" },
        { ...base, owner: "" },
        { ...base, expires: "soon" },
        { ...base, advisory: "1244013" }
    ]) {
        assert.throws(() => parseAllowlist(JSON.stringify({ entries: [broken] })));
    }
    assert.throws(() => parseAllowlist("{}"));
});

test("the pinned toolchain is found only when the module cache has that exact version", () => {
    assert.equal(pinnedToolchainBin("module x\n\ngo 1.26.10\n", "/nonexistent", "darwin", "arm64"), null);
    assert.equal(pinnedToolchainBin("module x\n\ngo 1.26\n", "/nonexistent", "darwin", "arm64"), null);
});

test("the pinned Go version is read from an exact go directive only", async () => {
    const { pinnedGoVersion } = await import("./check-security.mjs");
    assert.equal(pinnedGoVersion("module x\n\ngo 1.26.10\n"), "1.26.10");
    assert.equal(pinnedGoVersion("module x\n\ngo 1.26\n"), null);
});

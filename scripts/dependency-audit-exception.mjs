import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}

function sha256(value) {
    return createHash("sha256").update(value).digest("hex");
}

function fingerprint(value) {
    return sha256(JSON.stringify(canonical(value)));
}

// One temporary, reviewed development-tool exception. Exact audit, locked package and
// packager inputs prevent this from becoming a general advisory or severity allowlist.
// Raw npm output and its nonzero exit status must still be retained by the collector.
export function reviewBuildAuditException(result, repositoryRoot, {
    now = Date.now(),
    read = fs.readFileSync
} = {}) {
    if (result.key !== "fullAudit" || result.exitCode !== 1 || result.commandErrorCode !== null
        || !result.validJson || result.parsed?.error !== undefined) return null;

    try {
        const policy = JSON.parse(read(path.join(repositoryRoot, "config/dependency-audit-exception.json"), "utf8"));
        if (policy.id !== "NPM-DEV-01" || policy.advisory !== "GHSA-ch52-4w7c-c8xp") return null;
        const reject = reason => ({ id: policy.id, expiresAt: policy.expiresAt, decision: "rejected", reason });
        const reviewedAt = Date.parse(policy.reviewedAt);
        const expiresAt = Date.parse(policy.expiresAt);
        if (!Number.isFinite(now) || !Number.isFinite(reviewedAt) || !Number.isFinite(expiresAt)
            || expiresAt <= reviewedAt || now < reviewedAt || now >= expiresAt) return reject("outside-review-window");

        const audit = result.parsed;
        if (fingerprint({
            auditReportVersion: audit.auditReportVersion,
            vulnerabilities: audit.vulnerabilities,
            counts: audit.metadata.vulnerabilities
        }) !== policy.auditFingerprint) return reject("audit-graph-changed");

        const lock = JSON.parse(read(path.join(repositoryRoot, "package-lock.json"), "utf8"));
        const nodes = Object.fromEntries(policy.lockNodePaths.map(nodePath => [nodePath, lock.packages[nodePath]]));
        if (Object.values(nodes).some(node => node?.dev !== true)
            || fingerprint(nodes) !== policy.lockNodesFingerprint) return reject("locked-packages-changed");

        const packager = read(path.join(repositoryRoot, "packages/server/scripts/electron-builder-config.js"));
        if (sha256(packager) !== policy.packagerConfigSha256) return reject("packager-config-changed");
        return { id: policy.id, expiresAt: policy.expiresAt, decision: "accepted" };
    } catch {
        // Missing or malformed policy/lock/config is not permission to ignore an audit failure.
        return null;
    }
}

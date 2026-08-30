#!/usr/bin/env node
/**
 * Pre-commit secret guard.
 *
 * Why this exists: on 2026-07-17 a Google cookie jar (`packages/rcs-sidecar/spike/cookies.txt`)
 * was committed and pushed to a PUBLIC fork. Rewriting history did not undo it — GitHub keeps
 * unreachable commit objects, and because the repo is a fork, the blob stayed downloadable from
 * the UPSTREAM repo, which we do not control. There is no self-service fix once a secret is
 * pushed: it must be rotated. So the only real defense is never committing one.
 *
 * Design notes:
 *  - Scans the STAGED content (`git diff --cached`), not the working tree, so it sees exactly
 *    what is about to be committed.
 *  - Every pattern requires an actual VALUE, not just a well-known key name. Otherwise this file,
 *    `config/sanitize.ts`, the audit reports and the tests — all of which legitimately name these
 *    keys — would trip the guard and train everyone to bypass it.
 *  - Bypass is `git commit --no-verify`, which is deliberate: a guard nobody can override gets
 *    disabled entirely. It prints that hint on failure.
 */
import { execFileSync } from "node:child_process";

/** Each rule needs a value, not merely a key name — see the design note above. */
const RULES = [
    {
        name: "Google auth cookie",
        // e.g. `__Secure-3PSID=g.a000_wh...` or a Netscape jar line `.google.com TRUE / TRUE 0 SID <value>`
        re: /\b(?:__Secure-[13]PSID(?:TS|CC)?|SAPISID|APISID|HSID|SSID|SID|OSID|NID)\s*[=\t]\s*["']?[A-Za-z0-9_\-.//+]{20,}/
    },
    { name: "PEM private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
    { name: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
    { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
    { name: "Google API key", re: /\bAIza[0-9A-Za-z_\-]{35}\b/ },
    { name: "Slack token", re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/ },
    {
        name: "generic assigned secret",
        // `api_token: "…"` / `password="…"` with a long, non-placeholder value.
        re: /\b(?:api[_-]?token|api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{24,}["']/i
    }
];

/** Obvious non-secrets that would otherwise trip the generic rule. */
const PLACEHOLDER = /(?:example|placeholder|redacted|dummy|changeme|your[_-]?|xxx+|<[^>]+>|\{\{|\$\{|env\.)/i;

/**
 * Paths where a match is expected and harmless.
 *
 * Deliberately a short, specific list rather than a blanket "any test file" rule — tests are a
 * perfectly good place to accidentally commit a real credential. The two exact secret-store test
 * files are here because their entire purpose is exercising secret storage, so they will always
 * carry PEM-shaped fixtures; the audit docs are here because they describe the incident in detail.
 */
const ALLOWED_PATHS = [
    /^SECURITY_AUDIT_[\d-]+\.md$/,
    /^docs\/SECURITY_REMEDIATION_[\d-]+\.md$/,
    /^scripts\/check-secrets\.(mjs|test\.mjs)$/,
    /^analysis\.md$/,
    /^packages\/bbd\/test\/secretStore\.test\.ts$/,
    /^packages\/bbd\/test\/secretStore\.keychain\.integration\.ts$/,
    /^packages\/bbd\/test\/secretEnvelope\.test\.ts$/,
    /^packages\/bbd\/test\/vaultedConfigStore\.test\.ts$/,
    /^packages\/bbd\/test\/drizzleStores\.test\.ts$/
];

/** Filenames that should never be committed at all, whatever their contents. */
const BANNED_NAMES = [/(^|\/)cookies\.txt$/i, /(^|\/)session\.json$/i, /(^|\/)\.env$/, /\.(pem|p12|pfx|keystore)$/i];

function git(args) {
    return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** Added lines per staged file, from the staged diff. Renames/deletions contribute nothing. */
export function scanDiff(diff) {
    const findings = [];
    let file = null;
    for (const line of diff.split("\n")) {
        const header = /^\+\+\+ b\/(.+)$/.exec(line);
        if (header) {
            file = header[1] === "/dev/null" ? null : header[1];
            if (file && BANNED_NAMES.some(r => r.test(file)) && !ALLOWED_PATHS.some(r => r.test(file))) {
                findings.push({ file, rule: "banned filename", sample: file });
            }
            continue;
        }
        if (!file || !line.startsWith("+") || line.startsWith("+++")) continue;
        if (ALLOWED_PATHS.some(r => r.test(file))) continue;
        const text = line.slice(1);
        for (const rule of RULES) {
            const m = rule.re.exec(text);
            if (!m) continue;
            if (rule.name === "generic assigned secret" && PLACEHOLDER.test(text)) continue;
            // Show enough to identify the line, never the whole secret.
            findings.push({ file, rule: rule.name, sample: `${m[0].slice(0, 24)}…` });
            break;
        }
    }
    return findings;
}

function main() {
    let diff;
    try {
        diff = git(["diff", "--cached", "--unified=0", "--no-color"]);
    } catch {
        process.exit(0); // not a git repo / nothing staged — never block on tooling failure
    }
    const findings = scanDiff(diff);
    if (findings.length === 0) process.exit(0);

    console.error("\n[31m✖ Possible secret in staged changes — commit blocked.[0m\n");
    for (const f of findings) console.error(`  ${f.file}\n      ${f.rule}: ${f.sample}`);
    console.error(
        [
            "",
            "  A secret pushed to a remote CANNOT be un-pushed: rewriting history leaves the",
            "  object downloadable, and on a fork it stays reachable via the upstream repo.",
            "  Remove it from the commit, and rotate it if it ever left this machine.",
            "",
            "  If this is a false positive: git commit --no-verify",
            ""
        ].join("\n")
    );
    process.exit(1);
}

// Only run when invoked directly, so the test can import scanDiff.
if (process.argv[1] && process.argv[1].endsWith("check-secrets.mjs")) main();

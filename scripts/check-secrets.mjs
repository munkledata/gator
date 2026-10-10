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
 *  - Reads the diff with fixed options, so a developer's personal git settings (diff.noprefix,
 *    diff.mnemonicPrefix, diff.external, textconv, core.quotePath, core.bigFileThreshold, ...)
 *    and attributes such as `-diff` or `binary` cannot change the format this script parses.
 *    `--text` shows the lines of every file, binary ones included, so git never reduces a file to
 *    "Binary files ... differ". An added line is never skipped, even when its file name cannot
 *    be read.
 *  - Reads the staged file NAMES separately (`--name-only -z`). That list is never quoted, and it
 *    also covers files that have no `+++` line in the diff (an empty file or a pure rename), so
 *    every staged name is checked, for example an empty `config.db-wal`.
 *  - Every pattern requires an actual VALUE, not just a well-known key name. Otherwise this file,
 *    `config/sanitize.ts`, the audit reports and the tests — all of which legitimately name these
 *    keys — would trip the guard and train everyone to bypass it.
 *  - Fails closed: if git cannot show the staged changes, the commit is blocked, because an
 *    unchecked commit is exactly how a secret slips through.
 *  - Bypass is `git commit --no-verify`, which is deliberate: a guard nobody can override gets
 *    disabled entirely. It prints that hint on failure.
 */
import { execFileSync } from "node:child_process";

/** Each rule needs a value, not merely a key name — see the design note above. */
const RULES = [
    {
        name: "Google auth cookie",
        // e.g. `__Secure-3PSID=g.a000_wh...` or a Netscape jar line `.google.com TRUE / TRUE 0 SID <value>`,
        // or the JSON that the RCS bridge saves in rcs-session.json: `"SAPISID":"<value>"`. The JSON
        // form needs a quoted key AND a quoted value, so code such as `{"SID": someVariable}` passes.
        re: /\b(?:__Secure-[13]PSID(?:TS|CC)?|SAPISID|APISID|HSID|SSID|SID|OSID|NID)(?:\s*[=\t]\s*["']?|["']\s*:\s*["'])[A-Za-z0-9_\-./+]{20,}/
    },
    { name: "PEM private key", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
    { name: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
    { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
    { name: "Google API key", re: /\bAIza[0-9A-Za-z_\-]{35}\b/ },
    { name: "Slack token", re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/ },
    {
        name: "generic assigned secret",
        // `api_token: "…"` / `password="…"` with a long, non-placeholder value. The key may be
        // quoted too, as in JSON: `"password": "…"`.
        re: /\b(?:api[_-]?token|api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password)["']?\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{24,}["']/i
    }
];

/** Obvious non-secrets that would otherwise trip the generic rule. */
const PLACEHOLDER = /(?:example|placeholder|redacted|dummy|changeme|your[_-]?|xxx+|<[^>]+>|\{\{|\$\{|env\.)/i;

/**
 * Exact fixture paths where a match is expected and harmless.
 *
 * Deliberately a short, specific list rather than a blanket documentation or test-directory rule:
 * either is a perfectly good place to accidentally commit a real credential. These exact scanner
 * and secret-store fixtures exercise secret-shaped values and receive separate review.
 */
const ALLOWED_PATHS = [
    /^scripts\/check-secrets\.(mjs|test\.mjs)$/,
    /^packages\/bbd\/test\/secretStore\.test\.ts$/,
    /^packages\/bbd\/test\/secretStore\.keychain\.integration\.ts$/,
    /^packages\/bbd\/test\/secretEnvelope\.test\.ts$/,
    /^packages\/bbd\/test\/vaultedConfigStore\.test\.ts$/,
    /^packages\/bbd\/test\/drizzleStores\.test\.ts$/
];

/** Filenames that should never be committed at all, whatever their contents. */
const BANNED_NAMES = [
    // A browser cookie export (the 2026-07-17 incident).
    /(^|\/)cookies\.txt$/i,
    // session.json and rcs-session.json, which hold Google sign-in cookies.
    /(^|\/)[^/]*session\.json$/i,
    // Local environment files, which usually hold API keys.
    /(^|\/)\.env$/,
    // Private keys, key stores and macOS keychains.
    /\.(pem|p12|pfx|keystore|keychain|keychain-db)$/i,
    // Databases such as config.db and rcs.db, which hold messages and credentials, and their
    // -wal, -shm and -journal side files.
    /\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i,
    // Evidence copies named *-private.*, for example notes-private.json.
    /(^|\/)[^/]*-private\.[^/]+$/i,
    // Find My key files copied out of the app's state folder.
    /(^|\/)FindMyKeys\//
];

function git(args) {
    return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** One "banned filename" finding for each staged name that matches BANNED_NAMES. */
export function findBannedNames(names) {
    return names
        .filter(file => BANNED_NAMES.some(r => r.test(file)) && !ALLOWED_PATHS.some(r => r.test(file)))
        .map(file => ({ file, rule: "banned filename", sample: file }));
}

/**
 * Scans the added lines of a staged diff. An added line is never skipped: before any file header,
 * or under a header whose name cannot be read (such as a quoted "b/..." name), the line is credited
 * to a placeholder name. No placeholder is in ALLOWED_PATHS, so those lines are always scanned.
 */
export function scanDiff(diff) {
    const findings = [];
    let file = "(unknown file)";
    for (const line of diff.split("\n")) {
        if (line.startsWith("+++ ")) {
            // git adds a tab after a name that contains a space; the tab is not part of the name.
            const header = /^\+\+\+ b\/(.+?)\t?$/.exec(line);
            if (header) {
                file = header[1];
                findings.push(...findBannedNames([file]));
            } else {
                file = line === "+++ /dev/null" ? "(deleted file)" : "(unreadable file name)";
            }
        }
        // Every added line is scanned, including the "+++" header itself, so added content that
        // starts with "++ " (and so looks like a header) cannot hide a secret.
        if (!line.startsWith("+") || ALLOWED_PATHS.some(r => r.test(file))) continue;
        const text = line.slice(1);
        for (const rule of RULES) {
            const m = rule.re.exec(text);
            if (!m) continue;
            // Only the matched key and value may make it a placeholder: a one-line JSON record can carry a
            // word like "example" in another field.
            if (rule.name === "generic assigned secret" && PLACEHOLDER.test(m[0])) continue;
            // Show enough to identify the line, never the whole secret.
            findings.push({ file, rule: rule.name, sample: `${m[0].slice(0, 24)}…` });
            break;
        }
    }
    return findings;
}

function main() {
    let names;
    let diff;
    try {
        // The staged names, as a separate NUL-separated list: never quoted, and it includes files
        // that get no "+++" line in the diff below, such as an empty file or a pure rename.
        names = git(["diff", "--cached", "--name-only", "-z", "--no-relative", "--diff-filter=ACMRT"])
            .split("\0")
            .filter(Boolean);
        // Fixed options, so personal settings (diff.noprefix, diff.mnemonicPrefix, diff.dstPrefix,
        // diff.relative, diff.external, textconv, core.quotePath) cannot change what scanDiff reads.
        // --text shows the lines of every file, even one that an attribute (-diff, binary) or
        // core.bigFileThreshold would otherwise reduce to "Binary files ... differ".
        diff = git([
            "-c",
            "core.quotePath=false",
            "diff",
            "--cached",
            "--no-relative",
            "--unified=0",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--text",
            "--src-prefix=a/",
            "--dst-prefix=b/"
        ]);
    } catch {
        // Fail closed: not a git repository, a git error, or a staged diff over 64 MiB all mean
        // nothing was checked, so the commit must not go ahead.
        console.error(
            [
                "",
                "\x1b[31m✖ The secret check could not read the staged changes, so the commit is blocked.\x1b[0m",
                "  Any error from git is shown above. A staged diff larger than 64 MiB also causes this;",
                "  binary files count toward that size.",
                "",
                "  If you have checked the staged changes yourself: git commit --no-verify",
                ""
            ].join("\n")
        );
        process.exit(1);
    }

    // A banned file can be reported twice (from the name list and from its diff header), so keep
    // only the first finding for each file and rule.
    const findings = [];
    const seen = new Set();
    for (const finding of [...findBannedNames(names), ...scanDiff(diff)]) {
        const key = JSON.stringify([finding.file, finding.rule]);
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
    }
    if (findings.length === 0) process.exit(0);

    console.error("\n\x1b[31m✖ Possible secret in staged changes — commit blocked.\x1b[0m\n");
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

// Only run when invoked directly, so the tests can import scanDiff and findBannedNames.
if (process.argv[1] && process.argv[1].endsWith("check-secrets.mjs")) main();

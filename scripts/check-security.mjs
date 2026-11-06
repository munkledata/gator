#!/usr/bin/env node
// The security checks that only the retired GitHub workflows used to run, as one local command:
//
//   npm run check:security
//
// In order: the npm audits (runtime must be clean; the full graph is checked against
// config/audit-allowlist.json, whose entries expire), the dependency tree and SBOM reports, Go
// formatting, vet, tests and govulncheck for both RCS modules, the secret scanner when gitleaks is
// installed, and the sidecar proof: the tracked gator-rcs binary is rebuilt from the committed
// source with the manifest's exact recipe and compared byte for byte.
//
// Every step prints one line: "ok", "FAIL" or "SKIPPED (reason)". A step that did not run never
// prints ok. The command exits non-zero when any step fails. It needs the network for the audits,
// for govulncheck and for the vendoring step of the sidecar proof, and it is not part of
// `npm run check`: run it before a release, as docs/PROD_OPS.md step 2 says.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const GO_MODULES = ["packages/rcs-sidecar", "packages/rcs-sidecar/spike"];
const GOVULNCHECK = "golang.org/x/vuln/cmd/govulncheck@v1.6.0";
const NETWORK_FAILURE = /dial tcp|no such host|i\/o timeout|TLS handshake|connection (?:refused|reset)|network is unreachable|temporary failure in name resolution/i;

/** Parse the allowlist file; throws on a malformed entry so a typo cannot silently allow anything. */
export function parseAllowlist(text) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.entries)) throw new Error("audit allowlist must have an entries array");
    return parsed.entries.map((entry, index) => {
        const where = `audit allowlist entry ${index}`;
        if (typeof entry?.package !== "string" || !entry.package) throw new Error(`${where}: package must be a string`);
        if (!Number.isInteger(entry.advisory)) throw new Error(`${where}: advisory must be the npm advisory number`);
        if (typeof entry.reason !== "string" || entry.reason.length < 20) throw new Error(`${where}: reason must explain why`);
        if (typeof entry.owner !== "string" || !entry.owner) throw new Error(`${where}: owner must be named`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expires ?? "")) throw new Error(`${where}: expires must be YYYY-MM-DD`);
        return { package: entry.package, advisory: entry.advisory, expires: entry.expires };
    });
}

/** Every distinct (package, advisory) pair an npm audit JSON report names. */
export function auditFindings(report) {
    const findings = new Map();
    for (const [name, entry] of Object.entries(report?.vulnerabilities ?? {})) {
        for (const via of entry?.via ?? []) {
            if (typeof via !== "object" || via === null) continue;
            const key = `${via.name ?? name}#${via.source}`;
            if (!findings.has(key)) {
                findings.set(key, { package: via.name ?? name, advisory: via.source, severity: via.severity ?? "unknown" });
            }
        }
    }
    return [...findings.values()];
}

/**
 * Judge the full-graph audit against the allowlist. A finding passes only when an entry names its
 * package and advisory number and that entry has not expired on `today` (YYYY-MM-DD, UTC).
 */
export function evaluateAudit(report, allowlist, today) {
    const findings = auditFindings(report).map(finding => {
        const entry = allowlist.find(e => e.package === finding.package && e.advisory === finding.advisory);
        if (!entry) return { ...finding, status: "unlisted" };
        if (entry.expires < today) return { ...finding, status: "expired", expires: entry.expires };
        return { ...finding, status: "allowed", expires: entry.expires };
    });
    return { ok: findings.every(f => f.status === "allowed"), findings };
}

function todayUtc() {
    return new Date().toISOString().slice(0, 10);
}

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

const results = [];
function report(step, outcome, detail = "") {
    results.push({ step, outcome });
    console.log(`${outcome.padEnd(7)} ${step}${detail ? `: ${detail}` : ""}`);
}

function readJson(file) {
    return JSON.parse(readFileSync(file, "utf8"));
}

function sha256(file) {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function stepAudits() {
    // The collector creates the folder itself and refuses one that already exists.
    const reportDir = process.env.GATOR_SECURITY_REPORT_DIR ?? path.join(mkdtempSync(path.join(tmpdir(), "gator-dependency-reports-")), "reports");
    const collector = run("node", ["scripts/collect-dependency-reports.mjs", reportDir]);
    // The collector exits non-zero whenever an audit has any finding; the allowlist is applied here.
    for (const line of collector.stdout.split("\n").filter(Boolean)) console.log(`        ${line}`);
    const runtimeFile = path.join(reportDir, "npm-audit-runtime.json");
    const fullFile = path.join(reportDir, "npm-audit-full.json");
    if (!existsSync(runtimeFile) || !existsSync(fullFile)) {
        report("npm audits", "FAIL", `reports missing in ${reportDir}`);
        return;
    }
    const runtime = readJson(runtimeFile);
    const runtimeTotal = runtime?.metadata?.vulnerabilities?.total;
    if (runtimeTotal === 0) report("npm audit --omit=dev (runtime)", "ok", "0 findings");
    else report("npm audit --omit=dev (runtime)", "FAIL", `${runtimeTotal ?? "unknown"} finding(s); the allowlist never applies to runtime packages`);
    const allowlist = parseAllowlist(readFileSync(path.join(repoRoot, "config", "audit-allowlist.json"), "utf8"));
    const verdict = evaluateAudit(readJson(fullFile), allowlist, todayUtc());
    for (const f of verdict.findings) {
        console.log(`        ${f.status.padEnd(8)} ${f.package} advisory ${f.advisory} (${f.severity})${f.expires ? ` until ${f.expires}` : ""}`);
    }
    report("npm audit (full graph) against config/audit-allowlist.json", verdict.ok ? "ok" : "FAIL", `${verdict.findings.length} finding(s)`);
    for (const name of ["npm-tree.json", "npm-sbom.cdx.json"]) {
        const file = path.join(reportDir, name);
        report(`dependency report ${name}`, existsSync(file) && statSync(file).size > 2 ? "ok" : "FAIL", reportDir);
    }
}

function stepGo() {
    const goVersion = run("go", ["version"]);
    if (goVersion.status !== 0) {
        for (const dir of GO_MODULES) report(`go checks in ${dir}`, "SKIPPED", "go is not installed");
        return;
    }
    for (const dir of GO_MODULES) {
        const cwd = path.join(repoRoot, dir);
        // Analyse with the toolchain the module pins (the one that builds the shipped binary), not
        // whatever Go is first on PATH: a standard-library advisory fixed in the pinned patch
        // release would otherwise be reported against the laptop's Go.
        const pinned = pinnedGoVersion(readFileSync(path.join(cwd, "go.mod"), "utf8"));
        const env = pinned ? { ...process.env, GOTOOLCHAIN: `go${pinned}` } : process.env;
        const fmt = run("gofmt", ["-l", "."], { cwd });
        if (fmt.status === 0 && fmt.stdout.trim() === "") report(`gofmt -l in ${dir}`, "ok");
        else report(`gofmt -l in ${dir}`, "FAIL", fmt.stdout.trim() || fmt.stderr.trim());
        const vet = run("go", ["vet", "./..."], { cwd, env });
        report(`go vet in ${dir}`, vet.status === 0 ? "ok" : "FAIL", vet.status === 0 ? "" : vet.stderr.trim().slice(0, 400));
        const test = run("go", ["test", "./..."], { cwd, env });
        report(`go test in ${dir}`, test.status === 0 ? "ok" : "FAIL", test.status === 0 ? "" : (test.stdout + test.stderr).trim().slice(0, 400));
        const vuln = run("go", ["run", GOVULNCHECK, "./..."], { cwd, env });
        if (vuln.status === 0) report(`govulncheck in ${dir}`, "ok", `no vulnerability affects the module (go${pinned ?? " on PATH"})`);
        else if (NETWORK_FAILURE.test(vuln.stderr + vuln.stdout)) report(`govulncheck in ${dir}`, "SKIPPED", "offline; run again with the network");
        else report(`govulncheck in ${dir}`, "FAIL", (vuln.stdout + vuln.stderr).trim().slice(0, 600));
    }
}

function stepGitleaks() {
    const which = run("sh", ["-c", "command -v gitleaks"]);
    if (which.status !== 0) {
        report("gitleaks (history and tree)", "SKIPPED", "gitleaks is not installed (brew install gitleaks)");
        return;
    }
    const history = run("gitleaks", ["detect", "--source", ".", "--redact", "--no-banner", "--log-opts=--all"]);
    report("gitleaks detect (complete history)", history.status === 0 ? "ok" : "FAIL", history.status === 0 ? "" : (history.stdout + history.stderr).trim().slice(0, 600));
    const tree = run("gitleaks", ["dir", ".", "--redact", "--no-banner"]);
    report("gitleaks dir (checkout tree)", tree.status === 0 ? "ok" : "FAIL", tree.status === 0 ? "" : (tree.stdout + tree.stderr).trim().slice(0, 600));
}

/** The exact Go version a module's go.mod pins ("1.26.10"), or null when it pins only a minor. */
export function pinnedGoVersion(goModText) {
    const match = /^go (\d+\.\d+\.\d+)$/m.exec(goModText);
    return match ? match[1] : null;
}

/** The pinned Go toolchain's bin folder when the module cache already holds it, else null. */
export function pinnedToolchainBin(goModText, home, platform = process.platform, arch = process.arch) {
    const version = pinnedGoVersion(goModText);
    if (!version) return null;
    const match = [null, version];
    const goArch = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : arch;
    const candidate = path.join(home, "go", "pkg", "mod", `golang.org/toolchain@v0.0.1-go${match[1]}.${platform}-${goArch}`, "bin");
    return existsSync(path.join(candidate, "go")) ? candidate : null;
}

function stepSidecarProof() {
    const manifest = readJson(path.join(repoRoot, "packages/server/appResources/native-binary-manifest.json"));
    const entry = manifest.files.find(f => f.product === "gator-rcs");
    if (!entry) {
        report("sidecar proof", "FAIL", "native-binary-manifest.json has no gator-rcs entry");
        return;
    }
    const tracked = path.join(repoRoot, entry.path);
    if (!existsSync(tracked) || statSync(tracked).size < 1024) {
        report("sidecar proof", "FAIL", `${entry.path} is missing or is an LFS pointer; run git lfs pull`);
        return;
    }
    const scratch = mkdtempSync(path.join(tmpdir(), "gator-rcs-proof-"));
    try {
        const sourceDir = entry.provenance.sourceDirectory;
        const archive = run("sh", ["-c", `git archive HEAD ${sourceDir} | tar -x -C "${scratch}"`]);
        if (archive.status !== 0) {
            report("sidecar proof", "FAIL", `git archive failed: ${archive.stderr.trim()}`);
            return;
        }
        const head = run("git", ["rev-parse", "--short", "HEAD"]).stdout.trim();
        const cwd = path.join(scratch, sourceDir);
        const output = path.join(scratch, "gator-rcs-rebuilt");
        const command = entry.provenance.buildCommand.replace("<output>", output);
        const bin = pinnedToolchainBin(readFileSync(path.join(cwd, "go.mod"), "utf8"), process.env.HOME ?? "");
        const env = { ...process.env, PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH };
        console.log(`        building from committed source at ${head} with: ${command.replace(output, "<output>")}`);
        const build = run("bash", ["-c", command], { cwd, env });
        if (build.status !== 0) {
            const text = build.stdout + build.stderr;
            if (NETWORK_FAILURE.test(text)) report("sidecar proof", "SKIPPED", "offline during go mod vendor; run again with the network");
            else report("sidecar proof", "FAIL", text.trim().slice(0, 800));
            return;
        }
        const rebuilt = readFileSync(output);
        const current = readFileSync(tracked);
        const same = rebuilt.length === current.length && rebuilt.equals(current);
        report("sidecar proof (rebuilt gator-rcs equals the tracked binary)", same ? "ok" : "FAIL", `tracked ${sha256(tracked).slice(0, 16)}… rebuilt ${createHash("sha256").update(rebuilt).digest("hex").slice(0, 16)}… (${current.length} / ${rebuilt.length} bytes)`);
        const manifestSha = entry.sha256 === sha256(tracked);
        report("manifest sha256 matches the tracked binary", manifestSha ? "ok" : "FAIL", entry.sha256.slice(0, 16) + "…");
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

function main() {
    console.log(`check:security in ${repoRoot}`);
    stepAudits();
    stepGo();
    stepGitleaks();
    stepSidecarProof();
    const failed = results.filter(r => r.outcome === "FAIL");
    const skipped = results.filter(r => r.outcome === "SKIPPED");
    console.log(`\n${results.length - failed.length - skipped.length} ok, ${skipped.length} skipped, ${failed.length} failed`);
    if (failed.length > 0) {
        console.error(`check:security failed: ${failed.map(f => f.step).join("; ")}`);
        process.exit(1);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

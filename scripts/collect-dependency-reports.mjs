import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reviewBuildAuditException } from "./dependency-audit-exception.mjs";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

export const DEPENDENCY_REPORTS = [
    {
        key: "runtimeAudit",
        label: "runtime audit",
        file: "npm-audit-runtime.json",
        args: ["audit", "--omit=dev", "--audit-level=low", "--json"]
    },
    {
        key: "fullAudit",
        label: "full audit",
        file: "npm-audit-full.json",
        args: ["audit", "--audit-level=low", "--json"]
    },
    {
        key: "dependencyTree",
        label: "dependency tree",
        file: "npm-tree.json",
        args: ["ls", "--all", "--json"]
    },
    {
        key: "sbom",
        label: "CycloneDX SBOM",
        file: "npm-sbom.cdx.json",
        args: ["sbom", "--sbom-format", "cyclonedx"]
    }
];

// Four commands at three minutes each leave headroom for setup, npm ci, and artifact upload
// inside the dependency job's twenty-minute limit.
export const DEPENDENCY_REPORT_TIMEOUT_MS = 3 * 60 * 1000;

const SAFE_SYSTEM_ERROR_CODES = new Set([
    "E2BIG",
    "EACCES",
    "EAGAIN",
    "EBUSY",
    "EEXIST",
    "EFBIG",
    "EINTR",
    "EINVAL",
    "EIO",
    "EISDIR",
    "ELOOP",
    "EMFILE",
    "ENAMETOOLONG",
    "ENFILE",
    "ENOBUFS",
    "ENOENT",
    "ENOMEM",
    "ENOSPC",
    "ENOTDIR",
    "ENOTEMPTY",
    "EPERM",
    "EROFS",
    "ETIMEDOUT",
    "EXDEV"
]);

function asText(value) {
    if (Buffer.isBuffer(value)) return value.toString("utf8");
    return typeof value === "string" ? value : "";
}

function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeSystemErrorCode(error, fallback) {
    const code = isRecord(error) ? error.code : undefined;
    return typeof code === "string" && SAFE_SYSTEM_ERROR_CODES.has(code) ? code : fallback;
}

function hasExpectedShape(report, parsed) {
    if (!isRecord(parsed)) return false;
    if (report.key === "runtimeAudit" || report.key === "fullAudit") {
        return isRecord(parsed.vulnerabilities)
            && isRecord(parsed.metadata)
            && isRecord(parsed.metadata.vulnerabilities)
            && Number.isInteger(parsed.metadata.vulnerabilities.total);
    }
    if (report.key === "dependencyTree") {
        return typeof parsed.name === "string"
            && typeof parsed.version === "string"
            && isRecord(parsed.dependencies)
            && Object.keys(parsed.dependencies).length > 0
            && (parsed.problems === undefined
                || (Array.isArray(parsed.problems) && parsed.problems.length === 0));
    }
    return parsed.bomFormat === "CycloneDX"
        && typeof parsed.specVersion === "string"
        && Array.isArray(parsed.components)
        && parsed.components.length > 0;
}

function atomicWrite(target, source, { write, rename, remove }) {
    const temporary = `${target}.tmp`;
    let operation = "WRITE";
    try {
        write(temporary, source);
        operation = "RENAME";
        rename(temporary, target);
        return { succeeded: true, errorCode: null };
    } catch (error) {
        try {
            remove(temporary, { force: true });
        } catch {
            // Preserve the original write/rename failure.
        }
        return {
            succeeded: false,
            errorCode: `${operation}_${safeSystemErrorCode(error, "FAILED")}`
        };
    }
}

export function collectDependencyReports(
    outputDir,
    {
        run = spawnSync,
        exists = fs.existsSync,
        mkdir = fs.mkdirSync,
        write = fs.writeFileSync,
        rename = fs.renameSync,
        remove = fs.rmSync,
        now = Date.now(),
        read = fs.readFileSync
    } = {}
) {
    const results = [];

    // Every command runs even when an earlier one fails. This preserves complete evidence and
    // keeps a dependency failure from suppressing the independent workspace-test job.
    for (const report of DEPENDENCY_REPORTS) {
        let execution;
        let commandErrorCode = null;
        try {
            execution = run("npm", report.args, {
                cwd: repositoryRoot,
                encoding: "utf8",
                maxBuffer: 64 * 1024 * 1024,
                stdio: ["ignore", "pipe", "pipe"],
                timeout: DEPENDENCY_REPORT_TIMEOUT_MS,
                // These commands are read-only. A non-catchable signal makes the timeout a hard
                // bound instead of trusting a wedged npm process to handle SIGTERM.
                killSignal: "SIGKILL"
            });
        } catch (error) {
            execution = { status: null, stdout: "" };
            commandErrorCode = safeSystemErrorCode(error, "COMMAND_THROWN");
        }

        if (commandErrorCode === null && execution?.error) {
            commandErrorCode = safeSystemErrorCode(execution.error, "COMMAND_FAILED");
        }

        const source = asText(execution?.stdout);
        let parsed;
        let validJson = false;
        try {
            parsed = JSON.parse(source);
            validJson = hasExpectedShape(report, parsed);
        } catch {
            // The status report records invalid output without copying stderr or credentials.
        }

        const exitCode = Number.isInteger(execution?.status) && execution.status >= 0
            ? execution.status
            : null;
        if (exitCode === null && commandErrorCode === null) commandErrorCode = "NO_EXIT_STATUS";

        results.push({
            ...report,
            exitCode,
            commandErrorCode,
            validJson,
            parsed,
            source,
            writeSucceeded: false,
            writeErrorCode: null
        });
    }

    for (const result of results) {
        result.policyException = reviewBuildAuditException(result, repositoryRoot, { now, read });
    }

    // Never merge with a previous run. A fresh directory plus atomic per-file renames means an
    // interrupted local rerun cannot masquerade as one complete report set.
    let directoryReady = false;
    let outputErrorCode = null;
    try {
        if (exists(outputDir)) {
            outputErrorCode = "OUTPUT_EXISTS";
        } else {
            mkdir(outputDir);
            directoryReady = true;
        }
    } catch (error) {
        outputErrorCode = `OUTPUT_${safeSystemErrorCode(error, "CREATE_FAILED")}`;
    }

    if (directoryReady) {
        for (const result of results) {
            const writeResult = atomicWrite(
                path.join(outputDir, result.file),
                result.source,
                { write, rename, remove }
            );
            result.writeSucceeded = writeResult.succeeded;
            result.writeErrorCode = writeResult.errorCode;
        }
    } else {
        for (const result of results) result.writeErrorCode = outputErrorCode ?? "OUTPUT_UNAVAILABLE";
    }

    const status = Object.fromEntries(results.map(result => [result.key, {
        exitCode: result.exitCode,
        commandErrorCode: result.commandErrorCode,
        validJson: result.validJson,
        writeSucceeded: result.writeSucceeded,
        writeErrorCode: result.writeErrorCode,
        ...(result.policyException === null ? {} : { policyException: result.policyException })
    }]));
    let statusWriteSucceeded = false;
    let statusWriteErrorCode = directoryReady ? null : outputErrorCode ?? "OUTPUT_UNAVAILABLE";
    if (directoryReady) {
        const statusWrite = atomicWrite(
            path.join(outputDir, "status.json"),
            `${JSON.stringify(status, null, 2)}\n`,
            { write, rename, remove }
        );
        statusWriteSucceeded = statusWrite.succeeded;
        statusWriteErrorCode = statusWrite.errorCode;
    }

    return {
        ok: outputErrorCode === null
            && statusWriteSucceeded
            && results.every(result => reportPassedPolicy(result)
                && result.commandErrorCode === null
                && result.validJson
                && result.writeSucceeded),
        results,
        outputErrorCode,
        statusWriteSucceeded,
        statusWriteErrorCode
    };
}

function reportPassedPolicy(result) {
    if (result.policyException?.decision === "accepted") return true;
    if (result.exitCode !== 0) return false;
    if (result.key === "runtimeAudit" || result.key === "fullAudit") {
        // A finding cannot pass just because an npm wrapper returned the wrong exit status.
        return result.parsed?.metadata?.vulnerabilities?.total === 0
            && Object.keys(result.parsed?.vulnerabilities ?? {}).length === 0;
    }
    return true;
}

export function dependencyReportSummary({ results }) {
    return results.map(result => {
        let detail = "";
        if (result.key === "runtimeAudit" || result.key === "fullAudit") {
            const vulnerabilities = result.parsed?.metadata?.vulnerabilities;
            if (vulnerabilities) detail = `; vulnerabilities=${vulnerabilities.total ?? "unknown"}`;
        } else if (result.key === "dependencyTree") {
            detail = `; problems=${Array.isArray(result.parsed?.problems) ? result.parsed.problems.length : 0}`;
        } else if (result.key === "sbom") {
            detail = `; components=${Array.isArray(result.parsed?.components) ? result.parsed.components.length : 0}`;
        }
        const commandError = result.commandErrorCode === null ? "" : `; commandError=${result.commandErrorCode}`;
        const write = result.writeSucceeded ? "; write=ok" : "; write=failed";
        const writeError = result.writeErrorCode === null ? "" : `; writeError=${result.writeErrorCode}`;
        const exception = result.policyException === null ? "" : `; exception=${result.policyException.id}:${result.policyException.decision}; expires=${result.policyException.expiresAt}`;
        return `${result.label}: exit=${result.exitCode ?? "unavailable"}; json=${result.validJson ? "valid" : "invalid"}${detail}${commandError}${write}${writeError}${exception}`;
    });
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
    const outputDir = path.resolve(process.argv[2] ?? "reports");
    const outcome = collectDependencyReports(outputDir);
    for (const line of dependencyReportSummary(outcome)) console.log(line);
    if (!outcome.ok) {
        if (outcome.outputErrorCode !== null) {
            console.error(`dependency report output unavailable: code=${outcome.outputErrorCode}`);
        }
        if (!outcome.statusWriteSucceeded && outcome.statusWriteErrorCode !== null) {
            console.error(`dependency report status unavailable: code=${outcome.statusWriteErrorCode}`);
        }
        const failed = outcome.results
            .filter(result => !reportPassedPolicy(result)
                || result.commandErrorCode !== null
                || !result.validJson
                || !result.writeSucceeded)
            .map(result => result.label)
            .join(", ") || "report output directory";
        console.error(`dependency checks failed; inspect uploaded reports when available: ${failed}`);
        process.exitCode = 1;
    }
}

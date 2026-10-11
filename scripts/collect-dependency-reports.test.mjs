import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
    DEPENDENCY_REPORTS,
    DEPENDENCY_REPORT_TIMEOUT_MS,
    collectDependencyReports,
    dependencyReportSummary
} from "./collect-dependency-reports.mjs";

const temporaryRoots = [];

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryOutput() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-dependency-reports-"));
    temporaryRoots.push(root);
    return path.join(root, "reports");
}

function validPayload(args) {
    if (args[0] === "audit") return { vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } };
    if (args[0] === "ls") {
        return { name: "gator", version: "2.0.15", problems: [], dependencies: { fixture: {} } };
    }
    return { bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "fixture" }] };
}

function codedError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}

test("dependency collector writes and validates every expected report", () => {
    const calls = [];
    const run = (command, args, options) => {
        calls.push({ command, args, options });
        return { status: 0, stdout: JSON.stringify(validPayload(args)), stderr: "" };
    };
    const root = temporaryOutput();
    const outcome = collectDependencyReports(root, { run });

    assert.equal(outcome.ok, true);
    assert.deepEqual(calls.map(call => call.args), DEPENDENCY_REPORTS.map(report => report.args));
    assert.ok(calls.every(call => call.command === "npm" && call.options.stdio[2] === "pipe"));
    assert.equal(DEPENDENCY_REPORT_TIMEOUT_MS, 180_000);
    assert.ok(calls.every(call => call.options.timeout === DEPENDENCY_REPORT_TIMEOUT_MS));
    assert.ok(calls.every(call => call.options.killSignal === "SIGKILL"));
    for (const report of DEPENDENCY_REPORTS) {
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(root, report.file), "utf8")));
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "status.json"), "utf8")), {
        runtimeAudit: {
            exitCode: 0,
            commandErrorCode: null,
            validJson: true,
            writeSucceeded: true,
            writeErrorCode: null
        },
        fullAudit: {
            exitCode: 0,
            commandErrorCode: null,
            validJson: true,
            writeSucceeded: true,
            writeErrorCode: null
        },
        dependencyTree: {
            exitCode: 0,
            commandErrorCode: null,
            validJson: true,
            writeSucceeded: true,
            writeErrorCode: null
        },
        sbom: {
            exitCode: 0,
            commandErrorCode: null,
            validJson: true,
            writeSucceeded: true,
            writeErrorCode: null
        }
    });
    assert.match(dependencyReportSummary(outcome).at(-1), /components=1/);
});

test("one failed audit cannot suppress later reports", () => {
    const calls = [];
    const run = (_command, args) => {
        calls.push(args);
        return {
            status: calls.length === 1 ? 1 : 0,
            stdout: JSON.stringify(validPayload(args)),
            stderr: "sensitive diagnostic that must not enter status.json"
        };
    };
    const root = temporaryOutput();
    const outcome = collectDependencyReports(root, { run });

    assert.equal(outcome.ok, false);
    assert.equal(calls.length, DEPENDENCY_REPORTS.length);
    assert.ok(DEPENDENCY_REPORTS.every(report => fs.existsSync(path.join(root, report.file))));
    const statusSource = fs.readFileSync(path.join(root, "status.json"), "utf8");
    assert.doesNotMatch(statusSource, /sensitive diagnostic/);
    assert.deepEqual(
        JSON.parse(statusSource).runtimeAudit,
        {
            exitCode: 1,
            commandErrorCode: null,
            validJson: true,
            writeSucceeded: true,
            writeErrorCode: null
        }
    );
});

test("zero-exit malformed output still fails report validation after every command runs", () => {
    let calls = 0;
    const run = (_command, args) => {
        calls += 1;
        return {
            status: 0,
            stdout: args[0] === "sbom" ? "" : JSON.stringify(validPayload(args))
        };
    };
    const outcome = collectDependencyReports(temporaryOutput(), { run });

    assert.equal(calls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results.find(result => result.key === "sbom")?.validJson, false);
});

test("a zero-exit dependency tree with reported problems still fails closed", () => {
    let calls = 0;
    const run = (_command, args) => {
        calls += 1;
        const payload = validPayload(args);
        if (args[0] === "ls") payload.problems = ["invalid: fixture@1.0.0"];
        return { status: 0, stdout: JSON.stringify(payload) };
    };
    const outcome = collectDependencyReports(temporaryOutput(), { run });
    const tree = outcome.results.find(result => result.key === "dependencyTree");

    assert.equal(calls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(tree?.validJson, false);
    assert.match(dependencyReportSummary(outcome).join("\n"), /dependency tree:.*problems=1/);
});

test("empty-but-valid JSON cannot satisfy report-specific validation", () => {
    let calls = 0;
    const run = () => {
        calls += 1;
        return { status: 0, stdout: "{}" };
    };
    const outcome = collectDependencyReports(temporaryOutput(), { run });

    assert.equal(calls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.ok(outcome.results.every(result => result.validJson === false));
});

test("a report write failure is recorded after all commands run", () => {
    let commandCalls = 0;
    let writeCalls = 0;
    const run = (_command, args) => {
        commandCalls += 1;
        return { status: 0, stdout: JSON.stringify(validPayload(args)) };
    };
    const write = (file, source) => {
        writeCalls += 1;
        if (writeCalls === 1) throw codedError("sensitive disk detail", "ENOSPC");
        fs.writeFileSync(file, source);
    };
    const root = temporaryOutput();
    const outcome = collectDependencyReports(root, { run, write });

    assert.equal(commandCalls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results[0].writeSucceeded, false);
    assert.equal(outcome.results[0].writeErrorCode, "WRITE_ENOSPC");
    assert.ok(outcome.results.slice(1).every(result => result.writeSucceeded));
    assert.equal(outcome.statusWriteSucceeded, true);
    assert.equal(fs.existsSync(`${path.join(root, DEPENDENCY_REPORTS[0].file)}.tmp`), false);
    assert.doesNotMatch(dependencyReportSummary(outcome).join("\n"), /sensitive disk detail/);
});

test("a rename failure is recorded and cannot leave a temporary file", () => {
    let commandCalls = 0;
    let renameCalls = 0;
    const run = (_command, args) => {
        commandCalls += 1;
        return { status: 0, stdout: JSON.stringify(validPayload(args)) };
    };
    const rename = (source, target) => {
        renameCalls += 1;
        if (renameCalls === 1) throw codedError("sensitive rename detail", "EACCES");
        fs.renameSync(source, target);
    };
    const root = temporaryOutput();
    const outcome = collectDependencyReports(root, { run, rename });

    assert.equal(commandCalls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results[0].writeSucceeded, false);
    assert.equal(outcome.results[0].writeErrorCode, "RENAME_EACCES");
    assert.ok(outcome.results.slice(1).every(result => result.writeSucceeded));
    assert.equal(outcome.statusWriteSucceeded, true);
    assert.equal(fs.existsSync(`${path.join(root, DEPENDENCY_REPORTS[0].file)}.tmp`), false);
    assert.doesNotMatch(dependencyReportSummary(outcome).join("\n"), /sensitive rename detail/);
});

test("a status write failure fails closed and removes its temporary file", () => {
    const write = (file, source) => {
        if (file.endsWith("status.json.tmp")) {
            throw codedError("sensitive status detail", "ENOSPC");
        }
        fs.writeFileSync(file, source);
    };
    const root = temporaryOutput();
    const outcome = collectDependencyReports(root, {
        run: (_command, args) => ({ status: 0, stdout: JSON.stringify(validPayload(args)) }),
        write
    });

    assert.equal(outcome.ok, false);
    assert.ok(outcome.results.every(result => result.writeSucceeded));
    assert.equal(outcome.statusWriteSucceeded, false);
    assert.equal(outcome.statusWriteErrorCode, "WRITE_ENOSPC");
    assert.equal(fs.existsSync(path.join(root, "status.json")), false);
    assert.equal(fs.existsSync(path.join(root, "status.json.tmp")), false);
});

test("a thrown command is sanitized and cannot suppress later reports", () => {
    let calls = 0;
    const run = (_command, args) => {
        calls += 1;
        if (calls === 1) throw codedError("sensitive command detail", "SECRET_NOT_ALLOWED");
        return { status: 0, stdout: JSON.stringify(validPayload(args)) };
    };
    const root = temporaryOutput();
    const outcome = collectDependencyReports(root, { run });

    assert.equal(calls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results[0].exitCode, null);
    assert.equal(outcome.results[0].commandErrorCode, "COMMAND_THROWN");
    const statusSource = fs.readFileSync(path.join(root, "status.json"), "utf8");
    assert.doesNotMatch(statusSource, /sensitive command detail|SECRET_NOT_ALLOWED/);
    assert.doesNotMatch(
        dependencyReportSummary(outcome).join("\n"),
        /sensitive command detail|SECRET_NOT_ALLOWED/
    );
});

test("a timed-out command records only its safe code and later reports still run", () => {
    let calls = 0;
    const run = (_command, args) => {
        calls += 1;
        if (calls === 1) {
            return {
                status: null,
                stdout: "",
                error: codedError("sensitive timeout detail", "ETIMEDOUT")
            };
        }
        return { status: 0, stdout: JSON.stringify(validPayload(args)) };
    };
    const outcome = collectDependencyReports(temporaryOutput(), { run });

    assert.equal(calls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results[0].commandErrorCode, "ETIMEDOUT");
    assert.doesNotMatch(dependencyReportSummary(outcome).join("\n"), /sensitive timeout detail/);
});

test("a pre-existing output directory is preserved and fails with a sanitized code", () => {
    let calls = 0;
    const run = (_command, args) => {
        calls += 1;
        return { status: 0, stdout: JSON.stringify(validPayload(args)) };
    };
    const output = temporaryOutput();
    fs.mkdirSync(output);
    fs.writeFileSync(path.join(output, "stale.json"), "do not reuse");
    const outcome = collectDependencyReports(output, { run });

    assert.equal(calls, DEPENDENCY_REPORTS.length);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.outputErrorCode, "OUTPUT_EXISTS");
    assert.equal(fs.readFileSync(path.join(output, "stale.json"), "utf8"), "do not reuse");
    assert.equal(outcome.statusWriteSucceeded, false);
    assert.equal(outcome.statusWriteErrorCode, "OUTPUT_EXISTS");
    assert.ok(outcome.results.every(result => result.writeErrorCode === "OUTPUT_EXISTS"));
});

test("the real CLI emits summaries and sanitized errors without echoing npm JSON or stderr", () => {
    const output = temporaryOutput();
    const root = path.dirname(output);
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    const fakeNpm = path.join(bin, "npm");
    fs.writeFileSync(fakeNpm, `#!/usr/bin/env node
const [command, ...args] = process.argv.slice(2);
const secret = "SENSITIVE_FAKE_NPM_MARKER";
let payload;
if (command === "audit") {
    payload = { vulnerabilities: { [secret]: {} }, metadata: { vulnerabilities: { total: 1 } } };
} else if (command === "ls") {
    payload = {
        name: "gator",
        version: "2.0.15",
        dependencies: { fixture: { marker: secret } },
        problems: []
    };
} else {
    payload = { bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: secret }] };
}
process.stdout.write(JSON.stringify(payload));
process.stderr.write(secret + " on stderr\\n");
if (command === "audit" && args.includes("--omit=dev")) process.exitCode = 1;
`);
    fs.chmodSync(fakeNpm, 0o755);

    const collector = fileURLToPath(new URL("./collect-dependency-reports.mjs", import.meta.url));
    const execution = spawnSync(process.execPath, [collector, output], {
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`
        }
    });

    assert.equal(execution.status, 1);
    assert.match(execution.stdout, /runtime audit: exit=1; json=valid; vulnerabilities=1; write=ok/);
    assert.match(execution.stdout, /CycloneDX SBOM: exit=0; json=valid; components=1; write=ok/);
    assert.match(execution.stderr, /dependency checks failed/);
    assert.doesNotMatch(`${execution.stdout}\n${execution.stderr}`, /SENSITIVE_FAKE_NPM_MARKER/);
    assert.ok(DEPENDENCY_REPORTS.every(report => fs.existsSync(path.join(output, report.file))));
    assert.equal(fs.existsSync(path.join(output, "status.json")), true);

    const staleOutput = path.join(root, "stale-reports");
    fs.mkdirSync(staleOutput);
    fs.writeFileSync(path.join(staleOutput, "status.json"), "stale evidence");
    const staleExecution = spawnSync(process.execPath, [collector, staleOutput], {
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`
        }
    });
    assert.equal(staleExecution.status, 1);
    assert.match(staleExecution.stderr, /dependency report output unavailable: code=OUTPUT_EXISTS/);
    assert.match(staleExecution.stderr, /dependency report status unavailable: code=OUTPUT_EXISTS/);
    assert.doesNotMatch(`${staleExecution.stdout}\n${staleExecution.stderr}`, /SENSITIVE_FAKE_NPM_MARKER/);
    assert.equal(fs.readFileSync(path.join(staleOutput, "status.json"), "utf8"), "stale evidence");
});

test("a reported vulnerability fails even when the audit incorrectly exits zero", () => {
    // A clean audit needs both an empty vulnerability list and a zero total, so each counts alone.
    const reported = [
        { list: { fixture: { name: "fixture", severity: "low" } }, total: 1 },
        { list: { fixture: { name: "fixture", severity: "low" } }, total: 0 },
        { list: {}, total: 1 }
    ];
    for (const flagged of ["runtimeAudit", "fullAudit"]) {
        for (const { list, total } of reported) {
            const run = (_command, args) => {
                const payload = validPayload(args);
                // The collector passes each report's own args array, so this finds the report being run.
                if (DEPENDENCY_REPORTS.find(report => report.args === args).key === flagged) {
                    payload.vulnerabilities = list;
                    payload.metadata.vulnerabilities.total = total;
                }
                return { status: 0, stdout: JSON.stringify(payload) };
            };
            const outcome = collectDependencyReports(temporaryOutput(), { run });
            const result = outcome.results.find(candidate => candidate.key === flagged);
            assert.equal(result.exitCode, 0);
            assert.equal(result.validJson, true);
            assert.equal(outcome.ok, false);
        }
    }
});

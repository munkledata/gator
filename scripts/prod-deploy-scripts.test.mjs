import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The scripts that deploy a build to the production Mac (docs/PROD_OPS.md, section 0). These tests
// never let a script act: bash -n only reads a script, and every other call below stops at a check
// that comes before anything is stopped, moved or opened. HOME is an empty temporary folder, so no
// deploy folder can be found, and swap.sh and rollback.sh would still refuse even if an earlier check
// broke.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const deployDirectory = path.join(repositoryRoot, "docs/ops/deploy");
const temporaryHomes = [];

afterEach(() => {
    for (const home of temporaryHomes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function runScript(name, ...args) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "gator-deploy-test-"));
    temporaryHomes.push(home);
    return spawnSync("/bin/bash", [path.join(deployDirectory, name), ...args], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
        timeout: 30_000
    });
}

test("the deploy folder holds exactly the four scripts and each one parses", () => {
    const names = fs.readdirSync(deployDirectory).sort();
    assert.deepEqual(names, ["rollback.sh", "stop.sh", "swap.sh", "verify.sh"]);
    for (const name of names) {
        const syntax = spawnSync("/bin/bash", ["-n", path.join(deployDirectory, name)], { encoding: "utf8" });
        assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
    }
});

test("stop.sh refuses a process that is not Gator's main executable", () => {
    // The PID is this test's own process, which is not Gator, so nothing is signalled.
    const result = runScript("stop.sh", String(process.pid));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^refusing: PID /);
});

test("swap.sh and rollback.sh refuse a malformed version or commit before any other check", () => {
    const cases = [
        ["swap.sh", ["x;y", "abcdef12"], "x;y"],
        ["swap.sh", ["2.0.17", "not-hex"], "not-hex"],
        ["rollback.sh", ["x;y"], "x;y"]
    ];
    for (const [name, args, badValue] of cases) {
        const result = runScript(name, ...args);
        const call = `${name} ${args.join(" ")}`;
        assert.equal(result.status, 1, `${call}: ${result.stderr}`);
        // Only the argument check prints the bad value, so a later check cannot pass this test.
        assert.ok(result.stdout.startsWith(`refusing: '${badValue}'`), `${call}: ${result.stdout}`);
    }
});

test("rollback.sh refuses when the installed app is not the version given", () => {
    // No real install is 0.0.0, so the script refuses before it stops anything. It only reads the
    // build metadata of /Applications/Gator.app, if that app exists.
    const result = runScript("rollback.sh", "0.0.0");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^refusing: \/Applications\/Gator\.app is version '[^']*', not 0\.0\.0/);
});

test("the deploy routine's command blocks hold no # notes", () => {
    // zsh, the macOS default shell, does not treat a pasted "# note" as a comment: it passes the
    // words on to the command, so "rm -rf <folder> # note" would also delete folders named "#" and
    // "note". Notes belong in the text around a block.
    const prodOps = fs.readFileSync(path.join(repositoryRoot, "docs/PROD_OPS.md"), "utf8");
    const start = prodOps.indexOf("\n## 0. ");
    const end = prodOps.indexOf("\n## 1. ", start);
    assert.ok(start >= 0 && end > start, "PROD_OPS.md must have sections 0 and 1");
    const lines = [...prodOps.slice(start, end).matchAll(/^```bash\n([\s\S]*?)^```$/gm)].flatMap(match =>
        match[1].split("\n")
    );
    assert.ok(lines.length > 0, "section 0 must have command blocks");
    for (const line of lines) assert.doesNotMatch(line, /(^|\s)#/);
});

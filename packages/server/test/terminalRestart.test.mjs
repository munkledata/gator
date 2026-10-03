import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/terminalRestart.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const { prepareTerminalRestart, performTerminalRestart, TerminalRestartError } =
    await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-terminal-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const programPath = path.join(root, "Gator's $(false) app");
    fs.writeFileSync(programPath, "#!/bin/sh\n" +
        "[ -z \"${GATOR_TERMINAL_TEST_SECRET+x}\" ] || exit 7\n" +
        "[ -z \"${ELECTRON_RUN_AS_NODE+x}\" ] || exit 8\n" +
        "[ \"$PATH\" = '/usr/bin:/bin:/usr/sbin:/sbin' ] || exit 9\n" +
        "printf '%s\\n' 'SAFE_PROGRAM_RAN'\n", { mode: 0o700 });
    return { programPath, tempPath: root, homePath: root, userName: "test'user", parentPid: 2147483647 };
}

test("Terminal handoff uses private one-shot files, quoted paths and a clean app environment", async t => {
    const options = fixture(t);
    const oldApp = spawn("/bin/sleep", ["30"]);
    t.after(() => oldApp.kill());
    options.parentPid = oldApp.pid;
    const prepared = prepareTerminalRestart(options);
    assert.equal(fs.statSync(path.dirname(prepared.commandPath)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(prepared.commandPath).mode & 0o777, 0o700);
    execFileSync("/bin/sh", ["-n", prepared.commandPath]);
    let terminal;
    let terminalClosed;
    let output = "";
    const order = [];
    await performTerminalRestart({
        prepare: () => prepared,
        async openTerminal(commandPath) {
            order.push("open");
            terminal = spawn("/bin/sh", [commandPath], { env: {
                ...process.env, GATOR_TERMINAL_TEST_SECRET: "PRIVATE_CANARY", ELECTRON_RUN_AS_NODE: "1"
            } });
            terminalClosed = once(terminal, "close");
            t.after(() => terminal.kill());
            terminal.stdout.on("data", chunk => { output += chunk.toString(); });
        },
        async stopBackend() {
            order.push("strict-stop");
            assert.equal(fs.existsSync(path.join(path.dirname(prepared.commandPath), "launch.ready")), false);
            assert.doesNotThrow(() => process.kill(oldApp.pid, 0));
            assert.equal(output.includes("SAFE_PROGRAM_RAN"), false);
        },
        exit() { order.push("exit"); oldApp.kill(); }
    });
    assert.deepEqual(await terminalClosed, [0, null]);
    assert.deepEqual(order, ["open", "strict-stop", "exit"]);
    assert.match(output, /live output follows/);
    assert.match(output, /SAFE_PROGRAM_RAN/);
    assert.equal(output.includes("PRIVATE_CANARY"), false);
    assert.equal(fs.existsSync(path.dirname(prepared.commandPath)), false);
});

test("Terminal launch and strict-stop failures never approve a restart and hide private errors", async () => {
    for (const failAt of ["open", "ready", "stop", "approve"]) {
        const order = [];
        const step = name => {
            order.push(name);
            if (name === failAt) throw new Error("PRIVATE_FAILURE_CANARY");
        };
        await assert.rejects(performTerminalRestart({
            prepare: () => ({
                commandPath: "/private-command",
                async waitUntilReady() { step("ready"); },
                approveLaunch() { step("approve"); },
                discard() { step("discard"); }
            }),
            async openTerminal() { step("open"); },
            async stopBackend() { step("stop"); },
            exit() { step("exit"); }
        }), error => error instanceof TerminalRestartError && !error.message.includes("PRIVATE_FAILURE_CANARY"));
        assert.equal(order.includes("exit"), false);
        if (failAt !== "approve") assert.equal(order.includes("approve"), false);
        if (failAt === "open" || failAt === "ready") assert.equal(order.includes("stop"), false);
        assert.equal(order.at(-1), "discard");
    }
});

test("an unapproved or already-claimed Terminal script cannot launch and preparation fails closed", t => {
    for (const claimed of [false, true]) {
        const options = fixture(t);
        const prepared = prepareTerminalRestart(options);
        if (claimed) fs.mkdirSync(path.join(path.dirname(prepared.commandPath), "claim"), { mode: 0o700 });
        assert.throws(() => execFileSync("/bin/sh", [prepared.commandPath], { stdio: "pipe", timeout: 2_000 }));
        prepared.discard();
        assert.equal(fs.existsSync(path.dirname(prepared.commandPath)), false);
    }
    assert.throws(() => prepareTerminalRestart({ ...fixture(t), parentPid: "1; private" }), TerminalRestartError);
});

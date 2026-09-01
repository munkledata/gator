import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const helperSource = readFileSync(new URL("../src/settleShellAction.ts", import.meta.url), "utf8");
const helperJavaScript = ts.transpileModule(helperSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const helperUrl = `data:text/javascript;base64,${Buffer.from(helperJavaScript).toString("base64")}`;
const helper = await import(helperUrl);
const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

function sourceBetween(source, start, end) {
    const startIndex = source.indexOf(start);
    const endIndex = source.indexOf(end, startIndex + start.length);
    assert.ok(startIndex >= 0, `missing source marker: ${start}`);
    assert.ok(endIndex > startIndex, `missing source marker: ${end}`);
    return source.slice(startIndex, endIndex);
}

test("successful shell actions remain pending until the host Promise settles", async () => {
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    let reports = 0;
    let settled = false;
    const result = helper.settleShellAction(
        async () => gate,
        () => {
            reports += 1;
        }
    );
    void result.then(() => {
        settled = true;
    });

    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(reports, 0);

    release();
    await result;
    assert.equal(settled, true);
    assert.equal(reports, 0);
});

test("hostile rejection invokes one argument-free reporter and awaits its settlement", async () => {
    const hostileReason = new Proxy({}, {
        get() {
            throw new Error("SHELL_ACTION_REJECTION_MUST_NOT_BE_INSPECTED /Users/private/token");
        }
    });
    let releaseReporter;
    const reporterGate = new Promise(resolve => {
        releaseReporter = resolve;
    });
    const reporterArguments = [];
    let settled = false;
    const result = helper.settleShellAction(
        () => Promise.reject(hostileReason),
        (...args) => {
            reporterArguments.push(args);
            return reporterGate;
        }
    );
    void result.then(() => {
        settled = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(reporterArguments, [[]]);
    assert.equal(settled, false, "the settlement boundary must await failure reporting");

    releaseReporter();
    await result;
    assert.equal(settled, true);
});

test("synchronous and asynchronous reporter failures are contained", async () => {
    await assert.doesNotReject(
        helper.settleShellAction(
            () => {
                throw new Error("SHELL_ACTION_SYNC_FAILURE_CANARY");
            },
            () => {
                throw new Error("SHELL_REPORTER_SYNC_FAILURE_CANARY");
            }
        )
    );
    await assert.doesNotReject(
        helper.settleShellAction(
            () => Promise.reject(new Error("SHELL_ACTION_ASYNC_FAILURE_CANARY")),
            () => Promise.reject(new Error("SHELL_REPORTER_ASYNC_FAILURE_CANARY"))
        )
    );
});

test("Electron main settles initial and respawn renderer loads without bare ignored Promises", () => {
    assert.match(mainSource, /import \{ settleShellAction \} from "\.\/settleShellAction";/);
    assert.equal(
        [...mainSource.matchAll(/\bsettleShellAction\s*\(/g)].length,
        1,
        "the shared window loader must use the settlement boundary"
    );
    assert.doesNotMatch(mainSource, /\bvoid\s+(?:win|createdWindow|currentWindow)\.loadURL\s*\(/);
    assert.doesNotMatch(mainSource, /\bvoid\s+shell\.openExternal\s*\(/);
    assert.match(
        mainSource,
        /app\.on\("activate", \(\) => \{\s*if \(win == null && backendPort !== null\) createWindow\(backendPort\)/
    );

    const createWindow = sourceBetween(mainSource, "function createWindow", "function createTray");
    assert.match(createWindow, /loadRendererWindow\(createdWindow, origin\)/);
    assert.match(createWindow, /createdWindow\.on\("close"[\s\S]*rendererLoadGeneration \+= 1/);
    assert.match(createWindow, /if \(win === createdWindow\) win = null/);

    const respawn = sourceBetween(mainSource, "function onUnexpectedExit", "function startBackend");
    const settledLoad = respawn.indexOf("loadRendererWindow(currentWindow, origin)");
    const backendCatch = respawn.indexOf("\n            })\n            .catch", settledLoad);
    assert.ok(settledLoad > respawn.indexOf("forkBackend()"));
    assert.ok(backendCatch > settledLoad, "the contained renderer load must not be returned to the backend chain");
    assert.doesNotMatch(respawn, /return\s+(?:win|currentWindow)[^;]*\.loadURL\s*\(/);

    const rendererLoad = sourceBetween(
        mainSource,
        "function loadRendererWindow",
        "function reportRendererLoadFailure"
    );
    assert.match(rendererLoad, /const generation = \+\+rendererLoadGeneration/);
    assert.match(rendererLoad, /void settleShellAction\([\s\S]*targetWindow\.loadURL\(origin\)/);
    assert.match(rendererLoad, /generation !== rendererLoadGeneration \|\| win !== targetWindow/);
    assert.match(rendererLoad, /discardFailedRendererWindow\(targetWindow\)/);

    const discard = sourceBetween(
        mainSource,
        "function discardFailedRendererWindow",
        "function createWindow"
    );
    assert.match(discard, /if \(win === failedWindow\) win = null/);
    assert.match(discard, /failedWindow\.destroy\(\)/);
    assert.doesNotMatch(discard, /onUnexpectedExit|forkBackend|stopBackend|\.kill\(/);

    const tray = sourceBetween(mainSource, "function createTray", "const stopBackend");
    assert.match(tray, /label: "Open Gator"[\s\S]*if \(win\) win\.show\(\)/);
    assert.doesNotMatch(tray, /Open in Browser|openExternal|backendOrigin/);
});

test("Electron child-exit respawn stays inside its rolling cap and capped backoff", () => {
    assert.match(mainSource, /const RESTART_WINDOW_MS = 60_000;/);
    assert.match(mainSource, /const MAX_RESTARTS_IN_WINDOW = 5;/);
    assert.match(mainSource, /const BACKOFF_MS = \[500, 1000, 2000, 5000, 10_000\];/);

    const respawn = sourceBetween(mainSource, "function onUnexpectedExit", "function startBackend");
    assert.match(respawn, /recentRestarts = recentRestarts\.filter\(t => now - t < RESTART_WINDOW_MS\)/);
    assert.match(
        respawn,
        /if \(recentRestarts\.length >= MAX_RESTARTS_IN_WINDOW\)[\s\S]*app\.quit\(\);\s*return;/,
        "the sixth crash inside the rolling window must quit before scheduling another child"
    );
    assert.match(
        respawn,
        /BACKOFF_MS\[Math\.min\(recentRestarts\.length, BACKOFF_MS\.length - 1\)\]/,
        "the retry delay must stay capped at the last reviewed backoff"
    );
    assert.match(respawn, /recentRestarts\.push\(now\)[\s\S]*setTimeout\(/);
    assert.match(respawn, /setTimeout\([\s\S]*\}, delay\);/);
    assert.match(respawn, /\.catch\([\s\S]*onUnexpectedExit\(undefined\)/);
});

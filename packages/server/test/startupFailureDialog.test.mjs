import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/startupFailureDialog.ts", import.meta.url), "utf8");
const javaScript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
const { BackendStartupFailure, GATOR_LOG_FOLDER, startupFailureDialogDetail } = await import(moduleUrl);
const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

function sourceBetween(text, start, end) {
    const startIndex = text.indexOf(start);
    const endIndex = text.indexOf(end, startIndex + start.length);
    assert.ok(startIndex >= 0, `missing source marker: ${start}`);
    assert.ok(endIndex > startIndex, `missing source marker: ${end}`);
    return text.slice(startIndex, endIndex);
}

test("the startup dialog names the part that failed and where the logs are", () => {
    const detail = startupFailureDialogDetail(
        "the settings database (config.db) or the Keychain",
        "bbd backend failed to start"
    );
    const lines = detail.split("\n");
    assert.equal(lines[0], "The part that failed: the settings database (config.db) or the Keychain.");
    assert.equal(lines[1], "Gator will close now. Nothing was deleted.");
    assert.equal(lines[2], "");
    assert.ok(detail.includes("~/Library/Logs/Gator"));
    assert.ok(detail.includes("Open Log Folder"));
    assert.ok(detail.includes("bbd.log and startup-error.log"));
    assert.ok(detail.includes("Gator won't start"));
    assert.equal(GATOR_LOG_FOLDER, "~/Library/Logs/Gator");
});

test("without a reported part the dialog gives the shell's own reason", () => {
    const detail = startupFailureDialogDetail(undefined, "bbd backend private bootstrap timed out");
    assert.equal(
        detail.split("\n")[0],
        "Gator's background service stopped before it could say which part failed " +
            "(bbd backend private bootstrap timed out)."
    );
    assert.ok(detail.includes("~/Library/Logs/Gator"));
});

test("a shell startup failure keeps the part the daemon reported", () => {
    const failure = new BackendStartupFailure("bbd backend failed to start", "settings");
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "bbd backend failed to start");
    assert.equal(failure.part, "settings");
    assert.equal(new BackendStartupFailure("bbd backend private bootstrap timed out", undefined).part, undefined);
});

test("Electron main shows the part, an Open Log Folder button, and logs the part", () => {
    assert.match(mainSource, /parseDaemonStartupPart\(msg\.part\)/);
    assert.match(mainSource, /reject\(new BackendStartupFailure\(message, part\)\)/);

    const firstBoot = sourceBetween(mainSource, "app.whenReady().then(", 'app.on("before-quit"');
    assert.match(firstBoot, /dialog\.showMessageBoxSync\(\{/);
    assert.match(firstBoot, /buttons: \["Open Log Folder", "Quit"\]/);
    assert.match(firstBoot, /await shell\.openPath\(app\.getPath\("logs"\)\)/);
    assert.match(firstBoot, /formatSafeShellError\("backendStartupFailed", err\)\}; part=\$\{part \?\? "not-reported"\}/);
    assert.match(firstBoot, /app\.exit\(1\);/);
    assert.doesNotMatch(firstBoot, /showErrorBox/);

    const respawn = sourceBetween(mainSource, "function onUnexpectedExit", "function startBackend");
    assert.match(respawn, /formatSafeShellError\("backendRespawnFailed", err\)\}; part=\$\{part \?\? "not-reported"\}/);
    assert.match(respawn, /Details are in bbd\.log and startup-error\.log in \$\{GATOR_LOG_FOLDER\}/);
});

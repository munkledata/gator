import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
// Exercise the actual startup selectors with inert dependencies; never import Electron or launch a helper.
const selectors = new Set([
    "MINIMUM_MESSAGES_HELPER_MACOS_MAJOR",
    "MESSAGES_HELPER_RUNTIME_ENABLED",
    "currentMacOSMajorVersion",
    "isSystemIntegrityProtectionDisabled",
    "messagesHelperResource",
    "recordNativeIntegrityRejection",
    // Include the old policy when present so the regression also exercises the pre-fix source.
    "REQUIRED_MESSAGES_HELPER_BOOT_ARGS",
    "hasRequiredMessagesHelperBootArgs"
]);
const declarations = parsed.statements.filter(
    statement => ts.isVariableStatement(statement) && statement.declarationList.declarations.some(
        declaration => ts.isIdentifier(declaration.name) && selectors.has(declaration.name.text)
    )
);
const compiled = ts.transpileModule(declarations.map(statement => statement.getText(parsed)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText;

function admit(options = {}) {
    const commands = [];
    const verifiedPaths = [];
    const diagnostics = [];
    class NativeBinaryIntegrityError extends Error {
        code = "HASH_MISMATCH";
    }
    const context = {
        process: { platform: "darwin", arch: "arm64", getSystemVersion: () => "27.0.1", ...options.host },
        path,
        NativeBinaryIntegrityError,
        minimalChildProcessEnv: () => ({}),
        logStartupError: message => diagnostics.push(message),
        execFileSync(command, args) {
            commands.push([command, ...args]);
            if (command === "/usr/bin/csrutil") {
                if (options.sipError) throw new Error("synthetic status failure");
                return options.sipStatus ?? "System Integrity Protection status: disabled.\n";
            }
            if (command === "/usr/sbin/sysctl") return options.bootArgs ?? "";
            throw new Error("unexpected host command");
        }
    };
    const resolve = vm.runInNewContext(`${compiled}\nmessagesHelperResource;`, context);
    // The rejection list the fork hands the daemon (BBD_NATIVE_INTEGRITY_REJECTED).
    const rejections = [];
    const result = resolve(
        {
            verifyPrivateApiHelper(helperPath) {
                verifiedPaths.push(helperPath);
                if (options.integrityError) throw new NativeBinaryIntegrityError("private verifier details");
                return { sha256: "a".repeat(64) };
            }
        },
        "/synthetic/appResources",
        rejections
    );
    return {
        result: result && { ...result },
        commands,
        verifiedPaths,
        diagnostics,
        rejections: rejections.map(rejection => ({ ...rejection }))
    };
}

for (const bootArgs of ["", "-arm64e_preview_abi ipc_control_port_options=0", "unrelated-setting=1"]) {
    test(`macOS 27 admits the verified helper without inspecting boot arguments: ${bootArgs || "empty"}`, () => {
        const result = admit({ bootArgs });
        assert.deepEqual(result.result, {
            path: "/synthetic/appResources/private-api/macos11/BlueBubblesHelper.dylib",
            sha256: "a".repeat(64)
        });
        assert.deepEqual(result.commands, [["/usr/bin/csrutil", "status"]]);
        assert.deepEqual(result.verifiedPaths, [result.result.path]);
        assert.deepEqual(result.diagnostics, []);
        assert.deepEqual(result.rejections, []);
    });
}

test("unsupported platforms, architectures and macOS versions remain unavailable before SIP or integrity work", () => {
    for (const host of [
        { platform: "linux" }, { arch: "x64" },
        { getSystemVersion: () => "25.6" }, { getSystemVersion: () => "unknown" }
    ]) {
        const result = admit({ host });
        assert.equal(result.result, undefined);
        assert.deepEqual(result.commands, []);
        assert.deepEqual(result.verifiedPaths, []);
    }
});

test("enabled, partial, unreadable or malformed SIP status still blocks helper admission", () => {
    for (const options of [
        { sipStatus: "System Integrity Protection status: enabled." },
        { sipStatus: "System Integrity Protection status: unknown (Custom Configuration)." },
        { sipStatus: "disabled" }, { sipStatus: "" }, { sipError: true }
    ]) {
        const result = admit(options);
        assert.equal(result.result, undefined);
        assert.deepEqual(result.verifiedPaths, []);
    }
});

test("macOS 26 retains admission and rejected helper integrity never produces a handoff", () => {
    const compatible = admit({ host: { getSystemVersion: () => "26.6" } });
    assert.equal(compatible.result.sha256, "a".repeat(64));
    const rejected = admit({ integrityError: true });
    assert.equal(rejected.result, undefined);
    assert.equal(rejected.verifiedPaths.length, 1);
    assert.deepEqual(rejected.diagnostics, [
        "native-integrity: rejected private-api/macos11/BlueBubblesHelper.dylib (HASH_MISMATCH)"
    ]);
    assert.deepEqual(
        rejected.rejections,
        [{ payload: "private-api/macos11/BlueBubblesHelper.dylib", code: "HASH_MISMATCH" }],
        "the daemon is told the payload name and code, never the path"
    );
});

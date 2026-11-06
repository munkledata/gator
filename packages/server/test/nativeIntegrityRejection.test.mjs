import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// The shell verifies every bundled native payload before each daemon fork (so after a crash respawn
// too). A payload that fails is skipped, written to the startup error log, and named to the daemon
// through BBD_NATIVE_INTEGRITY_REJECTED so the dashboard can show it. This runs the real selectors
// from main.ts with inert dependencies: it never imports Electron, opens a manifest or verifies bytes.
const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("main.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const selectors = new Set([
    "recordNativeIntegrityRejection",
    "nativeIntegrityRejectionsEnvValue",
    "verifiedBundledBinary",
    "zrokBinPath",
    "rcsBinPath",
    "videoPosterBinPath",
    "MINIMUM_MESSAGES_HELPER_MACOS_MAJOR",
    "MESSAGES_HELPER_RUNTIME_ENABLED",
    "currentMacOSMajorVersion",
    "isSystemIntegrityProtectionDisabled",
    "messagesHelperResource",
    "verifiedBundledNativeResources"
]);
const declarations = parsed.statements.filter(
    statement =>
        ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(
            declaration => ts.isIdentifier(declaration.name) && selectors.has(declaration.name.text)
        )
);
assert.equal(declarations.length, selectors.size, "every selector is one top-level const in main.ts");
const compiled = ts.transpileModule(declarations.map(statement => statement.getText(parsed)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
}).outputText;

// A resources root that carries a user name: the handoff and the log must never repeat it.
const RESOURCES_ROOT = "/Users/privateowner/Applications/Gator.app/Contents/Resources/appResources";
const ZROK = "macos/daemons/zrok/arm64/zrok";
const RCS = "macos/daemons/gator-rcs/arm64/gator-rcs";
const VIDEO_POSTER = "macos/tools/gator-video-poster/arm64/gator-video-poster";
const HELPER = "private-api/macos11/BlueBubblesHelper.dylib";

/** Values made inside the VM carry that context's prototypes, which strict deep equality rejects. */
const plain = value => JSON.parse(JSON.stringify(value));

/** Run the fork's verification step; `failures` maps a payload name to its code (or a thrown Error). */
function verify({ failures = {}, manifestFailure } = {}) {
    const diagnostics = [];
    const verifiedPaths = [];
    class NativeBinaryIntegrityError extends Error {
        constructor(code) {
            super(`${code}: private verifier details ${RESOURCES_ROOT}`);
            this.code = code;
        }
    }
    const failFor = binaryPath => {
        const failure = failures[path.relative(RESOURCES_ROOT, binaryPath)];
        if (failure === undefined) return;
        throw failure instanceof Error ? failure : new NativeBinaryIntegrityError(failure);
    };
    const verification = {
        verifyNativeBinary(binaryPath) {
            verifiedPaths.push(binaryPath);
            failFor(binaryPath);
            return { sha256: "b".repeat(64) };
        },
        verifyPrivateApiHelper(binaryPath) {
            verifiedPaths.push(binaryPath);
            failFor(binaryPath);
            return { sha256: "a".repeat(64) };
        }
    };
    const context = {
        process: { platform: "darwin", arch: "arm64", getSystemVersion: () => "27.0.1" },
        path,
        NativeBinaryIntegrityError,
        minimalChildProcessEnv: () => ({}),
        logStartupError: message => diagnostics.push(message),
        execFileSync(command) {
            if (command === "/usr/bin/csrutil") return "System Integrity Protection status: disabled.\n";
            throw new Error("unexpected host command");
        },
        appResourcesDir: () => RESOURCES_ROOT,
        createNativeBinaryVerificationGeneration(manifestPath) {
            assert.equal(manifestPath, path.join(RESOURCES_ROOT, "native-binary-manifest.json"));
            if (manifestFailure === undefined) return verification;
            throw manifestFailure instanceof Error ? manifestFailure : new NativeBinaryIntegrityError(manifestFailure);
        }
    };
    const { verifiedBundledNativeResources, nativeIntegrityRejectionsEnvValue } = vm.runInNewContext(
        `${compiled}\n({ verifiedBundledNativeResources, nativeIntegrityRejectionsEnvValue });`,
        context
    );
    const resources = verifiedBundledNativeResources();
    const envValue = nativeIntegrityRejectionsEnvValue(resources.rejections);
    return { resources: plain(resources), envValue, diagnostics, verifiedPaths };
}

test("when every payload verifies, nothing is rejected and the daemon gets no handoff value", () => {
    const { resources, envValue, diagnostics } = verify();
    assert.deepEqual(resources.rejections, []);
    assert.equal(envValue, "");
    assert.deepEqual(diagnostics, []);
    assert.equal(resources.zrokBinary, path.join(RESOURCES_ROOT, ZROK));
    assert.equal(resources.rcsBinary, path.join(RESOURCES_ROOT, RCS));
    assert.equal(resources.videoPosterBinary, path.join(RESOURCES_ROOT, VIDEO_POSTER));
    assert.deepEqual(resources.messagesHelper, { path: path.join(RESOURCES_ROOT, HELPER), sha256: "a".repeat(64) });
});

test("rejected payloads are named with their codes and skipped while the others still load", () => {
    const { resources, envValue, diagnostics } = verify({
        failures: { [ZROK]: "PAYLOAD_HASH_MISMATCH", [HELPER]: "PROVENANCE_UNTRUSTED" }
    });
    assert.deepEqual(resources.rejections, [
        { payload: ZROK, code: "PAYLOAD_HASH_MISMATCH" },
        { payload: HELPER, code: "PROVENANCE_UNTRUSTED" }
    ]);
    assert.equal(envValue, `${ZROK} (PAYLOAD_HASH_MISMATCH),${HELPER} (PROVENANCE_UNTRUSTED)`);
    assert.equal(resources.zrokBinary, undefined);
    assert.equal(resources.messagesHelper, undefined);
    assert.equal(resources.rcsBinary, path.join(RESOURCES_ROOT, RCS));
    assert.equal(resources.videoPosterBinary, path.join(RESOURCES_ROOT, VIDEO_POSTER));
    assert.deepEqual(diagnostics, [
        `native-integrity: rejected ${ZROK} (PAYLOAD_HASH_MISMATCH)`,
        `native-integrity: rejected ${HELPER} (PROVENANCE_UNTRUSTED)`
    ]);
    for (const text of [envValue, ...diagnostics]) {
        assert.equal(text.includes("/Users/"), false, `a path with the user name leaked: ${text}`);
    }
});

test("a bad manifest rejects everything at once, verifies no payload and names the manifest", () => {
    const { resources, envValue, verifiedPaths } = verify({ manifestFailure: "MANIFEST_INVALID" });
    assert.deepEqual(resources, { rejections: [{ payload: "manifest", code: "MANIFEST_INVALID" }] });
    assert.equal(envValue, "manifest (MANIFEST_INVALID)");
    assert.deepEqual(verifiedPaths, []);
});

test("a verifier crash is reported as VERIFY_FAILED without its private message", () => {
    const { resources, envValue, diagnostics } = verify({
        failures: { [RCS]: new Error(`EACCES: open ${RESOURCES_ROOT}/${RCS}`) }
    });
    assert.deepEqual(resources.rejections, [{ payload: RCS, code: "VERIFY_FAILED" }]);
    assert.equal(envValue, `${RCS} (VERIFY_FAILED)`);
    assert.deepEqual(diagnostics, [`native-integrity: rejected ${RCS} (VERIFY_FAILED)`]);
});

test("the daemon fork carries BBD_NATIVE_INTEGRITY_REJECTED only after a rejection", () => {
    const collect = (root, predicate) => {
        const matches = [];
        const visit = node => {
            if (predicate(node)) matches.push(node);
            ts.forEachChild(node, visit);
        };
        visit(root);
        return matches;
    };
    const forks = collect(
        parsed,
        node => ts.isCallExpression(node) && node.expression.getText(parsed) === "utilityProcess.fork"
    );
    assert.equal(forks.length, 1, "the daemon has one fork site");
    const handoffs = collect(
        forks[0],
        node => ts.isPropertyAssignment(node) && node.name.getText(parsed) === "BBD_NATIVE_INTEGRITY_REJECTED"
    );
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0].initializer.getText(parsed), "nativeIntegrityRejectionsEnvValue(rejections)");
    const conditional = handoffs[0].parent.parent;
    assert.ok(ts.isConditionalExpression(conditional), "the value sits in a conditional spread like its neighbours");
    assert.equal(conditional.condition.getText(parsed), "rejections.length > 0");
    assert.equal(conditional.whenFalse.getText(parsed), "{}", "no rejection means no variable at all");
});

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    RCS_CORRESPONDING_SOURCE_ASSET,
    createRcsCorrespondingSourceArchive,
    verifyRcsCorrespondingSourceArchive
} from "./prepare-rcs-corresponding-source.mjs";

const roots = [];
const COMMIT = "a".repeat(40);
const TAG = "v2.0.15";
const BINARY = Buffer.from("reviewed-sidecar-binary");

afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gator-rcs-source-test-"));
    roots.push(repoRoot);
    const sourceRoot = path.join(repoRoot, "packages/rcs-sidecar");
    const binary = path.join(repoRoot, "packages/server/appResources/macos/daemons/gator-rcs/arm64/gator-rcs");
    fs.mkdirSync(path.join(sourceRoot, "spike"), { recursive: true });
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(path.join(sourceRoot, "go.mod"), "module example.invalid/gator-rcs\n\ngo 1.25.14\n");
    fs.writeFileSync(path.join(sourceRoot, "go.sum"), "example.invalid/dependency v1.0.0 h1:fixture\n");
    fs.writeFileSync(path.join(sourceRoot, "LICENSE"), "AGPL fixture\n");
    fs.writeFileSync(path.join(sourceRoot, "README.md"), "source fixture\n");
    fs.writeFileSync(path.join(sourceRoot, "main.go"), "package main\nfunc main() {}\n");
    fs.writeFileSync(path.join(sourceRoot, "main_test.go"), "package main\n");
    fs.writeFileSync(path.join(sourceRoot, "gator-rcs"), "must not be archived\n");
    fs.writeFileSync(path.join(sourceRoot, "spike/session.json"), "must not be archived\n");
    fs.writeFileSync(binary, BINARY);
    return { repoRoot, sourceRoot, binary };
}

function fakeRun(calls) {
    return (command, args, options) => {
        calls.push({ command, args, options });
        if (command === "git" && args[0] === "rev-parse") return `${COMMIT}\n`;
        if (command === "git" && args[0] === "status") return "";
        if (command === "go" && args[0] === "version") return "go version go1.25.14 darwin/arm64\n";
        if (command === "go" && args[0] === "mod") {
            const vendor = args[args.indexOf("-o") + 1];
            fs.mkdirSync(path.join(vendor, "example.invalid/dependency"), { recursive: true });
            fs.writeFileSync(path.join(vendor, "modules.txt"), "# example.invalid/dependency v1.0.0\n");
            fs.writeFileSync(path.join(vendor, "example.invalid/dependency/dependency.go"), "package dependency\n");
            fs.writeFileSync(path.join(vendor, "example.invalid/dependency/LICENSE"), "dependency license\n");
            return "";
        }
        if (command === "go" && args[0] === "build") {
            fs.writeFileSync(args[args.indexOf("-o") + 1], BINARY);
            return "";
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };
}

test("source asset is deterministic, allowlisted, vendored, and offline-rebuild verified", () => {
    const { repoRoot } = fixture();
    const first = path.join(repoRoot, "first", RCS_CORRESPONDING_SOURCE_ASSET);
    const second = path.join(repoRoot, "second", RCS_CORRESPONDING_SOURCE_ASSET);
    const calls = [];
    const options = {
        repoRoot,
        tag: TAG,
        commit: COMMIT,
        sourceDateEpoch: "1700000000",
        run: fakeRun(calls)
    };
    const firstManifest = createRcsCorrespondingSourceArchive({ ...options, output: first });
    const secondManifest = createRcsCorrespondingSourceArchive({ ...options, output: second });

    assert.deepEqual(firstManifest, secondManifest);
    assert.deepEqual(fs.readFileSync(first), fs.readFileSync(second));
    const verified = verifyRcsCorrespondingSourceArchive(first, {
        tag: TAG,
        commit: COMMIT,
        goVersion: "1.25.14",
        binarySha256: firstManifest.binarySha256
    });
    assert.deepEqual(verified, firstManifest);
    assert.ok(firstManifest.files.some(file => file.path === "vendor/modules.txt"));
    assert.equal(
        firstManifest.files.some(file => file.path.includes("spike")),
        false
    );
    assert.equal(
        firstManifest.files.some(file => file.path === "gator-rcs"),
        false
    );
    const buildCall = calls.find(call => call.command === "go" && call.args[0] === "build");
    assert.deepEqual(buildCall.args.slice(0, 4), ["build", "-mod=vendor", "-trimpath", "-buildvcs=false"]);
    assert.equal(buildCall.options.env.GOPROXY, "off");
    assert.equal(buildCall.options.env.GOSUMDB, "off");
    assert.equal(buildCall.options.env.GOTOOLCHAIN, "local");
});

test("source asset rejects checkout drift and a nonmatching offline rebuild", () => {
    const checkout = fixture();
    const output = path.join(checkout.repoRoot, "out", RCS_CORRESPONDING_SOURCE_ASSET);
    assert.throws(
        () =>
            createRcsCorrespondingSourceArchive({
                repoRoot: checkout.repoRoot,
                output,
                tag: TAG,
                commit: COMMIT,
                sourceDateEpoch: "1700000000",
                run: (command, args, options) => {
                    if (command === "git" && args[0] === "rev-parse") return `${COMMIT}\n`;
                    if (command === "git" && args[0] === "status") return " M packages/rcs-sidecar/main.go\n";
                    return fakeRun([])(command, args, options);
                }
            }),
        /clean checkout/
    );

    const mismatch = fixture();
    const mismatchOutput = path.join(mismatch.repoRoot, "out", RCS_CORRESPONDING_SOURCE_ASSET);
    const run = fakeRun([]);
    assert.throws(
        () =>
            createRcsCorrespondingSourceArchive({
                repoRoot: mismatch.repoRoot,
                output: mismatchOutput,
                tag: TAG,
                commit: COMMIT,
                sourceDateEpoch: "1700000000",
                run: (command, args, options) => {
                    const result = run(command, args, options);
                    if (command === "go" && args[0] === "build")
                        fs.writeFileSync(args[args.indexOf("-o") + 1], "wrong");
                    return result;
                }
            }),
        /does not rebuild the tracked sidecar/
    );
});

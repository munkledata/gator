import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const {
    buildDeveloperIdMessagesHelperTransform,
    inspectCodeSignature,
    refreshNativeBinaryManifest,
    resolveSignId,
    signPackagedApp
} = require("../packages/server/scripts/adhoc-sign.js");
const {
    assertReviewedMessagesHelperInput,
    ignoreForProfile,
    sign: signScopedEntitlements,
    SIGNING_PROFILES
} = require("../packages/server/scripts/sign-scoped-entitlements.js");
const {
    MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM,
    proveMessagesHelperContentEquivalent,
    readStableRegularFileSnapshot
} = require("../packages/server/scripts/messages-helper-signing-proof.js");
const REVIEWED_MESSAGES_HELPER = fileURLToPath(
    new URL("../packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib", import.meta.url)
);
const MESSAGES_HELPER_SOURCE_SIZE = 601520;
const MESSAGES_HELPER_SOURCE_SHA256 = "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3";
const MESSAGES_HELPER_MANIFEST_PATH = "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib";
const temporaryRoots = [];

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createReviewedMessagesHelperApp(prefix = "gator-reviewed-helper-") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    temporaryRoots.push(root);
    const app = path.join(root, "Gator.app");
    const resources = path.join(app, "Contents/Resources/appResources");
    const helper = path.join(resources, "private-api/macos11/BlueBubblesHelper.dylib");
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.copyFileSync(REVIEWED_MESSAGES_HELPER, helper);
    fs.writeFileSync(
        path.join(resources, "native-binary-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            files: [
                {
                    path: MESSAGES_HELPER_MANIFEST_PATH,
                    size: MESSAGES_HELPER_SOURCE_SIZE,
                    sha256: MESSAGES_HELPER_SOURCE_SHA256,
                    packagingPolicy: { allowedTransforms: ["developer-id-resign-v1"] },
                    provenance: {
                        sourceBinarySize: MESSAGES_HELPER_SOURCE_SIZE,
                        sourceBinarySha256: MESSAGES_HELPER_SOURCE_SHA256
                    }
                }
            ]
        })
    );
    return { app, helper, resources, root };
}

test("an explicit ad-hoc identity never reads or unlocks the stable-signing keychain", () => {
    const forbidden = () => {
        throw new Error("stable-signing state must not be touched");
    };

    assert.equal(resolveSignId({ env: { GATOR_SIGN_ID: "-" }, readValue: forbidden, run: forbidden }), "-");
});

test("a blank signing override stays ad-hoc and never reads machine-local signing state", () => {
    const forbidden = () => {
        throw new Error("machine-local signing state must not be touched");
    };

    assert.equal(resolveSignId({ env: { GATOR_SIGN_ID: "  " }, readValue: forbidden, run: forbidden }), "-");
});

test("packaging refreshes the copied manifest after nested native signing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-packaged-manifest-"));
    temporaryRoots.push(root);
    const payload = path.join(root, "private-api/macos11/Helper.dylib");
    fs.mkdirSync(path.dirname(payload), { recursive: true });
    fs.writeFileSync(payload, "post-sign payload");
    fs.writeFileSync(
        path.join(root, "native-binary-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            files: [
                {
                    path: "packages/server/appResources/private-api/macos11/Helper.dylib",
                    size: 1,
                    sha256: "0".repeat(64),
                    provenance: {
                        status: "same-commit-source",
                        sourceBinarySha256: "a".repeat(64)
                    }
                }
            ]
        })
    );
    const fixedTemporaryCanary = path.join(root, "fixed-temporary-canary");
    fs.writeFileSync(fixedTemporaryCanary, "must-not-be-overwritten");
    fs.symlinkSync(fixedTemporaryCanary, path.join(root, "native-binary-manifest.json.tmp"));

    assert.equal(refreshNativeBinaryManifest(root), 1);
    const refreshed = JSON.parse(fs.readFileSync(path.join(root, "native-binary-manifest.json"), "utf8"));
    assert.equal(refreshed.files[0].size, fs.statSync(payload).size);
    assert.equal(refreshed.files[0].sha256, createHash("sha256").update(fs.readFileSync(payload)).digest("hex"));
    assert.equal(refreshed.files[0].provenance.sourceBinarySha256, "a".repeat(64));
    assert.equal(fs.readFileSync(fixedTemporaryCanary, "utf8"), "must-not-be-overwritten");
    assert.equal(fs.lstatSync(path.join(root, "native-binary-manifest.json.tmp")).isSymbolicLink(), true);
});

test("signature inspection selects the exact leaf certificate and captures protected metadata", () => {
    const certificate = Buffer.from("electron-builder-leaf-certificate");
    const entitlements = '<?xml version="1.0"?><plist><dict><key>allow-jit</key><true/></dict></plist>';
    const inspect = (command, args) => {
        assert.equal(command, "codesign");
        if (args.includes("--verify")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("--requirements")) {
            return {
                status: 0,
                stdout: 'designated => identifier "com.gator.server" and certificate leaf = H"ABCDEF"',
                stderr: "Executable=/tmp/Gator.app/Contents/MacOS/Gator"
            };
        }
        if (args.includes("--verbose=5")) {
            return { status: 0, stdout: "", stderr: "Internal requirements count=1 size=88" };
        }
        const prefix = args
            .find(arg => arg.startsWith("--extract-certificates="))
            .slice("--extract-certificates=".length);
        fs.writeFileSync(`${prefix}0`, certificate);
        return {
            status: 0,
            stdout: entitlements,
            stderr: [
                "Identifier=com.gator.server",
                "CodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=1+7 location=embedded",
                "Runtime Version=26.0.0",
                "Timestamp=Aug 5, 2026 at 12:00:00",
                "Authority=Developer ID Application: Example (EXAMPLETEAM)"
            ].join("\n")
        };
    };

    const signature = inspectCodeSignature("/tmp/Gator.app", { env: {}, inspect });

    assert.deepEqual(signature, {
        identity: createHash("sha1").update(certificate).digest("hex").toUpperCase(),
        identifier: "com.gator.server",
        signatureKind: "developer-id",
        teamIdentifier: null,
        flags: "0x10000(runtime)",
        hardenedRuntime: true,
        runtimeVersion: "26.0.0",
        entitlementsEmpty: false,
        entitlementsSha256: createHash("sha256").update(entitlements).digest("hex"),
        requirementsSha256: createHash("sha256")
            .update('designated => identifier "com.gator.server" and certificate leaf = H"ABCDEF"')
            .digest("hex"),
        internalRequirementsCount: 1,
        verification: "valid",
        secureTimestamp: true
    });
});

test("signature inspection rejects invalid and linker-signed Electron placeholders", () => {
    assert.throws(
        () =>
            inspectCodeSignature("/tmp/Gator.app", {
                env: {},
                inspect: () => ({
                    status: 1,
                    stdout: "",
                    stderr: "/tmp/Gator.app: a sealed resource is missing or invalid"
                })
            }),
        /existing app signature is invalid/
    );

    const inspect = (command, args) => {
        assert.equal(command, "codesign");
        if (args.includes("--verify")) return { status: 0, stdout: "", stderr: "" };
        return {
            status: 0,
            stdout: "",
            stderr: [
                "Signature=adhoc",
                "Identifier=com.gator.server",
                "CodeDirectory v=20400 size=100 flags=0x20002(adhoc,linker-signed) hashes=1+7 location=embedded"
            ].join("\n")
        };
    };

    assert.throws(() => inspectCodeSignature("/tmp/Gator.app", { env: {}, inspect }), /linker-signed placeholder/);
});

test("final signing hashes already-signed sidecars and preserves the outer and nested signing metadata", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-final-sign-order-"));
    temporaryRoots.push(root);
    const app = path.join(root, "Gator.app");
    const resources = path.join(app, "Contents/Resources/appResources");
    const sidecar = path.join(resources, "macos/daemons/gator-rcs/arm64/gator-rcs");
    const nestedModule = path.join(app, "Contents/Resources/app/node_modules/native/addon.node");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.mkdirSync(path.dirname(nestedModule), { recursive: true });
    fs.writeFileSync(sidecar, "electron-builder-signed-sidecar");
    fs.writeFileSync(nestedModule, "nested-signature-must-not-change");
    fs.writeFileSync(
        path.join(resources, "native-binary-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            files: [
                {
                    path: "packages/server/appResources/macos/daemons/gator-rcs/arm64/gator-rcs",
                    size: 1,
                    sha256: "0".repeat(64)
                }
            ]
        })
    );

    const calls = [];
    const run = (command, args) => {
        calls.push({ command, args: [...args] });
        return "";
    };
    const signature = {
        identity: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        identifier: "com.gator.server",
        flags: "0x10000(runtime)",
        runtimeVersion: "26.0.0",
        entitlementsSha256: "entitlements-fingerprint",
        requirementsSha256: "requirement-fingerprint",
        internalRequirementsCount: 1,
        secureTimestamp: true
    };

    signPackagedApp(app, {
        signature,
        env: {},
        run,
        inspectSignature: () => ({ ...signature })
    });

    const manifest = JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8"));
    const bytes = fs.readFileSync(sidecar);
    assert.equal(manifest.files[0].size, bytes.length);
    assert.equal(manifest.files[0].sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(fs.readFileSync(nestedModule, "utf8"), "nested-signature-must-not-change");
    assert.deepEqual(
        calls.map(call => call.args),
        [
            [
                "--force",
                "--sign",
                signature.identity,
                "--preserve-metadata=identifier,entitlements,requirements,flags,runtime",
                "--timestamp",
                app
            ],
            ["--verify", "--deep", "--strict", "--verbose=2", app]
        ]
    );
    assert.equal(
        calls.some(call => call.args.includes("--sign") && call.args.includes("--deep")),
        false
    );
});

test("afterSign records a complete Developer-ID Messages helper transform before outer resealing", () => {
    const { app, helper, resources } = createReviewedMessagesHelperApp("gator-developer-id-helper-");
    const certificateSha1 = "A".repeat(40);
    const outerSignature = {
        identity: certificateSha1,
        identifier: "com.gator.server",
        signatureKind: "developer-id",
        teamIdentifier: "ABCDE12345",
        flags: "0x10000(runtime)",
        hardenedRuntime: true,
        runtimeVersion: "26.0.0",
        entitlementsEmpty: false,
        entitlementsSha256: "outer-entitlements",
        requirementsSha256: "outer-requirements",
        internalRequirementsCount: 1,
        verification: "valid",
        secureTimestamp: true
    };
    const helperSignature = {
        ...outerSignature,
        identifier: "BlueBubblesHelper",
        entitlementsEmpty: true,
        entitlementsSha256: "empty-entitlements",
        requirementsSha256: "helper-requirements"
    };
    const inspectSignature = target => {
        if (target === app) return outerSignature;
        assert.notEqual(target, helper, "the live packaged path must not be used for signature inspection");
        assert.deepEqual(fs.readFileSync(target), fs.readFileSync(helper));
        return helperSignature;
    };
    const calls = [];
    let transformPresentBeforeOuterReseal = false;

    signPackagedApp(app, {
        signature: outerSignature,
        env: {
            GATOR_SIGNING_PROFILE: "developer-id",
            GATOR_SIGN_ID: certificateSha1,
            APPLE_TEAM_ID: "ABCDE12345"
        },
        run: (command, args) => {
            calls.push({ command, args: [...args] });
            if (command === "codesign" && args.includes("--force") && args.at(-1) === app) {
                const beforeReseal = JSON.parse(
                    fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8")
                );
                transformPresentBeforeOuterReseal =
                    beforeReseal.files[0].packagingTransform?.contentProof?.algorithm ===
                    MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM;
            }
            return "";
        },
        inspectSignature
    });

    const manifest = JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8"));
    const entry = manifest.files[0];
    assert.deepEqual(entry.packagingTransform, {
        kind: "developer-id-resign-v1",
        sourceBinarySize: 601520,
        sourceBinarySha256: "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3",
        finalBinarySize: fs.statSync(helper).size,
        finalBinarySha256: createHash("sha256").update(fs.readFileSync(helper)).digest("hex"),
        contentProof: {
            algorithm: "codesign-adhoc-resign-v1",
            sourceCanonicalSize: 601520,
            sourceCanonicalSha256: "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3",
            finalCanonicalSize: 601520,
            finalCanonicalSha256: "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3"
        },
        signature: {
            kind: "developer-id",
            identifier: "BlueBubblesHelper",
            teamIdentifier: "ABCDE12345",
            certificateSha1,
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: true
        },
        outerSignature: {
            kind: "developer-id",
            identifier: "com.gator.server",
            teamIdentifier: "ABCDE12345",
            certificateSha1,
            hardenedRuntime: true,
            verification: "valid",
            secureTimestamp: true
        }
    });
    assert.equal(
        calls.some(call => call.args.includes("--timestamp")),
        true
    );
    assert.equal(transformPresentBeforeOuterReseal, true);
    assert.deepEqual(
        calls.filter(call => call.command === "/usr/bin/codesign").map(call => call.args.slice(0, -1)),
        [
            ["--force", "--sign", "-", "--identifier", "BlueBubblesHelper", "--options", "runtime", "--timestamp=none"],
            ["--force", "--sign", "-", "--identifier", "BlueBubblesHelper", "--options", "runtime", "--timestamp=none"]
        ]
    );

    assert.throws(
        () =>
            buildDeveloperIdMessagesHelperTransform(app, outerSignature, {
                env: { GATOR_SIGN_ID: certificateSha1, APPLE_TEAM_ID: "ABCDE12345" },
                inspectSignature: () => ({ ...helperSignature, entitlementsEmpty: false }),
                run: () => ""
            }),
        /does not have the approved Developer-ID signature/
    );
});

test("final signing fails closed if hardened-runtime, entitlements, or requirements change", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-final-sign-metadata-"));
    temporaryRoots.push(root);
    const app = path.join(root, "Gator.app");
    const resources = path.join(app, "Contents/Resources/appResources");
    const sidecar = path.join(resources, "private-api/macos11/Helper.dylib");
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(sidecar, "signed-payload");
    fs.writeFileSync(
        path.join(resources, "native-binary-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            files: [
                {
                    path: "packages/server/appResources/private-api/macos11/Helper.dylib",
                    size: 1,
                    sha256: "0".repeat(64)
                }
            ]
        })
    );
    const signature = {
        identity: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        identifier: "com.gator.server",
        flags: "0x10000(runtime)",
        runtimeVersion: "26.0.0",
        entitlementsSha256: "expected-entitlements",
        requirementsSha256: "expected-requirement",
        internalRequirementsCount: 1,
        secureTimestamp: true
    };

    assert.throws(
        () =>
            signPackagedApp(app, {
                signature,
                env: {},
                run: () => "",
                inspectSignature: () => ({
                    ...signature,
                    flags: "0x0(none)",
                    entitlementsSha256: "stripped-entitlements"
                })
            }),
        /protected signature metadata: flags/
    );

    assert.throws(
        () =>
            signPackagedApp(app, {
                signature,
                env: {},
                run: () => "",
                inspectSignature: () => ({
                    ...signature,
                    requirementsSha256: "changed-requirement"
                })
            }),
        /protected signature metadata: requirementsSha256/
    );
});

test("Electron Builder owns the full identity-aware signing stage", () => {
    const source = readFileSync(
        new URL("../packages/server/scripts/electron-builder-config.js", import.meta.url),
        "utf8"
    );

    assert.match(source, /const \{ resolveSignId \} = require\("\.\/adhoc-sign"\)/);
    assert.match(source, /const signingIdentity = resolveSignId\(\)/);
    assert.match(source, /"identity": signingIdentity/);
    assert.match(source, /"forceCodeSigning": productionSigning/);
    assert.match(source, /"hardenedRuntime": true/);
    assert.match(source, /"entitlements": "\.\/scripts\/entitlements\.mac\.plist"/);
    assert.match(source, /"entitlementsInherit": "\.\/scripts\/entitlements\.mac\.none\.plist"/);
    for (const fuse of [
        "runAsNode",
        "enableNodeOptionsEnvironmentVariable",
        "enableNodeCliInspectArguments",
        "grantFileProtocolExtraPrivileges"
    ]) {
        assert.match(source, new RegExp(`"${fuse}": false`));
    }

    const serverPackage = JSON.parse(readFileSync(new URL("../packages/server/package.json", import.meta.url), "utf8"));
    assert.equal(serverPackage.devDependencies.electron, "42.11.10");
    assert.equal(serverPackage.dependencies["better-sqlite3"], "13.0.3");
    assert.match(source, /"electronVersion": "42\.11\.10"/);
    assert.match(source, /"minimumSystemVersion": "15\.0"/);
    assert.match(source, /"arch": \[\s*"arm64"\s*\]/);
    assert.doesNotMatch(source, /"arch": \[\s*"(?:x64|universal)"\s*\]/);
    assert.match(source, /"npmRebuild": false/);
});

test("Developer-ID signing refuses source drift before re-signing the Messages helper", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-helper-presign-"));
    temporaryRoots.push(root);
    const app = path.join(root, "Gator.app");
    const resources = path.join(app, "Contents/Resources/appResources");
    const helper = path.join(resources, "private-api/macos11/BlueBubblesHelper.dylib");
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.copyFileSync(REVIEWED_MESSAGES_HELPER, helper);
    fs.writeFileSync(
        path.join(resources, "native-binary-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            files: [
                {
                    path: "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib",
                    size: 601520,
                    sha256: "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3",
                    packagingPolicy: { allowedTransforms: ["developer-id-resign-v1"] },
                    provenance: {
                        sourceBinarySize: 601520,
                        sourceBinarySha256: "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3"
                    }
                }
            ]
        })
    );

    assert.doesNotThrow(() => assertReviewedMessagesHelperInput(app));
    const changed = fs.readFileSync(helper);
    changed[0] ^= 0xff;
    fs.writeFileSync(helper, changed);
    assert.throws(
        () => assertReviewedMessagesHelperInput(app),
        /developer-id signing refused an unreviewed Messages helper input/
    );
});

test("Developer-ID signing holds the exact reviewed helper bytes across the signing await", async () => {
    const { app, helper } = createReviewedMessagesHelperApp("gator-helper-sign-race-");
    let signCalls = 0;

    await assert.rejects(
        signScopedEntitlements({ app, identity: "Developer ID Application: Example" }, undefined, {
            env: { GATOR_SIGNING_PROFILE: "developer-id" },
            signApp: async () => {
                signCalls += 1;
                const replacement = fs.readFileSync(helper);
                replacement[16 * 1024] ^= 0xff;
                fs.writeFileSync(helper, replacement);
            },
            run: () => ""
        }),
        /not canonically equivalent/
    );
    assert.equal(signCalls, 1);
});

test("scoped-entitlement custom-sign ignores inherited MacPackager signApp", async () => {
    let packagerSignCalls = 0;
    let testSignCalls = 0;
    const fakePackager = Object.create({
        signApp() {
            packagerSignCalls += 1;
            throw new Error("MacPackager signApp must not be used as a test override");
        }
    });

    await signScopedEntitlements({ app: path.join(os.tmpdir(), "Gator.app"), identity: "-" }, fakePackager, {
        env: { GATOR_SIGNING_PROFILE: "local-compatible" },
        signApp: async () => {
            testSignCalls += 1;
        }
    });

    assert.equal(packagerSignCalls, 0);
    assert.equal(testSignCalls, 1);
});

test("stable helper snapshots reject linked paths, hardlinks, and same-size rewrites", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-helper-snapshot-"));
    temporaryRoots.push(root);
    const realDirectory = path.join(root, "real");
    const original = path.join(realDirectory, "original.dylib");
    fs.mkdirSync(realDirectory);
    fs.writeFileSync(original, "AAAA");

    fs.symlinkSync("real", path.join(root, "linked-directory"));
    assert.throws(
        () =>
            readStableRegularFileSnapshot(root, "linked-directory/original.dylib", {
                description: "ancestor-link fixture",
                maxBytes: 16
            }),
        /symbolic links are not allowed/
    );

    fs.symlinkSync("original.dylib", path.join(realDirectory, "linked-leaf.dylib"));
    assert.throws(
        () =>
            readStableRegularFileSnapshot(root, "real/linked-leaf.dylib", {
                description: "leaf-link fixture",
                maxBytes: 16
            }),
        /symbolic links are not allowed/
    );

    fs.linkSync(original, path.join(realDirectory, "hardlink.dylib"));
    assert.throws(
        () =>
            readStableRegularFileSnapshot(root, "real/original.dylib", {
                description: "hardlink fixture",
                maxBytes: 16
            }),
        /single-link regular file/
    );
    fs.unlinkSync(path.join(realDirectory, "hardlink.dylib"));

    assert.throws(
        () =>
            readStableRegularFileSnapshot(root, "real/original.dylib", {
                description: "same-size rewrite fixture",
                maxBytes: 16,
                afterFirstRead: ({ absolute }) => fs.writeFileSync(absolute, "BBBB")
            }),
        /changed while it was being read/
    );
});

test("manifest sealing rejects a mixed source-to-final canonical proof", () => {
    const { helper, resources } = createReviewedMessagesHelperApp("gator-helper-mixed-proof-");
    assert.throws(
        () =>
            refreshNativeBinaryManifest(resources, {
                messagesHelperTransform: {
                    kind: "developer-id-resign-v1",
                    sourceBinarySize: MESSAGES_HELPER_SOURCE_SIZE,
                    sourceBinarySha256: MESSAGES_HELPER_SOURCE_SHA256,
                    finalBinarySize: fs.statSync(helper).size,
                    finalBinarySha256: createHash("sha256").update(fs.readFileSync(helper)).digest("hex"),
                    contentProof: {
                        algorithm: MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM,
                        sourceCanonicalSize: MESSAGES_HELPER_SOURCE_SIZE,
                        sourceCanonicalSha256: "a".repeat(64),
                        finalCanonicalSize: MESSAGES_HELPER_SOURCE_SIZE,
                        finalCanonicalSha256: "b".repeat(64)
                    }
                }
            }),
        /Messages helper content proof is invalid/
    );
});

test("afterSign rejects helper substitution after the transform is written", () => {
    const { app, helper } = createReviewedMessagesHelperApp("gator-helper-post-seal-substitution-");
    const certificateSha1 = "A".repeat(40);
    const outerSignature = {
        identity: certificateSha1,
        identifier: "com.gator.server",
        signatureKind: "developer-id",
        teamIdentifier: "ABCDE12345",
        flags: "0x10000(runtime)",
        hardenedRuntime: true,
        runtimeVersion: "26.0.0",
        entitlementsEmpty: false,
        entitlementsSha256: "outer-entitlements",
        requirementsSha256: "outer-requirements",
        internalRequirementsCount: 1,
        verification: "valid",
        secureTimestamp: true
    };
    const helperSignature = {
        ...outerSignature,
        identifier: "BlueBubblesHelper",
        entitlementsEmpty: true,
        entitlementsSha256: "empty-entitlements",
        requirementsSha256: "helper-requirements"
    };
    let substituted = false;

    assert.throws(
        () =>
            signPackagedApp(app, {
                signature: outerSignature,
                env: {
                    GATOR_SIGNING_PROFILE: "developer-id",
                    GATOR_SIGN_ID: certificateSha1,
                    APPLE_TEAM_ID: "ABCDE12345"
                },
                run: (command, args) => {
                    if (command === "codesign" && args.includes("--force") && args.at(-1) === app) {
                        const replacement = fs.readFileSync(helper);
                        replacement[16 * 1024] ^= 0xff;
                        fs.writeFileSync(helper, replacement);
                        substituted = true;
                    }
                    return "";
                },
                inspectSignature: target => (target === app ? outerSignature : helperSignature)
            }),
        /Messages helper changed after its source-to-final proof/
    );
    assert.equal(substituted, true);
});

test("local packaging preserves only the reviewed Messages helper signature", () => {
    const app = path.join(os.tmpdir(), "Gator.app");
    const helper = path.join(app, "Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib");
    const existingPattern = /existing-pattern/u;
    const existingPredicate = filePath => filePath.endsWith("existing-helper.dylib");
    const existingRules = [existingPattern, existingPredicate];

    const localRule = ignoreForProfile(app, existingRules, SIGNING_PROFILES.localCompatible);
    assert.equal(typeof localRule, "function");
    assert.equal(existingRules.length, 2);
    assert.equal(localRule(helper), true);
    assert.equal(localRule(path.join(app, "Contents", "existing-pattern")), true);
    assert.equal(localRule(path.join(app, "Contents", "existing-helper.dylib")), true);
    assert.equal(localRule(`${helper}.backup`), false);
    assert.equal(
        localRule(path.join(app, "Contents/Resources/appResources/private-api/macos11/UnreviewedHelper.dylib")),
        false
    );
    assert.equal(
        localRule(path.join(app, "Contents/Resources/appResources/private-api/macos12/BlueBubblesHelper.dylib")),
        false
    );
    assert.equal(
        localRule(
            path.join(
                path.dirname(app),
                "Other.app/Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib"
            )
        ),
        false
    );

    assert.equal(typeof ignoreForProfile(app, undefined, SIGNING_PROFILES.localCompatible), "function");
    assert.equal(
        ignoreForProfile(
            app,
            existingPredicate,
            SIGNING_PROFILES.localCompatible
        )(path.join(app, "Contents", "existing-helper.dylib")),
        true
    );
    assert.equal(ignoreForProfile(app, existingRules, SIGNING_PROFILES.developerId), existingRules);
    assert.equal(ignoreForProfile(app, undefined, SIGNING_PROFILES.developerId), undefined);
});

test("Electron Builder copies only the admitted Messages helper from the excluded Private API tree", () => {
    const previousProfile = process.env.GATOR_SIGNING_PROFILE;
    const previousSignId = process.env.GATOR_SIGN_ID;
    process.env.GATOR_SIGNING_PROFILE = "local-compatible";
    process.env.GATOR_SIGN_ID = "-";
    let config;
    try {
        config = require("../packages/server/scripts/electron-builder-config.js");
    } finally {
        if (previousProfile === undefined) delete process.env.GATOR_SIGNING_PROFILE;
        else process.env.GATOR_SIGNING_PROFILE = previousProfile;
        if (previousSignId === undefined) delete process.env.GATOR_SIGN_ID;
        else process.env.GATOR_SIGN_ID = previousSignId;
    }

    const broadCopies = config.extraResources.filter(entry => entry.from === "appResources");
    assert.deepEqual(broadCopies, [
        {
            from: "appResources",
            to: "appResources",
            filter: ["**/*", "!private-api", "!private-api/**"]
        }
    ]);
    assert.deepEqual(
        config.extraResources.filter(entry => entry.from.startsWith("appResources/private-api")),
        [
            {
                from: "appResources/private-api/macos11/BlueBubblesHelper.dylib",
                to: "appResources/private-api/macos11/BlueBubblesHelper.dylib"
            }
        ]
    );
});

test("ARM64 package preparation follows better-sqlite3 13 platform prebuilds instead of stale ABI swaps", () => {
    const ensureSource = readFileSync(new URL("./ensure-node-sqlite3.mjs", import.meta.url), "utf8");
    assert.match(ensureSource, /path\.join\(pkgDir, "prebuilds",/);
    assert.match(ensureSource, /lstatSync\(binaryPath\)/);
    assert.doesNotMatch(ensureSource, /build["'],\s*["']Release|abi-cache|copyFileSync|execSync/);

    const serverPackage = JSON.parse(readFileSync(new URL("../packages/server/package.json", import.meta.url), "utf8"));
    assert.equal(
        serverPackage.scripts.rebuild,
        "ZERO_AR_DATE=1 LDFLAGS='-Wl,-S' electron-rebuild --force --platform darwin --arch arm64 --only node-mac-contacts,node-mac-permissions"
    );
    const daemonPackage = JSON.parse(readFileSync(new URL("../packages/bbd/package.json", import.meta.url), "utf8"));
    assert.equal(daemonPackage.dependencies["better-sqlite3"], "13.0.3");
});

test(
    "real macOS canonical signing proves signature-only equality and rejects a code mutation",
    { skip: process.platform !== "darwin" },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-real-helper-content-proof-"));
        temporaryRoots.push(root);
        const differentlySignedHelper = path.join(root, "BlueBubblesHelper.dylib");
        fs.copyFileSync(REVIEWED_MESSAGES_HELPER, differentlySignedHelper);
        fs.chmodSync(differentlySignedHelper, 0o700);
        execFileSync(
            "/usr/bin/codesign",
            [
                "--force",
                "--sign",
                "-",
                "--identifier",
                "BlueBubblesHelper",
                "--options",
                "runtime",
                "--timestamp=none",
                differentlySignedHelper
            ],
            { stdio: "pipe" }
        );

        const sourceBytes = fs.readFileSync(REVIEWED_MESSAGES_HELPER);
        const differentlySignedBytes = fs.readFileSync(differentlySignedHelper);
        const proof = proveMessagesHelperContentEquivalent(sourceBytes, differentlySignedBytes);
        assert.equal(proof.algorithm, MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM);
        assert.equal(proof.sourceCanonicalSize, proof.finalCanonicalSize);
        assert.equal(proof.sourceCanonicalSha256, proof.finalCanonicalSha256);

        const codeMutation = Buffer.from(differentlySignedBytes);
        codeMutation[16 * 1024] ^= 0xff;
        assert.throws(
            () => proveMessagesHelperContentEquivalent(sourceBytes, codeMutation),
            /not canonically equivalent/
        );
    }
);

test(
    "macOS resealing preserves real hardened-runtime, entitlement, identity, and nested signatures",
    {
        skip: process.platform !== "darwin"
    },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-real-codesign-"));
        temporaryRoots.push(root);
        const app = path.join(root, "Gator.app");
        const appContents = path.join(app, "Contents");
        const appExecutable = path.join(appContents, "MacOS/Gator");
        const helper = path.join(appContents, "Frameworks/Gator Helper.app");
        const helperContents = path.join(helper, "Contents");
        const helperExecutable = path.join(helperContents, "MacOS/Gator Helper");
        const resources = path.join(appContents, "Resources/appResources");
        const payload = path.join(resources, "private-api/macos11/Helper.dylib");
        const entitlements = path.join(root, "entitlements.plist");

        fs.mkdirSync(path.dirname(appExecutable), { recursive: true });
        fs.mkdirSync(path.dirname(helperExecutable), { recursive: true });
        fs.mkdirSync(path.dirname(payload), { recursive: true });
        fs.copyFileSync("/usr/bin/true", appExecutable);
        fs.copyFileSync("/usr/bin/true", helperExecutable);
        fs.chmodSync(appExecutable, 0o755);
        fs.chmodSync(helperExecutable, 0o755);
        fs.writeFileSync(path.join(appContents, "Info.plist"), plistFor("com.gator.server", "Gator"));
        fs.writeFileSync(path.join(helperContents, "Info.plist"), plistFor("com.gator.server.helper", "Gator Helper"));
        fs.writeFileSync(
            entitlements,
            [
                '<?xml version="1.0" encoding="UTF-8"?>',
                '<plist version="1.0"><dict>',
                "<key>com.apple.security.cs.allow-jit</key><true/>",
                "<key>com.apple.security.cs.disable-library-validation</key><true/>",
                "</dict></plist>"
            ].join("")
        );
        fs.writeFileSync(payload, "already-finalized-native-payload");
        fs.writeFileSync(
            path.join(resources, "native-binary-manifest.json"),
            JSON.stringify({
                schemaVersion: 1,
                files: [
                    {
                        path: "packages/server/appResources/private-api/macos11/Helper.dylib",
                        size: 1,
                        sha256: "0".repeat(64)
                    }
                ]
            })
        );

        const sign = target =>
            execFileSync(
                "codesign",
                [
                    "--force",
                    "--sign",
                    "-",
                    "--options",
                    "runtime",
                    "--entitlements",
                    entitlements,
                    "--timestamp=none",
                    target
                ],
                { stdio: "pipe" }
            );
        sign(helper);
        sign(app);

        const beforeApp = inspectCodeSignature(app);
        const beforeHelper = inspectCodeSignature(helper);
        signPackagedApp(app);
        const afterApp = inspectCodeSignature(app);
        const afterHelper = inspectCodeSignature(helper);

        // An ad-hoc signature has no internal requirement blob; its derived `cdhash` requirement
        // legitimately changes when the outer resource seal changes. Every other protected field and
        // the zero internal-requirement count must remain identical.
        assert.deepEqual({ ...afterApp, requirementsSha256: beforeApp.requirementsSha256 }, beforeApp);
        assert.equal(beforeApp.internalRequirementsCount, 0);
        assert.equal(afterApp.internalRequirementsCount, 0);
        assert.deepEqual(afterHelper, beforeHelper);
        assert.match(afterApp.flags, /runtime/);
        execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" });
    }
);

function plistFor(identifier, executable) {
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        `<key>CFBundleIdentifier</key><string>${identifier}</string>`,
        `<key>CFBundleExecutable</key><string>${executable}</string>`,
        "<key>CFBundlePackageType</key><string>APPL</string>",
        "</dict></plist>"
    ].join("");
}

test("packaging refuses an appResources manifest path that escapes its signed root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-packaged-manifest-"));
    temporaryRoots.push(root);
    fs.writeFileSync(
        path.join(root, "native-binary-manifest.json"),
        JSON.stringify({
            schemaVersion: 1,
            files: [
                {
                    path: "packages/server/appResources/../outside",
                    size: 1,
                    sha256: "0".repeat(64)
                }
            ]
        })
    );
    assert.throws(() => refreshNativeBinaryManifest(root), /unsafe or duplicate path/);
});

test("package smoke uses the reviewed non-publishing Electron Builder stage exactly", () => {
    const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const command = rootPackage.scripts["package:smoke"];
    const packageStage =
        "(cd packages/server && " +
        "CSC_IDENTITY_AUTO_DISCOVERY=false GATOR_SIGN_ID=- " +
        "../../node_modules/.bin/electron-builder build --dir --mac --arm64 --publish never " +
        "--config ./scripts/electron-builder-config.js)";
    const expected = [
        "npm run build-ui",
        "npm run build-bbd",
        "npm run -w @bluebubbles/server rebuild",
        "npm run -w @bluebubbles/server build",
        packageStage,
        "node scripts/verify-packaged-app.mjs packages/server/releases"
    ].join(" && ");

    // This exact snapshot is deliberate: echoing the safe tokens before a different publishing
    // command must not satisfy the guard, and the verification stage must remain last.
    assert.equal(command, expected);
    assert.doesNotMatch(command, /--(?:x64|universal)|electron-builder-config\.x64/);
});

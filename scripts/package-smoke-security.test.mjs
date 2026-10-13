import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const {
    buildDeveloperIdMessagesHelperTransform,
    buildLocalAdhocMessagesHelperTransform,
    inspectCodeSignature,
    notarizeProductionApp,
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
    readStableRegularFileSnapshot,
    signMessagesHelperAdhoc
} = require("../packages/server/scripts/messages-helper-signing-proof.js");
const REVIEWED_MESSAGES_HELPER = fileURLToPath(
    new URL("../packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib", import.meta.url)
);
const MESSAGES_HELPER_SOURCE_SIZE = 601520;
const MESSAGES_HELPER_SOURCE_SHA256 = "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3";
const MESSAGES_HELPER_MANIFEST_PATH = "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_PACKAGED_PATH = "Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib";
// A made-up certificate SHA-1 in the exact form GATOR_SIGN_ID must take: 40 capital hex digits.
// Every test of the local-apple-development profile uses fake signing functions, so this value
// never reaches osx-sign, codesign or a keychain.
const EXAMPLE_CERTIFICATE_SHA1 = "0123456789ABCDEF0123456789ABCDEF01234567";
const APPLE_DEVELOPMENT_ENV = Object.freeze({
    GATOR_SIGNING_PROFILE: "local-apple-development",
    GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1
});
// The one canonical ad-hoc command for the Messages helper, without its final file argument.
const CANONICAL_HELPER_ADHOC_ARGS = [
    "--force",
    "--sign",
    "-",
    "--identifier",
    "BlueBubblesHelper",
    "--options",
    "runtime",
    "--timestamp=none"
];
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
                    packagingPolicy: { allowedTransforms: ["developer-id-resign-v1", "local-adhoc-resign-v1"] },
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

function localSignature(identifier = "com.gator.server") {
    return {
        identity: "-",
        identifier,
        signatureKind: "adhoc",
        teamIdentifier: "not set",
        flags: "0x10002(adhoc,runtime)",
        hardenedRuntime: true,
        runtimeVersion: "26.0.0",
        entitlementsEmpty: identifier === "BlueBubblesHelper",
        entitlementsSha256: "entitlements",
        requirementsSha256: "requirements",
        internalRequirementsCount: 0,
        verification: "valid",
        secureTimestamp: false
    };
}

test("local helper transform records only reviewed ad-hoc signing evidence", () => {
    const { app } = createReviewedMessagesHelperApp();
    const transform = buildLocalAdhocMessagesHelperTransform(app, localSignature(), {
        env: { GATOR_SIGNING_PROFILE: "local-compatible" },
        inspectSignature: () => localSignature("BlueBubblesHelper"),
        run: () => ""
    });
    assert.deepEqual(transform, {
        kind: "local-adhoc-resign-v1",
        sourceBinarySize: MESSAGES_HELPER_SOURCE_SIZE,
        sourceBinarySha256: MESSAGES_HELPER_SOURCE_SHA256,
        finalBinarySize: MESSAGES_HELPER_SOURCE_SIZE,
        finalBinarySha256: MESSAGES_HELPER_SOURCE_SHA256,
        contentProof: {
            algorithm: MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM,
            sourceCanonicalSize: MESSAGES_HELPER_SOURCE_SIZE,
            sourceCanonicalSha256: MESSAGES_HELPER_SOURCE_SHA256,
            finalCanonicalSize: MESSAGES_HELPER_SOURCE_SIZE,
            finalCanonicalSha256: MESSAGES_HELPER_SOURCE_SHA256
        },
        signature: {
            kind: "adhoc",
            identifier: "BlueBubblesHelper",
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: false
        },
        outerSignature: {
            kind: "adhoc",
            identifier: "com.gator.server",
            hardenedRuntime: true,
            verification: "valid",
            secureTimestamp: false
        }
    });
    for (const profile of [undefined, "", "  "]) {
        assert.deepEqual(
            buildLocalAdhocMessagesHelperTransform(app, localSignature(), {
                env: { GATOR_SIGNING_PROFILE: profile },
                inspectSignature: () => localSignature("BlueBubblesHelper"),
                run: () => ""
            }),
            transform,
            "default and blank profiles remain local-compatible"
        );
    }
});

test("local helper transform rejects mixed profiles and unexpected signing privileges", () => {
    const { app } = createReviewedMessagesHelperApp();
    for (const profile of ["developer-id", "unreviewed"]) {
        assert.throws(
            () =>
                buildLocalAdhocMessagesHelperTransform(app, localSignature(), {
                    env: { GATOR_SIGNING_PROFILE: profile },
                    run: () => ""
                }),
            /local-compatible profile/
        );
    }
    const invalid = [
        { identity: "A".repeat(40) },
        { signatureKind: "apple-development" },
        { teamIdentifier: "ABCDE12345" },
        { hardenedRuntime: false },
        { flags: "0x11002(adhoc,restrict,runtime)" },
        { verification: "invalid" },
        { secureTimestamp: true },
        { identifier: "wrong" }
    ];
    for (const change of invalid) {
        assert.throws(
            () =>
                buildLocalAdhocMessagesHelperTransform(
                    app,
                    { ...localSignature(), ...change },
                    {
                        env: { GATOR_SIGNING_PROFILE: "local-compatible" },
                        run: () => ""
                    }
                ),
            /approved ad-hoc outer signature/
        );
    }
    for (const change of [...invalid, { entitlementsEmpty: false }]) {
        assert.throws(
            () =>
                buildLocalAdhocMessagesHelperTransform(app, localSignature(), {
                    env: { GATOR_SIGNING_PROFILE: "local-compatible" },
                    inspectSignature: () => ({ ...localSignature("BlueBubblesHelper"), ...change }),
                    run: () => ""
                }),
            /approved ad-hoc signature/
        );
    }
});

// The outer app as inspectCodeSignature reports it after a local-apple-development build.
function appleDevelopmentSignature(changes = {}) {
    return {
        identity: EXAMPLE_CERTIFICATE_SHA1,
        identifier: "com.gator.server",
        signatureKind: "apple-development",
        teamIdentifier: "L7FS2LN3TW",
        flags: "0x10000(runtime)",
        hardenedRuntime: true,
        runtimeVersion: "26.0.0",
        entitlementsEmpty: false,
        entitlementsSha256: "outer-entitlements",
        requirementsSha256: "outer-requirements",
        internalRequirementsCount: 1,
        verification: "valid",
        secureTimestamp: true,
        ...changes
    };
}

const APPLE_DEVELOPMENT_OUTER_RECORD = Object.freeze({
    kind: "apple-development",
    identifier: "com.gator.server",
    teamIdentifier: "L7FS2LN3TW",
    certificateSha1: EXAMPLE_CERTIFICATE_SHA1,
    hardenedRuntime: true,
    verification: "valid",
    secureTimestamp: true
});

test("local-apple-development records the Apple Development outer app around the ad-hoc helper", () => {
    const { app } = createReviewedMessagesHelperApp();
    const transform = buildLocalAdhocMessagesHelperTransform(app, appleDevelopmentSignature(), {
        env: APPLE_DEVELOPMENT_ENV,
        inspectSignature: () => localSignature("BlueBubblesHelper"),
        run: () => ""
    });
    assert.deepEqual(transform, {
        kind: "local-adhoc-resign-v1",
        sourceBinarySize: MESSAGES_HELPER_SOURCE_SIZE,
        sourceBinarySha256: MESSAGES_HELPER_SOURCE_SHA256,
        finalBinarySize: MESSAGES_HELPER_SOURCE_SIZE,
        finalBinarySha256: MESSAGES_HELPER_SOURCE_SHA256,
        contentProof: {
            algorithm: MESSAGES_HELPER_CONTENT_PROOF_ALGORITHM,
            sourceCanonicalSize: MESSAGES_HELPER_SOURCE_SIZE,
            sourceCanonicalSha256: MESSAGES_HELPER_SOURCE_SHA256,
            finalCanonicalSize: MESSAGES_HELPER_SOURCE_SIZE,
            finalCanonicalSha256: MESSAGES_HELPER_SOURCE_SHA256
        },
        signature: {
            kind: "adhoc",
            identifier: "BlueBubblesHelper",
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: false
        },
        outerSignature: { ...APPLE_DEVELOPMENT_OUTER_RECORD }
    });
    assert.throws(
        () =>
            buildLocalAdhocMessagesHelperTransform(app, appleDevelopmentSignature(), {
                env: { GATOR_SIGNING_PROFILE: "local-compatible" },
                inspectSignature: () => localSignature("BlueBubblesHelper"),
                run: () => ""
            }),
        /approved ad-hoc outer signature/,
        "the ad-hoc profile still refuses an Apple Development outer app"
    );
});

test("local-apple-development refuses any other outer app and a certificate-signed or entitled helper", () => {
    const { app } = createReviewedMessagesHelperApp();
    const build = (outer, { env = APPLE_DEVELOPMENT_ENV, helper = localSignature("BlueBubblesHelper") } = {}) =>
        buildLocalAdhocMessagesHelperTransform(app, outer, { env, inspectSignature: () => helper, run: () => "" });
    const lowerCase = EXAMPLE_CERTIFICATE_SHA1.toLowerCase();
    for (const [label, outer, env] of [
        ["ad-hoc outer", localSignature()],
        ["Developer ID outer", appleDevelopmentSignature({ signatureKind: "developer-id" })],
        ["another certificate", appleDevelopmentSignature({ identity: "F".repeat(40) })],
        ["another team", appleDevelopmentSignature({ teamIdentifier: "ABCDE12345" })],
        ["no secure timestamp", appleDevelopmentSignature({ secureTimestamp: false })],
        ["another identifier", appleDevelopmentSignature({ identifier: "com.example.other" })],
        ["ad-hoc flags", appleDevelopmentSignature({ flags: "0x10002(adhoc,runtime)" })],
        ["an extra flag", appleDevelopmentSignature({ flags: "0x12000(library-validation,runtime)" })],
        ["no hardened runtime", appleDevelopmentSignature({ hardenedRuntime: false })],
        ["invalid signature", appleDevelopmentSignature({ verification: "invalid" })],
        [
            "space around GATOR_SIGN_ID",
            appleDevelopmentSignature(),
            { ...APPLE_DEVELOPMENT_ENV, GATOR_SIGN_ID: `${EXAMPLE_CERTIFICATE_SHA1} ` }
        ],
        [
            "lower case on both sides",
            appleDevelopmentSignature({ identity: lowerCase }),
            { ...APPLE_DEVELOPMENT_ENV, GATOR_SIGN_ID: lowerCase }
        ],
        [
            "no identity and no GATOR_SIGN_ID",
            appleDevelopmentSignature({ identity: undefined }),
            { GATOR_SIGNING_PROFILE: "local-apple-development" }
        ]
    ]) {
        assert.throws(
            () => build(outer, { env }),
            /local helper sealing requires the approved Apple Development outer signature/,
            label
        );
    }
    for (const [label, helper] of [
        [
            "certificate-signed helper",
            appleDevelopmentSignature({ identifier: "BlueBubblesHelper", entitlementsEmpty: true })
        ],
        ["helper with entitlements", { ...localSignature("BlueBubblesHelper"), entitlementsEmpty: false }]
    ]) {
        assert.throws(
            () => build(appleDevelopmentSignature(), { helper }),
            /local Messages helper does not have the approved ad-hoc signature/,
            label
        );
    }
});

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

test("signature inspection rejects certificate evidence attached to an ad-hoc signature", () => {
    for (const evidence of ["authority", "certificate"]) {
        assert.throws(
            () =>
                inspectCodeSignature("/tmp/Gator.app", {
                    env: {},
                    inspect: (_command, args) => {
                        if (args.includes("--verify")) return { status: 0, stdout: "", stderr: "" };
                        if (evidence === "certificate") {
                            const prefix = args.find(arg => arg.startsWith("--extract-certificates=")).split("=")[1];
                            fs.writeFileSync(`${prefix}0`, "unexpected certificate");
                        }
                        return {
                            status: 0,
                            stdout: "",
                            stderr: `Signature=adhoc\n${evidence === "authority" ? "Authority=Apple Development: Unreviewed\n" : ""}`
                        };
                    }
                }),
            /unexpectedly contains certificate evidence/
        );
    }
});

test("final signing hashes already-signed sidecars and preserves the outer and nested signing metadata", () => {
    const { app, resources } = createReviewedMessagesHelperApp("gator-final-sign-order-");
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
                ...JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8")).files,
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
        ...localSignature(),
        entitlementsSha256: "entitlements-fingerprint",
        requirementsSha256: "requirement-fingerprint",
        internalRequirementsCount: 1,
        secureTimestamp: false
    };

    signPackagedApp(app, {
        signature,
        env: {},
        run,
        inspectSignature: target => (target === app ? { ...signature } : localSignature("BlueBubblesHelper"))
    });

    const manifest = JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8"));
    const bytes = fs.readFileSync(sidecar);
    assert.equal(manifest.files[1].size, bytes.length);
    assert.equal(manifest.files[1].sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(manifest.files[0].packagingTransform.kind, "local-adhoc-resign-v1");
    assert.equal(fs.readFileSync(nestedModule, "utf8"), "nested-signature-must-not-change");
    assert.deepEqual(
        calls.filter(call => call.args.at(-1) === app).map(call => call.args),
        [
            [
                "--force",
                "--sign",
                signature.identity,
                "--preserve-metadata=identifier,entitlements,requirements,flags,runtime",
                "--timestamp=none",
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
    const { app, resources } = createReviewedMessagesHelperApp("gator-final-sign-metadata-");
    const manifestPath = path.join(resources, "native-binary-manifest.json");
    const originalManifest = fs.readFileSync(manifestPath);
    const signature = {
        ...localSignature(),
        entitlementsSha256: "expected-entitlements",
        requirementsSha256: "expected-requirement",
        internalRequirementsCount: 1,
        secureTimestamp: false
    };

    assert.throws(
        () =>
            signPackagedApp(app, {
                signature,
                env: {},
                run: () => "",
                inspectSignature: target =>
                    target !== app
                        ? localSignature("BlueBubblesHelper")
                        : {
                              ...signature,
                              flags: "0x0(none)",
                              entitlementsSha256: "stripped-entitlements"
                          }
            }),
        /protected signature metadata: flags/
    );

    fs.writeFileSync(manifestPath, originalManifest);
    assert.throws(
        () =>
            signPackagedApp(app, {
                signature,
                env: {},
                run: () => "",
                inspectSignature: target =>
                    target !== app
                        ? localSignature("BlueBubblesHelper")
                        : {
                              ...signature,
                              requirementsSha256: "changed-requirement"
                          }
            }),
        /protected signature metadata: requirementsSha256/
    );
});

test("afterSign seals a local-apple-development app: the record first, then a timestamped reseal", async () => {
    const { app, helper, resources } = createReviewedMessagesHelperApp("gator-apple-development-seal-");
    const helperBytes = fs.readFileSync(helper);
    const calls = [];
    let recordBeforeReseal;
    signPackagedApp(app, {
        env: APPLE_DEVELOPMENT_ENV,
        run: (command, args) => {
            calls.push({ command, args: [...args] });
            if (command === "codesign" && args.includes("--force") && args.at(-1) === app) {
                const manifest = JSON.parse(
                    fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8")
                );
                recordBeforeReseal = manifest.files[0].packagingTransform?.outerSignature;
            }
            return "";
        },
        inspectSignature: target => (target === app ? appleDevelopmentSignature() : localSignature("BlueBubblesHelper"))
    });

    assert.deepEqual(recordBeforeReseal, APPLE_DEVELOPMENT_OUTER_RECORD);
    assert.deepEqual(
        calls.filter(call => call.command === "codesign").map(call => call.args),
        [
            [
                "--force",
                "--sign",
                EXAMPLE_CERTIFICATE_SHA1,
                "--preserve-metadata=identifier,entitlements,requirements,flags,runtime",
                "--timestamp",
                app
            ],
            ["--verify", "--deep", "--strict", "--verbose=2", app]
        ]
    );
    assert.deepEqual(fs.readFileSync(helper), helperBytes, "afterSign never re-signs the ad-hoc helper");
    // Only Developer ID builds are sent to Apple's notary service.
    await notarizeProductionApp(app, {
        env: APPLE_DEVELOPMENT_ENV,
        notarizeApp: async () => assert.fail("a local-apple-development app must never be notarized"),
        validateStaple: () => assert.fail("a local-apple-development app has no ticket to validate")
    });

    // A build signed by another team fails before anything is resealed.
    const resealed = calls.length;
    assert.throws(
        () =>
            signPackagedApp(app, {
                env: APPLE_DEVELOPMENT_ENV,
                run: (command, args) => calls.push({ command, args: [...args] }),
                signature: appleDevelopmentSignature({ teamIdentifier: "ABCDE12345" }),
                inspectSignature: () => localSignature("BlueBubblesHelper")
            }),
        /approved Apple Development outer signature/
    );
    assert.equal(calls.length, resealed);
});

test("afterSign explains a local-apple-development app that was not signed with GATOR_SIGN_ID", () => {
    const { app } = createReviewedMessagesHelperApp();
    const hint =
        "local-apple-development: if `codesign -dvv` on this app shows no `Authority=Apple Development` line, " +
        "electron-builder did not find GATOR_SIGN_ID. In Terminal on this Mac's own screen, run " +
        "`security find-identity -p codesigning` and look for that exact SHA-1 in capitals.";
    const forbidden = () => assert.fail("nothing may be signed");
    for (const [label, inspected] of [
        ["unsigned app", null],
        ["ad-hoc app", localSignature()]
    ]) {
        assert.throws(
            () =>
                signPackagedApp(app, { env: APPLE_DEVELOPMENT_ENV, run: forbidden, inspectSignature: () => inspected }),
            error => error.message === hint,
            label
        );
    }

    // codesign's own reason stays on the first line, and the hint follows on the second.
    const codesignError = new Error("the existing app signature is invalid: a sealed resource is missing or invalid");
    assert.throws(
        () =>
            signPackagedApp(app, {
                env: APPLE_DEVELOPMENT_ENV,
                run: forbidden,
                inspectSignature: () => {
                    throw codesignError;
                }
            }),
        error => {
            assert.deepEqual(error.message.split("\n"), [codesignError.message, hint]);
            assert.equal(error.cause, codesignError);
            return true;
        }
    );

    // The ad-hoc profile keeps its own message and never shows the hint.
    assert.throws(
        () => signPackagedApp(app, { env: {}, run: forbidden, inspectSignature: () => null }),
        error => error.message === "the packaged app must be signed before its integrity manifest is sealed"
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
    // One exact Electron version: the package, the packager and the packaged-app verifier must agree.
    const electronVersion = serverPackage.devDependencies.electron;
    assert.match(electronVersion, /^[0-9]+\.[0-9]+\.[0-9]+$/);
    assert.equal(serverPackage.dependencies["better-sqlite3"], "13.0.3");
    assert.ok(source.includes(`"electronVersion": "${electronVersion}",`));
    assert.ok(
        readFileSync(new URL("./verify-packaged-app.mjs", import.meta.url), "utf8").includes(
            `const ELECTRON_VERSION = "${electronVersion}";`
        )
    );
    assert.match(source, /"minimumSystemVersion": "15\.0"/);
    assert.match(source, /"arch": \[\s*"arm64"\s*\]/);
    assert.doesNotMatch(source, /"arch": \[\s*"(?:x64|universal)"\s*\]/);
    assert.match(source, /"npmRebuild": false/);
});

const BUILDER_CONFIG = fileURLToPath(new URL("../packages/server/scripts/electron-builder-config.js", import.meta.url));
const SUMMARIZE_BUILDER_CONFIG = [
    "const config = require(process.argv[1]);",
    "const summary = { identity: config.mac.identity, forceCodeSigning: config.forceCodeSigning, dmgSign: config.dmg.sign };",
    "process.stdout.write(JSON.stringify(summary));"
].join("\n");

// The config reads the environment when it is loaded, so each case loads it in a fresh Node
// process that gets only PATH plus that case's variables. Signing variables exported in the shell
// that runs the tests cannot change the result. A refused case throws the config's own message.
function loadBuilderConfig(caseEnv) {
    const result = spawnSync(process.execPath, ["-e", SUMMARIZE_BUILDER_CONFIG, BUILDER_CONFIG], {
        env: { PATH: process.env.PATH, ...caseEnv },
        encoding: "utf8"
    });
    if (result.status !== 0) throw new Error(result.stderr.match(/^Error: (.*)$/m)?.[1] ?? result.stderr);
    return JSON.parse(result.stdout);
}

test("the local-apple-development build profile needs the exact certificate SHA-1 and no other certificate source", () => {
    const profile = { GATOR_SIGNING_PROFILE: "local-apple-development" };
    assert.deepEqual(loadBuilderConfig({ ...profile, GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1 }), {
        identity: EXAMPLE_CERTIFICATE_SHA1,
        forceCodeSigning: false,
        dmgSign: false
    });

    const exactSha1 =
        /local-apple-development requires GATOR_SIGN_ID to be the exact certificate SHA-1 in capital letters, with no spaces/;
    assert.throws(() => loadBuilderConfig(profile), exactSha1, "missing");
    for (const [label, value] of [
        ["ad-hoc", "-"],
        ["lower case", EXAMPLE_CERTIFICATE_SHA1.toLowerCase()],
        ["39 characters", EXAMPLE_CERTIFICATE_SHA1.slice(0, 39)],
        ["41 characters", `${EXAMPLE_CERTIFICATE_SHA1}0`],
        ["leading space", ` ${EXAMPLE_CERTIFICATE_SHA1}`],
        ["trailing space", `${EXAMPLE_CERTIFICATE_SHA1} `]
    ]) {
        assert.throws(() => loadBuilderConfig({ ...profile, GATOR_SIGN_ID: value }), exactSha1, label);
    }

    const exactIdentity = { ...profile, GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1 };
    for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_KEYCHAIN", "CSC_NAME"]) {
        assert.throws(
            () => loadBuilderConfig({ ...exactIdentity, [name]: "example-certificate-source" }),
            new RegExp(`local-apple-development signs only with GATOR_SIGN_ID; unset ${name}$`),
            name
        );
    }
    // electron-builder treats even an empty CSC_LINK as a certificate to import into a new keychain.
    assert.throws(() => loadBuilderConfig({ ...exactIdentity, CSC_LINK: "" }), /unset CSC_LINK$/);
});

test("the ad-hoc and Developer ID build profiles keep their rules beside the new one", () => {
    const adhoc = { identity: "-", forceCodeSigning: false, dmgSign: false };
    assert.deepEqual(loadBuilderConfig({}), adhoc);
    assert.deepEqual(loadBuilderConfig({ GATOR_SIGNING_PROFILE: "local-compatible", GATOR_SIGN_ID: "-" }), adhoc);
    assert.throws(
        () => loadBuilderConfig({ GATOR_SIGNING_PROFILE: "local-compatible", GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1 }),
        /certificate signing requires GATOR_SIGNING_PROFILE=local-apple-development or developer-id/
    );
    assert.throws(
        () =>
            loadBuilderConfig({ GATOR_SIGNING_PROFILE: "apple-development", GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1 }),
        /GATOR_SIGNING_PROFILE must be local-compatible, local-apple-development or developer-id/
    );

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-builder-config-"));
    temporaryRoots.push(root);
    const apiKey = path.join(root, "example-api-key.p8");
    fs.writeFileSync(apiKey, "not a real key\n");
    const developerId = {
        GATOR_SIGNING_PROFILE: "developer-id",
        APPLE_API_KEY: apiKey,
        APPLE_API_KEY_ID: "ABCDE12345",
        APPLE_API_ISSUER: "00000000-0000-4000-8000-000000000000",
        APPLE_TEAM_ID: "ABCDE12345"
    };
    // As before: Developer ID accepts either letter case, and its release job names its own
    // temporary keychain through CSC_KEYCHAIN (a placeholder path here; nothing reads it).
    assert.deepEqual(
        loadBuilderConfig({
            ...developerId,
            GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1.toLowerCase(),
            CSC_KEYCHAIN: path.join(root, "release-keychain-placeholder")
        }),
        { identity: EXAMPLE_CERTIFICATE_SHA1.toLowerCase(), forceCodeSigning: true, dmgSign: true }
    );
    assert.throws(
        () => loadBuilderConfig({ ...developerId, GATOR_SIGN_ID: "-" }),
        /production signing requires GATOR_SIGN_ID to be an exact certificate SHA-1/
    );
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
                    packagingPolicy: { allowedTransforms: ["developer-id-resign-v1", "local-adhoc-resign-v1"] },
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
    assert.throws(() => assertReviewedMessagesHelperInput(app), /signing refused an unreviewed Messages helper input/);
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
    const { app } = createReviewedMessagesHelperApp();
    let packagerSignCalls = 0;
    let testSignCalls = 0;
    const fakePackager = Object.create({
        signApp() {
            packagerSignCalls += 1;
            throw new Error("MacPackager signApp must not be used as a test override");
        }
    });

    await signScopedEntitlements({ app, identity: "-" }, fakePackager, {
        env: { GATOR_SIGNING_PROFILE: "local-compatible" },
        run: () => "",
        signApp: async () => {
            testSignCalls += 1;
        }
    });

    assert.equal(packagerSignCalls, 0);
    assert.equal(testSignCalls, 1);
});

test("local signing fixes the helper identifier and refuses pre-sign drift or post-sign content changes", async () => {
    const { app, helper } = createReviewedMessagesHelperApp();
    let calls = 0;
    await signScopedEntitlements(
        {
            app,
            identity: "-",
            ignore: () => true,
            optionsForFile: () => ({
                entitlements: "unreviewed.plist",
                hardenedRuntime: false,
                signatureFlags: "kill",
                timestamp: "https://unreviewed.invalid",
                requirements: "unreviewed requirement",
                additionalArguments: ["--identifier", "unreviewed"]
            })
        },
        undefined,
        {
            env: {},
            run: () => "",
            signApp: async options => {
                calls += 1;
                assert.equal(options.ignore(helper), false);
                assert.deepEqual(options.optionsForFile(helper), {
                    entitlements: fileURLToPath(
                        new URL("../packages/server/scripts/entitlements.mac.none.plist", import.meta.url)
                    ),
                    hardenedRuntime: true,
                    signatureFlags: "runtime",
                    timestamp: "none",
                    requirements: undefined,
                    additionalArguments: ["--identifier", "BlueBubblesHelper"]
                });
            }
        }
    );
    assert.equal(calls, 1);
    await assert.rejects(
        signScopedEntitlements({ app, identity: "-" }, undefined, {
            env: { GATOR_SIGNING_PROFILE: "local-compatible" },
            run: () => "",
            signApp: async () => {
                const changed = fs.readFileSync(helper);
                changed[16 * 1024] ^= 0xff;
                fs.writeFileSync(helper, changed);
            }
        }),
        /not canonically equivalent/
    );
    await assert.rejects(
        signScopedEntitlements({ app, identity: "-" }, undefined, {
            env: {},
            signApp: async () => assert.fail("changed helper must not reach signing")
        }),
        /signing refused an unreviewed Messages helper input/
    );
    await assert.rejects(
        signScopedEntitlements({ app, identity: "certificate" }, undefined, {
            env: {},
            signApp: async () => assert.fail("certificate must not enter local signing")
        }),
        /explicit ad-hoc identity/
    );
});

test("local-apple-development signing refuses an identity other than GATOR_SIGN_ID and a separate keychain", async () => {
    const { app, helper } = createReviewedMessagesHelperApp();
    const reviewedBytes = fs.readFileSync(helper);
    const forbidden = () => assert.fail("a refused configuration must not sign anything");
    const lowerCase = EXAMPLE_CERTIFICATE_SHA1.toLowerCase();
    for (const [label, identity, env] of [
        ["ad-hoc identity", "-", APPLE_DEVELOPMENT_ENV],
        ["no identity", undefined, APPLE_DEVELOPMENT_ENV],
        ["another certificate", "F".repeat(40), APPLE_DEVELOPMENT_ENV],
        ["lower case on both sides", lowerCase, { ...APPLE_DEVELOPMENT_ENV, GATOR_SIGN_ID: lowerCase }],
        [
            "space around GATOR_SIGN_ID",
            EXAMPLE_CERTIFICATE_SHA1,
            { ...APPLE_DEVELOPMENT_ENV, GATOR_SIGN_ID: ` ${EXAMPLE_CERTIFICATE_SHA1}` }
        ]
    ]) {
        await assert.rejects(
            signScopedEntitlements({ app, identity }, undefined, { env, run: forbidden, signApp: forbidden }),
            /local-apple-development signing profile requires the exact GATOR_SIGN_ID certificate SHA-1/,
            label
        );
    }
    await assert.rejects(
        signScopedEntitlements(
            { app, identity: EXAMPLE_CERTIFICATE_SHA1, keychain: path.join(os.tmpdir(), "example-build-keychain") },
            undefined,
            { env: APPLE_DEVELOPMENT_ENV, run: forbidden, signApp: forbidden }
        ),
        /local-apple-development signing profile must not use a separate keychain/
    );
    assert.deepEqual(fs.readFileSync(helper), reviewedBytes);
});

test("local-apple-development signs the Messages helper ad-hoc once before osx-sign, which then skips it", async () => {
    const { app, helper } = createReviewedMessagesHelperApp();
    const steps = [];
    let options;
    await signScopedEntitlements(
        {
            app,
            identity: EXAMPLE_CERTIFICATE_SHA1,
            ignore: filePath => filePath.endsWith(".kext"),
            // electron-builder's own per-file options, as it builds them for Gator's config.
            optionsForFile: () => ({
                entitlements: "builder-default.plist",
                hardenedRuntime: true,
                timestamp: undefined,
                requirements: undefined,
                additionalArguments: []
            })
        },
        undefined,
        {
            env: { ...APPLE_DEVELOPMENT_ENV, PATH: "/usr/bin:/bin" },
            run: (command, args, runOptions) => {
                steps.push({
                    name: args.at(-1) === helper ? "helper pre-sign" : "content proof",
                    command,
                    args,
                    runOptions
                });
                return "";
            },
            signApp: async signOptions => {
                steps.push({ name: "osx-sign" });
                options = signOptions;
            },
            wait: () => assert.fail("a successful signing pass must not wait"),
            log: () => assert.fail("a successful signing pass must not print a retry line")
        }
    );

    assert.deepEqual(
        steps.map(step => step.name),
        ["helper pre-sign", "osx-sign", "content proof", "content proof"]
    );
    assert.equal(steps[0].command, "/usr/bin/codesign");
    assert.deepEqual(steps[0].args, [...CANONICAL_HELPER_ADHOC_ARGS, helper]);
    assert.deepEqual(steps[0].runOptions, { stdio: "pipe", env: { PATH: "/usr/bin:/bin" } });

    assert.equal(options.identity, EXAMPLE_CERTIFICATE_SHA1);
    assert.equal(options.preEmbedProvisioningProfile, false);
    assert.equal(options.ignore(helper), true, "osx-sign must not re-sign the ad-hoc helper");
    assert.equal(options.ignore(path.join(app, "Contents/Library/Example.kext")), true, "the builder's rule is kept");
    assert.equal(options.ignore(path.join(app, "Contents/MacOS/Gator")), false);
    assert.equal(options.ignore(app), false);
    // No timestamp override, so osx-sign gives every certificate-signed file a secure timestamp.
    for (const file of [
        app,
        path.join(app, "Contents/MacOS/Gator"),
        path.join(app, "Contents/Frameworks/Gator Helper.app")
    ]) {
        assert.equal(options.optionsForFile(file).timestamp, undefined, file);
    }
    // The outer app keeps the same local entitlement set as the ad-hoc build.
    assert.equal(
        options.optionsForFile(app).entitlements,
        fileURLToPath(new URL("../packages/server/scripts/entitlements.mac.local.plist", import.meta.url))
    );
});

test("local-apple-development signing still refuses helper drift before signing and content changes after it", async () => {
    const { app, helper } = createReviewedMessagesHelperApp();
    await assert.rejects(
        signScopedEntitlements({ app, identity: EXAMPLE_CERTIFICATE_SHA1 }, undefined, {
            env: APPLE_DEVELOPMENT_ENV,
            run: () => "",
            signApp: async () => {
                const changed = fs.readFileSync(helper);
                changed[16 * 1024] ^= 0xff;
                fs.writeFileSync(helper, changed);
            }
        }),
        /not canonically equivalent/
    );
    // The helper on disk now differs from the reviewed input, so nothing may be signed, not even
    // the helper itself.
    await assert.rejects(
        signScopedEntitlements({ app, identity: EXAMPLE_CERTIFICATE_SHA1 }, undefined, {
            env: APPLE_DEVELOPMENT_ENV,
            run: () => assert.fail("a changed helper must not be signed"),
            signApp: async () => assert.fail("a changed helper must not reach osx-sign")
        }),
        /signing refused an unreviewed Messages helper input/
    );
});

// Shaped like the error osx-sign passes on from Node's execFile: the failing codesign command line
// (which contains "--timestamp") comes first, then codesign's own message.
function codesignFailure(reason, { inStderr = false } = {}) {
    const file = "/tmp/Gator.app/Contents/Frameworks/Example.framework/Versions/A/Example";
    const command = `Command failed: codesign --sign ${EXAMPLE_CERTIFICATE_SHA1} --force --timestamp --options runtime ${file}`;
    return inStderr
        ? Object.assign(new Error(command), { stderr: `${file}: ${reason}` })
        : new Error(`${command}\n${file}: ${reason}`);
}

function retryRecorder() {
    const recorder = { waits: [], lines: [] };
    recorder.wait = async milliseconds => recorder.waits.push(milliseconds);
    recorder.log = line => recorder.lines.push(line);
    return recorder;
}

test("local-apple-development signs the app again after Apple's timestamp service fails", async () => {
    for (const inStderr of [false, true]) {
        const { app, helper } = createReviewedMessagesHelperApp();
        const recorder = retryRecorder();
        let helperPresigns = 0;
        let signCalls = 0;
        await signScopedEntitlements({ app, identity: EXAMPLE_CERTIFICATE_SHA1 }, undefined, {
            env: APPLE_DEVELOPMENT_ENV,
            run: (_command, args) => {
                if (args.at(-1) === helper) helperPresigns += 1;
                return "";
            },
            signApp: async () => {
                signCalls += 1;
                if (signCalls === 1) throw codesignFailure("The timestamp service is not available.", { inStderr });
            },
            wait: recorder.wait,
            log: recorder.log
        });
        assert.equal(signCalls, 2);
        assert.equal(helperPresigns, 1, "the helper pre-sign is not repeated");
        assert.deepEqual(recorder.waits, [5000]);
        assert.deepEqual(recorder.lines, [
            "  • [sign-scoped-entitlements] Apple's timestamp service failed (attempt 1 of 3); signing again in 5 s"
        ]);
    }
});

test("local-apple-development does not retry a codesign failure that is not the timestamp service", async () => {
    const { app } = createReviewedMessagesHelperApp();
    const recorder = retryRecorder();
    // A locked keychain or an SSH session: the command line still contains --timestamp.
    const failure = codesignFailure("errSecInternalComponent");
    let signCalls = 0;
    await assert.rejects(
        signScopedEntitlements({ app, identity: EXAMPLE_CERTIFICATE_SHA1 }, undefined, {
            env: APPLE_DEVELOPMENT_ENV,
            run: () => "",
            signApp: async () => {
                signCalls += 1;
                throw failure;
            },
            wait: recorder.wait,
            log: recorder.log
        }),
        error => error === failure
    );
    assert.equal(signCalls, 1);
    assert.deepEqual(recorder.waits, []);
    assert.deepEqual(recorder.lines, []);
});

test("local-apple-development gives up after three timestamp-service failures", async () => {
    const { app } = createReviewedMessagesHelperApp();
    const recorder = retryRecorder();
    const failures = [];
    await assert.rejects(
        signScopedEntitlements({ app, identity: EXAMPLE_CERTIFICATE_SHA1 }, undefined, {
            env: APPLE_DEVELOPMENT_ENV,
            run: () => "",
            signApp: async () => {
                failures.push(codesignFailure("The timestamp service is not available."));
                throw failures.at(-1);
            },
            wait: recorder.wait,
            log: recorder.log
        }),
        error => error === failures[2]
    );
    assert.equal(failures.length, 3);
    assert.deepEqual(recorder.waits, [5000, 5000]);
    assert.deepEqual(
        recorder.lines.map(line => line.match(/attempt \d of \d/)?.[0]),
        ["attempt 1 of 3", "attempt 2 of 3"]
    );
});

test("the ad-hoc and Developer ID profiles still make exactly one signing attempt", async () => {
    for (const [profile, identity] of [
        ["local-compatible", "-"],
        ["developer-id", "Developer ID Application: Example"]
    ]) {
        const { app } = createReviewedMessagesHelperApp();
        const recorder = retryRecorder();
        const failure = codesignFailure("The timestamp service is not available.");
        let signCalls = 0;
        await assert.rejects(
            signScopedEntitlements({ app, identity }, undefined, {
                env: { GATOR_SIGNING_PROFILE: profile },
                run: () => "",
                signApp: async () => {
                    signCalls += 1;
                    throw failure;
                },
                wait: recorder.wait,
                log: recorder.log
            }),
            error => error === failure,
            profile
        );
        assert.equal(signCalls, 1, profile);
        assert.deepEqual(recorder.waits, [], profile);
    }
});

test("osx-sign never looks for a provisioning profile, for every signing profile", async () => {
    for (const [profile, identity] of [
        ["local-compatible", "-"],
        ["local-apple-development", EXAMPLE_CERTIFICATE_SHA1],
        ["developer-id", "Developer ID Application: Example"]
    ]) {
        const { app } = createReviewedMessagesHelperApp();
        let options;
        await signScopedEntitlements({ app, identity, preEmbedProvisioningProfile: true }, undefined, {
            env: { GATOR_SIGNING_PROFILE: profile, GATOR_SIGN_ID: EXAMPLE_CERTIFICATE_SHA1 },
            run: () => "",
            signApp: async signOptions => {
                options = signOptions;
            }
        });
        assert.equal(options.preEmbedProvisioningProfile, false, profile);
    }
});

test("local sealing rejects code changes and post-proof substitution before final verification", () => {
    const { app, helper, resources } = createReviewedMessagesHelperApp();
    const original = fs.readFileSync(helper);
    const changed = Buffer.from(original);
    changed[16 * 1024] ^= 0xff;
    fs.writeFileSync(helper, changed);
    assert.throws(
        () =>
            buildLocalAdhocMessagesHelperTransform(app, localSignature(), {
                env: {},
                run: () => "",
                inspectSignature: () => localSignature("BlueBubblesHelper")
            }),
        /not canonically equivalent/
    );
    fs.writeFileSync(helper, original);
    let sealedBeforeResign = false;
    assert.throws(
        () =>
            signPackagedApp(app, {
                signature: localSignature(),
                env: {},
                run: (command, args) => {
                    if (args.includes("--force") && args.at(-1) === app) {
                        sealedBeforeResign =
                            JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8"))
                                .files[0].packagingTransform.kind === "local-adhoc-resign-v1";
                        fs.writeFileSync(helper, changed);
                    }
                    return "";
                },
                inspectSignature: target => localSignature(target === app ? "com.gator.server" : "BlueBubblesHelper")
            }),
        /Messages helper changed after its source-to-final proof/
    );
    assert.equal(sealedBeforeResign, true);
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

test("local packaging signs the reviewed Messages helper and preserves other ignore rules", () => {
    const app = path.join(os.tmpdir(), "Gator.app");
    const helper = path.join(app, "Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib");
    const existingPattern = /existing-pattern/u;
    const existingPredicate = filePath => filePath.endsWith("existing-helper.dylib");
    const existingRules = [existingPattern, existingPredicate];

    const localRule = ignoreForProfile(app, existingRules, SIGNING_PROFILES.localCompatible);
    assert.equal(typeof localRule, "function");
    assert.equal(existingRules.length, 2);
    assert.equal(localRule(helper), false);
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

test("local-apple-development skips only the pre-signed Messages helper and keeps the builder's ignore rules", () => {
    const app = path.join(os.tmpdir(), "Gator.app");
    const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
    const existingPattern = /existing-pattern/u;
    const existingPredicate = filePath => filePath.endsWith("existing-helper.dylib");
    const existingRules = [existingPattern, existingPredicate];

    const rule = ignoreForProfile(app, existingRules, SIGNING_PROFILES.localAppleDevelopment);
    assert.equal(typeof rule, "function");
    assert.equal(existingRules.length, 2);
    assert.equal(rule(helper), true);
    assert.equal(rule(path.join(app, "Contents", "existing-pattern")), true);
    assert.equal(rule(path.join(app, "Contents", "existing-helper.dylib")), true);
    for (const signed of [
        app,
        path.join(app, "Contents/MacOS/Gator"),
        `${helper}.backup`,
        path.join(app, "Contents/Resources/appResources/private-api/macos11/UnreviewedHelper.dylib"),
        path.join(app, "Contents/Resources/appResources/private-api/macos12/BlueBubblesHelper.dylib"),
        path.join(path.dirname(app), "Other.app", MESSAGES_HELPER_PACKAGED_PATH)
    ]) {
        assert.equal(rule(signed), false, signed);
    }

    const helperOnly = ignoreForProfile(app, undefined, SIGNING_PROFILES.localAppleDevelopment);
    assert.equal(helperOnly(helper), true);
    assert.equal(helperOnly(path.join(app, "Contents/MacOS/Gator")), false);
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

test("the content proof and the helper pre-sign share one ad-hoc codesign command", () => {
    const env = {
        PATH: "/usr/bin:/bin",
        GATOR_SIGN_ID: "must-not-reach-codesign",
        CSC_LINK: "must-not-reach-codesign"
    };
    const record = calls => (command, args, options) => calls.push({ command, args: [...args], options });
    const proofCalls = [];
    const helperBytes = fs.readFileSync(REVIEWED_MESSAGES_HELPER);
    proveMessagesHelperContentEquivalent(helperBytes, helperBytes, { env, run: record(proofCalls) });
    const presignCalls = [];
    const target = path.join(os.tmpdir(), "Gator.app/Contents/Resources/BlueBubblesHelper.dylib");
    signMessagesHelperAdhoc(target, { env, run: record(presignCalls) });

    assert.equal(proofCalls.length, 2, "the proof canonicalizes the source and the final copy");
    assert.equal(presignCalls.length, 1);
    assert.equal(presignCalls[0].args.at(-1), target);
    for (const call of [...proofCalls, ...presignCalls]) {
        assert.equal(call.command, "/usr/bin/codesign");
        assert.deepEqual(call.args.slice(0, -1), CANONICAL_HELPER_ADHOC_ARGS);
        assert.deepEqual(call.options, { stdio: "pipe", env: { PATH: "/usr/bin:/bin" } });
    }
});

test(
    "real macOS: the helper pre-sign gives a copy of the tracked helper the canonical ad-hoc signature",
    { skip: process.platform !== "darwin" },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-real-helper-presign-"));
        temporaryRoots.push(root);
        const helper = path.join(root, "BlueBubblesHelper.dylib");
        fs.copyFileSync(REVIEWED_MESSAGES_HELPER, helper);
        fs.chmodSync(helper, 0o700);

        // Ad-hoc only (--sign -), on a temporary copy. No certificate or keychain is involved.
        signMessagesHelperAdhoc(helper);

        const display = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", helper], { encoding: "utf8" });
        assert.equal(display.status, 0, display.stderr);
        const details = `${display.stdout}\n${display.stderr}`;
        assert.match(details, /^Identifier=BlueBubblesHelper$/m);
        assert.match(details, /^Signature=adhoc$/m);
        assert.match(details, /^CodeDirectory\b.*\bflags=0x10002\(adhoc,runtime\)\s/m);
        assert.match(details, /^TeamIdentifier=not set$/m);
        assert.doesNotMatch(details, /^Authority=/m);
        assert.doesNotMatch(details, /^Timestamp=/m);
        const entitlements = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", "-", helper], {
            encoding: "utf8"
        });
        assert.equal(entitlements.status, 0, entitlements.stderr);
        assert.equal(entitlements.stdout, "", "the ad-hoc helper must carry no entitlements");
    }
);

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
        const { root, app, helper: messagesHelper } = createReviewedMessagesHelperApp("gator-real-codesign-");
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
                    ...JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8")).files,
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
                messagesHelper
            ],
            { stdio: "pipe" }
        );
        sign(helper);
        sign(app);

        const beforeApp = inspectCodeSignature(app);
        const beforeHelper = inspectCodeSignature(helper);
        const beforeMessagesHelper = fs.readFileSync(messagesHelper);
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
        assert.deepEqual(fs.readFileSync(messagesHelper), beforeMessagesHelper);
        const manifest = JSON.parse(fs.readFileSync(path.join(resources, "native-binary-manifest.json"), "utf8"));
        const transform = manifest.files[0].packagingTransform;
        assert.equal(transform.kind, "local-adhoc-resign-v1");
        assert.equal(transform.signature.identifier, "BlueBubblesHelper");
        assert.equal(transform.signature.kind, "adhoc");
        assert.equal(transform.contentProof.sourceCanonicalSha256, transform.contentProof.finalCanonicalSha256);
        assert.equal(
            createHash("sha256").update(fs.readFileSync(REVIEWED_MESSAGES_HELPER)).digest("hex"),
            MESSAGES_HELPER_SOURCE_SHA256
        );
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

test("package local-signed uses the reviewed Apple Development stage exactly", () => {
    const rootPackage = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const command = rootPackage.scripts["package:local-signed"];
    const packageStage =
        "(cd packages/server && " +
        "CSC_IDENTITY_AUTO_DISCOVERY=false GATOR_SIGNING_PROFILE=local-apple-development " +
        "../../node_modules/.bin/electron-builder build --dir --mac --arm64 --publish never " +
        "--config ./scripts/electron-builder-config.js)";
    const verifyStage =
        "node scripts/verify-packaged-app.mjs packages/server/releases " +
        '--local-apple-development --team-id L7FS2LN3TW --certificate-sha1 "$GATOR_SIGN_ID"';
    const expected = [
        "npm run build-ui",
        "npm run build-bbd",
        "npm run -w @bluebubbles/server rebuild",
        "npm run -w @bluebubbles/server build",
        packageStage,
        verifyStage
    ].join(" && ");

    // Like package:smoke, this exact snapshot is deliberate. The script sets the signing profile but
    // never GATOR_SIGN_ID: whoever runs it passes the certificate SHA-1 on the command line, and the
    // last step verifies the app against that same SHA-1 and the fixed Team ID.
    assert.equal(command, expected);
});

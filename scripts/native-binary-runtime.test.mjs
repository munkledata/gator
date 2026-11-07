import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import ts from "typescript";

// Exercise the TypeScript implementation without making Node reinterpret packages/server (a
// CommonJS Electron package) as ESM and emit MODULE_TYPELESS_PACKAGE_JSON during every root test.
const policySource = fs.readFileSync(new URL("../packages/server/src/nativeBinaryPolicy.ts", import.meta.url), "utf8");
const policyJavaScript = ts.transpileModule(policySource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const policyModuleUrl = `data:text/javascript;base64,${Buffer.from(policyJavaScript).toString("base64")}`;
const { NativeBinaryIntegrityError, PRIVATE_API_HELPER_PROTOCOL_VERSION, verifyNativeBinary, verifyPrivateApiHelper } =
    await import(policyModuleUrl);

const temporaryRoots = [];
const reviewedMessagesHelper = new URL(
    "../packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib",
    import.meta.url
);

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function sha256(contents) {
    return createHash("sha256").update(contents).digest("hex");
}

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-native-runtime-"));
    temporaryRoots.push(root);
    const resources = path.join(root, "packages/server/appResources");
    const binary = path.join(resources, "macos/daemons/example/arm64/example");
    const manifest = path.join(resources, "native-binary-manifest.json");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, "reviewed native payload");
    fs.chmodSync(binary, 0o755);
    const document = {
        schemaVersion: 1,
        files: [
            {
                path: "packages/server/appResources/macos/daemons/example/arm64/example",
                product: "example",
                version: "1.0.0",
                size: fs.statSync(binary).size,
                sha256: sha256(fs.readFileSync(binary))
            }
        ]
    };
    fs.writeFileSync(manifest, JSON.stringify(document));
    return { root, resources, binary, manifest, document };
}

function expectCode(code, operation, message) {
    assert.throws(operation, error => error instanceof NativeBinaryIntegrityError && error.code === code, message);
}

test("runtime verification accepts the exact regular payload declared inside appResources", () => {
    const current = fixture();
    assert.deepEqual(verifyNativeBinary(current.manifest, current.binary), current.document.files[0]);
});

test("runtime verification rejects a changed payload before execution", () => {
    const current = fixture();
    fs.writeFileSync(current.binary, "tampered payload with same size");
    current.document.files[0].size = fs.statSync(current.binary).size;
    fs.writeFileSync(current.manifest, JSON.stringify(current.document));
    expectCode("PAYLOAD_HASH_MISMATCH", () => verifyNativeBinary(current.manifest, current.binary));
});

test("runtime verification rejects missing, undeclared, linked, and out-of-root payloads", () => {
    const missing = fixture();
    fs.rmSync(missing.binary);
    expectCode("PAYLOAD_MISSING", () => verifyNativeBinary(missing.manifest, missing.binary));

    const undeclared = fixture();
    const other = path.join(undeclared.resources, "other");
    fs.writeFileSync(other, "other");
    expectCode("PAYLOAD_UNDECLARED", () => verifyNativeBinary(undeclared.manifest, other));

    const linked = fixture();
    const target = path.join(linked.root, "target");
    fs.writeFileSync(target, "reviewed native payload");
    fs.rmSync(linked.binary);
    fs.symlinkSync(target, linked.binary);
    expectCode("PAYLOAD_NOT_REGULAR", () => verifyNativeBinary(linked.manifest, linked.binary));

    const outside = fixture();
    expectCode("PATH_OUTSIDE_RESOURCES", () => verifyNativeBinary(outside.manifest, outside.root));

    const linkedParent = fixture();
    const linkedParentTarget = path.join(linkedParent.root, "linked-parent-target");
    fs.mkdirSync(linkedParentTarget);
    fs.writeFileSync(path.join(linkedParentTarget, "example"), "reviewed native payload");
    fs.rmSync(path.dirname(linkedParent.binary), { recursive: true });
    fs.symlinkSync(linkedParentTarget, path.dirname(linkedParent.binary));
    expectCode("PATH_OUTSIDE_RESOURCES", () => verifyNativeBinary(linkedParent.manifest, linkedParent.binary));
});

test("runtime verification fails closed on malformed or duplicate manifest entries", () => {
    const malformed = fixture();
    fs.writeFileSync(malformed.manifest, "{}");
    expectCode("MANIFEST_INVALID", () => verifyNativeBinary(malformed.manifest, malformed.binary));

    const duplicate = fixture();
    duplicate.document.files.push(structuredClone(duplicate.document.files[0]));
    fs.writeFileSync(duplicate.manifest, JSON.stringify(duplicate.document));
    expectCode("MANIFEST_INVALID", () => verifyNativeBinary(duplicate.manifest, duplicate.binary));

    const linked = fixture();
    const linkedTarget = path.join(linked.root, "linked-manifest.json");
    fs.renameSync(linked.manifest, linkedTarget);
    fs.symlinkSync(linkedTarget, linked.manifest);
    expectCode("MANIFEST_INVALID", () => verifyNativeBinary(linked.manifest, linked.binary));

    const oversized = fixture();
    fs.writeFileSync(oversized.manifest, " ".repeat(1024 * 1024 + 1));
    expectCode("MANIFEST_INVALID", () => verifyNativeBinary(oversized.manifest, oversized.binary));
});

function privateApiFixture() {
    const current = fixture();
    const relative = "private-api/macos11/BlueBubblesHelper.dylib";
    const helper = path.join(current.resources, relative);
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.renameSync(current.binary, helper);
    current.binary = helper;
    fs.copyFileSync(reviewedMessagesHelper, current.binary);
    Object.assign(current.document.files[0], {
        path: `packages/server/appResources/${relative}`,
        product: "BlueBubblesHelper",
        version: "0.0.20",
        size: fs.statSync(current.binary).size,
        sha256: sha256(fs.readFileSync(current.binary)),
        architectures: ["arm64e"],
        helperProtocolVersion: PRIVATE_API_HELPER_PROTOCOL_VERSION,
        helperRole: "messages",
        minimumMacOS: "26.0",
        sdk: "27.0",
        installName: "@rpath/BlueBubblesHelper.dylib",
        machOUuid: "885644D2-7047-3B51-B704-B6C773188681",
        packagingPolicy: { allowedTransforms: ["developer-id-resign-v1", "local-adhoc-resign-v1"] },
        sourceSignature: {
            kind: "apple-development",
            identifier: "BlueBubblesHelper",
            teamIdentifier: "L7FS2LN3TW",
            certificateSha1: "250D123DD98D8292B2CB88D9224F9CF88496494D",
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid"
        },
        provenance: {
            status: "pinned-repository-bundle",
            sourceRepository: "https://github.com/BlueBubblesApp/bluebubbles-helper.git",
            sourceRevision: "7c48f212b46bc744844865902653bf8ba1e0d9f3",
            sourceBundlePath:
                "provenance/bluebubbles-helper/bluebubbles-helper-7c48f212b46bc744844865902653bf8ba1e0d9f3.bundle",
            sourceBundleSha256: "5676676ff1110bfde23b607410bdf040d8ed3a6aeb96786212a5962b8d08a50b",
            sourceBinarySize: fs.statSync(current.binary).size,
            sourceBinarySha256: "ed4117045188c819b4fcf207a1c9bc58f4aaa3552d8b4b0d3dac493b69a9c8ce"
        },
        securityReview: { status: "source-reviewed" }
    });
    fs.writeFileSync(current.manifest, JSON.stringify(current.document));
    return current;
}

test("Private API helper verification requires reviewed source provenance", () => {
    const hashOnly = privateApiFixture();
    hashOnly.document.files[0].provenance = { status: "hash-only" };
    hashOnly.document.files[0].securityReview = { status: "provenance-incomplete" };
    fs.writeFileSync(hashOnly.manifest, JSON.stringify(hashOnly.document));
    expectCode("PROVENANCE_UNTRUSTED", () => verifyPrivateApiHelper(hashOnly.manifest, hashOnly.binary));

    const missing = privateApiFixture();
    delete missing.document.files[0].provenance;
    fs.writeFileSync(missing.manifest, JSON.stringify(missing.document));
    expectCode("PROVENANCE_UNTRUSTED", () => verifyPrivateApiHelper(missing.manifest, missing.binary));

    const unknown = privateApiFixture();
    unknown.document.files[0].provenance = { status: "unknown-future-status" };
    fs.writeFileSync(unknown.manifest, JSON.stringify(unknown.document));
    expectCode("PROVENANCE_UNTRUSTED", () => verifyPrivateApiHelper(unknown.manifest, unknown.binary));
});

test("Private API helper verification requires the exact reviewed Messages helper profile", () => {
    const mismatches = [
        [
            "product",
            entry => {
                entry.product = "BlueBubblesFaceTimeHelper";
            }
        ],
        [
            "version",
            entry => {
                entry.version = "0.0.21";
            }
        ],
        [
            "role",
            entry => {
                entry.helperRole = "facetime";
            }
        ],
        [
            "architecture",
            entry => {
                entry.architectures = ["arm64e", "x86_64"];
            }
        ],
        [
            "minimum macOS",
            entry => {
                entry.minimumMacOS = "11.0";
            }
        ],
        [
            "SDK",
            entry => {
                entry.sdk = "26.5";
            }
        ],
        [
            "install name",
            entry => {
                entry.installName = "/tmp/BlueBubblesHelper.dylib";
            }
        ],
        [
            "Mach-O UUID",
            entry => {
                entry.machOUuid = "00000000-0000-0000-0000-000000000000";
            }
        ],
        [
            "source repository",
            entry => {
                entry.provenance.sourceRepository = "https://example.invalid/helper.git";
            }
        ],
        [
            "source revision",
            entry => {
                entry.provenance.sourceRevision = "87266988f3";
            }
        ],
        [
            "source bundle path",
            entry => {
                entry.provenance.sourceBundlePath = "provenance/unreviewed.bundle";
            }
        ],
        [
            "source bundle hash",
            entry => {
                entry.provenance.sourceBundleSha256 = "0".repeat(64);
            }
        ],
        [
            "source artifact hash",
            entry => {
                entry.provenance.sourceBinarySha256 = "0".repeat(64);
            }
        ],
        [
            "source artifact size",
            entry => {
                entry.provenance.sourceBinarySize -= 1;
            }
        ],
        [
            "packaging policy",
            entry => {
                entry.packagingPolicy.allowedTransforms = ["unreviewed-transform"];
            }
        ],
        [
            "security review",
            entry => {
                entry.securityReview.status = "source-scanned-in-ci";
            }
        ],
        [
            "signature kind",
            entry => {
                entry.sourceSignature.kind = "adhoc";
            }
        ],
        [
            "signature identifier",
            entry => {
                entry.sourceSignature.identifier = "BlueBubblesHelper.dylib";
            }
        ],
        [
            "signature Team ID",
            entry => {
                entry.sourceSignature.teamIdentifier = "WRONGTEAMID";
            }
        ],
        [
            "signature certificate",
            entry => {
                entry.sourceSignature.certificateSha1 = "0".repeat(40);
            }
        ],
        [
            "hardened runtime",
            entry => {
                entry.sourceSignature.hardenedRuntime = false;
            }
        ],
        [
            "signature verification",
            entry => {
                delete entry.sourceSignature.verification;
            }
        ],
        [
            "missing entitlement metadata",
            entry => {
                delete entry.sourceSignature.entitlements;
            }
        ],
        [
            "non-empty entitlements",
            entry => {
                entry.sourceSignature.entitlements = ["com.apple.security.cs.disable-library-validation"];
            }
        ]
    ];

    for (const [label, mutate] of mismatches) {
        const mismatch = privateApiFixture();
        mutate(mismatch.document.files[0]);
        fs.writeFileSync(mismatch.manifest, JSON.stringify(mismatch.document));
        expectCode(
            "PROVENANCE_UNTRUSTED",
            () => verifyPrivateApiHelper(mismatch.manifest, mismatch.binary),
            `accepted mismatched helper ${label}`
        );
    }

    const wrongPath = privateApiFixture();
    const renamed = path.join(path.dirname(wrongPath.binary), "BlueBubblesHelper-copy.dylib");
    fs.renameSync(wrongPath.binary, renamed);
    wrongPath.binary = renamed;
    wrongPath.document.files[0].path = "packages/server/appResources/private-api/macos11/BlueBubblesHelper-copy.dylib";
    fs.writeFileSync(wrongPath.manifest, JSON.stringify(wrongPath.document));
    expectCode(
        "PROVENANCE_UNTRUSTED",
        () => verifyPrivateApiHelper(wrongPath.manifest, wrongPath.binary),
        "accepted a helper from a non-reviewed path"
    );
});

test("Private API helper verification accepts only the exact reviewed protocol", () => {
    const trusted = privateApiFixture();
    assert.equal(verifyPrivateApiHelper(trusted.manifest, trusted.binary).product, "BlueBubblesHelper");

    for (const protocol of [
        undefined,
        PRIVATE_API_HELPER_PROTOCOL_VERSION - 1,
        PRIVATE_API_HELPER_PROTOCOL_VERSION + 1
    ]) {
        const mismatch = privateApiFixture();
        if (protocol === undefined) delete mismatch.document.files[0].helperProtocolVersion;
        else mismatch.document.files[0].helperProtocolVersion = protocol;
        fs.writeFileSync(mismatch.manifest, JSON.stringify(mismatch.document));
        expectCode("PROTOCOL_MISMATCH", () => verifyPrivateApiHelper(mismatch.manifest, mismatch.binary));
    }
});

function developerIdPrivateApiFixture() {
    const current = privateApiFixture();
    fs.appendFileSync(current.binary, "developer-id-signature-fixture");
    const entry = current.document.files[0];
    entry.size = fs.statSync(current.binary).size;
    entry.sha256 = sha256(fs.readFileSync(current.binary));
    entry.packagingTransform = {
        kind: "developer-id-resign-v1",
        sourceBinarySize: 675888,
        sourceBinarySha256: "ed4117045188c819b4fcf207a1c9bc58f4aaa3552d8b4b0d3dac493b69a9c8ce",
        finalBinarySize: entry.size,
        finalBinarySha256: entry.sha256,
        contentProof: {
            algorithm: "codesign-adhoc-resign-v1",
            sourceCanonicalSize: 486688,
            sourceCanonicalSha256: "8".repeat(64),
            finalCanonicalSize: 486688,
            finalCanonicalSha256: "8".repeat(64)
        },
        signature: {
            kind: "developer-id",
            identifier: "BlueBubblesHelper",
            teamIdentifier: "ABCDE12345",
            certificateSha1: "A".repeat(40),
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: true
        },
        outerSignature: {
            kind: "developer-id",
            identifier: "com.gator.server",
            teamIdentifier: "ABCDE12345",
            certificateSha1: "A".repeat(40),
            hardenedRuntime: true,
            verification: "valid",
            secureTimestamp: true
        }
    };
    fs.writeFileSync(current.manifest, JSON.stringify(current.document));
    return current;
}

test("Private API helper verification accepts a complete outer-sealed Developer-ID transform", () => {
    const current = developerIdPrivateApiFixture();
    const verified = verifyPrivateApiHelper(current.manifest, current.binary);
    assert.equal(verified.sha256, current.document.files[0].sha256);
    assert.equal(verified.packagingTransform.kind, "developer-id-resign-v1");
});

function localAdhocPrivateApiFixture() {
    const current = developerIdPrivateApiFixture();
    const transform = current.document.files[0].packagingTransform;
    transform.kind = "local-adhoc-resign-v1";
    for (const signature of [transform.signature, transform.outerSignature]) {
        signature.kind = "adhoc";
        signature.secureTimestamp = false;
        delete signature.teamIdentifier;
        delete signature.certificateSha1;
    }
    fs.writeFileSync(current.manifest, JSON.stringify(current.document));
    return current;
}

test("Private API helper verification accepts the complete sealed local ad-hoc transform", () => {
    const current = localAdhocPrivateApiFixture();
    const verified = verifyPrivateApiHelper(current.manifest, current.binary);
    assert.equal(verified.sha256, sha256(fs.readFileSync(current.binary)));
    assert.equal(verified.packagingTransform.kind, "local-adhoc-resign-v1");
    assert.equal(verified.sourceSignature.kind, "apple-development", "tracked source provenance remains intact");

    const tampered = fs.readFileSync(current.binary);
    tampered[64] ^= 1;
    fs.writeFileSync(current.binary, tampered);
    expectCode("PAYLOAD_HASH_MISMATCH", () => verifyPrivateApiHelper(current.manifest, current.binary));
});

test("local helper admission rejects incomplete proofs, mixed signing profiles, and additional privileges", () => {
    const mutations = [
        ["missing transform", entry => delete entry.packagingTransform],
        [
            "Developer-ID transform with local signatures",
            entry => (entry.packagingTransform.kind = "developer-id-resign-v1")
        ],
        ["unapproved local transform", entry => entry.packagingPolicy.allowedTransforms.pop()],
        ["changed source provenance", entry => (entry.provenance.sourceBinarySha256 = "0".repeat(64))],
        ["changed source size", entry => (entry.packagingTransform.sourceBinarySize -= 1)],
        ["changed source hash", entry => (entry.packagingTransform.sourceBinarySha256 = "0".repeat(64))],
        ["changed final size", entry => (entry.packagingTransform.finalBinarySize -= 1)],
        ["changed final hash", entry => (entry.packagingTransform.finalBinarySha256 = "0".repeat(64))],
        ["missing proof", entry => delete entry.packagingTransform.contentProof],
        ["unknown proof algorithm", entry => (entry.packagingTransform.contentProof.algorithm = "unknown")],
        [
            "unequal canonical bytes",
            entry => (entry.packagingTransform.contentProof.finalCanonicalSha256 = "9".repeat(64))
        ],
        ["unequal canonical size", entry => (entry.packagingTransform.contentProof.finalCanonicalSize += 1)],
        [
            "empty canonical content",
            entry => {
                entry.packagingTransform.contentProof.sourceCanonicalSize = 0;
                entry.packagingTransform.contentProof.finalCanonicalSize = 0;
            }
        ],
        [
            "oversized canonical content",
            entry => {
                entry.packagingTransform.contentProof.sourceCanonicalSize = 8 * 1024 * 1024 + 1;
                entry.packagingTransform.contentProof.finalCanonicalSize = 8 * 1024 * 1024 + 1;
            }
        ],
        ["extra proof field", entry => (entry.packagingTransform.contentProof.extra = true)],
        ["extra transform field", entry => (entry.packagingTransform.fallback = "named-path")],
        ["missing helper signature", entry => delete entry.packagingTransform.signature],
        ["certificate helper signature", entry => (entry.packagingTransform.signature.kind = "developer-id")],
        ["wrong helper identifier", entry => (entry.packagingTransform.signature.identifier = "OtherHelper")],
        ["extra helper privilege", entry => entry.packagingTransform.signature.entitlements.push("allow-jit")],
        ["missing helper hardening", entry => delete entry.packagingTransform.signature.hardenedRuntime],
        ["invalid helper signature", entry => (entry.packagingTransform.signature.verification = "invalid")],
        ["helper timestamp", entry => (entry.packagingTransform.signature.secureTimestamp = true)],
        ["helper Team ID", entry => (entry.packagingTransform.signature.teamIdentifier = "ABCDE12345")],
        ["helper certificate", entry => (entry.packagingTransform.signature.certificateSha1 = "A".repeat(40))],
        ["null helper certificate", entry => (entry.packagingTransform.signature.certificateSha1 = null)],
        ["missing outer signature", entry => delete entry.packagingTransform.outerSignature],
        ["certificate outer signature", entry => (entry.packagingTransform.outerSignature.kind = "developer-id")],
        ["wrong outer identifier", entry => (entry.packagingTransform.outerSignature.identifier = "other.app")],
        ["missing outer hardening", entry => delete entry.packagingTransform.outerSignature.hardenedRuntime],
        ["invalid outer signature", entry => (entry.packagingTransform.outerSignature.verification = "invalid")],
        ["outer timestamp", entry => (entry.packagingTransform.outerSignature.secureTimestamp = true)],
        ["outer Team ID", entry => (entry.packagingTransform.outerSignature.teamIdentifier = "ABCDE12345")],
        ["outer certificate", entry => (entry.packagingTransform.outerSignature.certificateSha1 = "A".repeat(40))]
    ];
    for (const [label, mutate] of mutations) {
        const current = localAdhocPrivateApiFixture();
        mutate(current.document.files[0]);
        fs.writeFileSync(current.manifest, JSON.stringify(current.document));
        expectCode("PROVENANCE_UNTRUSTED", () => verifyPrivateApiHelper(current.manifest, current.binary), label);
    }
});

// The local-apple-development profile reuses the local-adhoc-resign-v1 record. That build signs every
// part with an Apple Development certificate except the Messages helper, which stays ad-hoc, so only
// the record's outerSignature differs from the ad-hoc fixture.
const OUTER_TEAM_ID = "L7FS2LN3TW";
const OUTER_CERTIFICATE_SHA1 = "250D123DD98D8292B2CB88D9224F9CF88496494D";

function localAppleDevelopmentPrivateApiFixture() {
    const current = localAdhocPrivateApiFixture();
    current.document.files[0].packagingTransform.outerSignature = {
        kind: "apple-development",
        identifier: "com.gator.server",
        teamIdentifier: OUTER_TEAM_ID,
        certificateSha1: OUTER_CERTIFICATE_SHA1,
        hardenedRuntime: true,
        verification: "valid",
        secureTimestamp: true
    };
    fs.writeFileSync(current.manifest, JSON.stringify(current.document));
    return current;
}

test("Private API helper verification accepts an Apple Development outer app around the ad-hoc helper", () => {
    const current = localAppleDevelopmentPrivateApiFixture();
    const verified = verifyPrivateApiHelper(current.manifest, current.binary);
    assert.equal(verified.sha256, sha256(fs.readFileSync(current.binary)));
    assert.equal(verified.packagingTransform.kind, "local-adhoc-resign-v1", "the local helper record kind is reused");
    assert.equal(verified.packagingTransform.outerSignature.kind, "apple-development");
    assert.equal(verified.packagingTransform.signature.kind, "adhoc", "the Messages helper itself stays ad-hoc");
    assert.equal(verified.sourceSignature.kind, "apple-development", "tracked source provenance remains intact");

    const tampered = fs.readFileSync(current.binary);
    tampered[64] ^= 1;
    fs.writeFileSync(current.binary, tampered);
    expectCode("PAYLOAD_HASH_MISMATCH", () => verifyPrivateApiHelper(current.manifest, current.binary));
});

test("local helper admission with an Apple Development outer app rejects near-miss records", () => {
    const mutations = [
        [
            "outer without a secure timestamp",
            entry => (entry.packagingTransform.outerSignature.secureTimestamp = false)
        ],
        ["7-key outer of kind adhoc", entry => (entry.packagingTransform.outerSignature.kind = "adhoc")],
        ["7-key outer of kind developer-id", entry => (entry.packagingTransform.outerSignature.kind = "developer-id")],
        ["7-key outer of kind certificate", entry => (entry.packagingTransform.outerSignature.kind = "certificate")],
        ["missing outer Team ID", entry => delete entry.packagingTransform.outerSignature.teamIdentifier],
        ["null outer Team ID", entry => (entry.packagingTransform.outerSignature.teamIdentifier = null)],
        [
            "lower-case outer Team ID",
            entry => (entry.packagingTransform.outerSignature.teamIdentifier = OUTER_TEAM_ID.toLowerCase())
        ],
        [
            "9-character outer Team ID",
            entry => (entry.packagingTransform.outerSignature.teamIdentifier = OUTER_TEAM_ID.slice(0, 9))
        ],
        [
            "11-character outer Team ID",
            entry => (entry.packagingTransform.outerSignature.teamIdentifier = `${OUTER_TEAM_ID}0`)
        ],
        ["numeric outer Team ID", entry => (entry.packagingTransform.outerSignature.teamIdentifier = 1234567890)],
        ["missing outer certificate", entry => delete entry.packagingTransform.outerSignature.certificateSha1],
        ["null outer certificate", entry => (entry.packagingTransform.outerSignature.certificateSha1 = null)],
        [
            "lower-case outer certificate",
            entry => (entry.packagingTransform.outerSignature.certificateSha1 = OUTER_CERTIFICATE_SHA1.toLowerCase())
        ],
        [
            "39-character outer certificate",
            entry => (entry.packagingTransform.outerSignature.certificateSha1 = OUTER_CERTIFICATE_SHA1.slice(0, 39))
        ],
        [
            "41-character outer certificate",
            entry => (entry.packagingTransform.outerSignature.certificateSha1 = `${OUTER_CERTIFICATE_SHA1}0`)
        ],
        [
            "outer certificate inside a list",
            entry => (entry.packagingTransform.outerSignature.certificateSha1 = [OUTER_CERTIFICATE_SHA1])
        ],
        ["extra outer key", entry => (entry.packagingTransform.outerSignature.requirements = "anchor apple generic")],
        ["wrong outer identifier", entry => (entry.packagingTransform.outerSignature.identifier = "other.app")],
        ["missing outer hardening", entry => delete entry.packagingTransform.outerSignature.hardenedRuntime],
        ["outer hardening off", entry => (entry.packagingTransform.outerSignature.hardenedRuntime = false)],
        ["invalid outer signature", entry => (entry.packagingTransform.outerSignature.verification = "invalid")],
        ["certificate-signed helper", entry => (entry.packagingTransform.signature.kind = "apple-development")],
        ["helper Team ID", entry => (entry.packagingTransform.signature.teamIdentifier = OUTER_TEAM_ID)],
        ["helper certificate", entry => (entry.packagingTransform.signature.certificateSha1 = OUTER_CERTIFICATE_SHA1)],
        ["Developer-ID transform kind", entry => (entry.packagingTransform.kind = "developer-id-resign-v1")]
    ];
    for (const [label, mutate] of mutations) {
        const current = localAppleDevelopmentPrivateApiFixture();
        mutate(current.document.files[0]);
        fs.writeFileSync(current.manifest, JSON.stringify(current.document));
        expectCode("PROVENANCE_UNTRUSTED", () => verifyPrivateApiHelper(current.manifest, current.binary), label);
    }
});

test("Private API helper verification rejects incomplete or mismatched Developer-ID transforms", () => {
    const mutations = [
        ["missing transform", entry => delete entry.packagingTransform],
        ["transform kind", entry => (entry.packagingTransform.kind = "unreviewed-transform")],
        ["source size", entry => (entry.packagingTransform.sourceBinarySize -= 1)],
        ["source hash", entry => (entry.packagingTransform.sourceBinarySha256 = "0".repeat(64))],
        ["final size", entry => (entry.packagingTransform.finalBinarySize -= 1)],
        ["final hash", entry => (entry.packagingTransform.finalBinarySha256 = "0".repeat(64))],
        ["missing content proof", entry => delete entry.packagingTransform.contentProof],
        ["content-proof algorithm", entry => (entry.packagingTransform.contentProof.algorithm = "unknown")],
        ["source canonical size missing", entry => delete entry.packagingTransform.contentProof.sourceCanonicalSize],
        ["source canonical size invalid", entry => (entry.packagingTransform.contentProof.sourceCanonicalSize = 0)],
        ["source canonical hash missing", entry => delete entry.packagingTransform.contentProof.sourceCanonicalSha256],
        [
            "source canonical hash invalid",
            entry => (entry.packagingTransform.contentProof.sourceCanonicalSha256 = "A".repeat(64))
        ],
        ["final canonical size missing", entry => delete entry.packagingTransform.contentProof.finalCanonicalSize],
        ["final canonical size mismatch", entry => (entry.packagingTransform.contentProof.finalCanonicalSize += 1)],
        ["final canonical hash missing", entry => delete entry.packagingTransform.contentProof.finalCanonicalSha256],
        [
            "final canonical hash mismatch",
            entry => (entry.packagingTransform.contentProof.finalCanonicalSha256 = "9".repeat(64))
        ],
        ["extra content-proof field", entry => (entry.packagingTransform.contentProof.unreviewed = true)],
        ["signature kind", entry => (entry.packagingTransform.signature.kind = "apple-development")],
        ["signature identifier", entry => (entry.packagingTransform.signature.identifier = "OtherHelper")],
        ["signature Team ID", entry => (entry.packagingTransform.signature.teamIdentifier = "OTHER12345")],
        ["signature certificate", entry => (entry.packagingTransform.signature.certificateSha1 = "0".repeat(40))],
        ["signature hardening", entry => (entry.packagingTransform.signature.hardenedRuntime = false)],
        ["signature entitlements", entry => entry.packagingTransform.signature.entitlements.push("allow-jit")],
        ["signature verification", entry => (entry.packagingTransform.signature.verification = "invalid")],
        ["signature timestamp", entry => (entry.packagingTransform.signature.secureTimestamp = false)],
        ["outer signature missing", entry => delete entry.packagingTransform.outerSignature],
        ["outer kind missing", entry => delete entry.packagingTransform.outerSignature.kind],
        ["outer kind", entry => (entry.packagingTransform.outerSignature.kind = "apple-development")],
        ["outer identifier", entry => (entry.packagingTransform.outerSignature.identifier = "com.example.other")],
        ["outer Team ID", entry => (entry.packagingTransform.outerSignature.teamIdentifier = "OTHER12345")],
        ["outer certificate", entry => (entry.packagingTransform.outerSignature.certificateSha1 = "B".repeat(40))],
        ["outer hardening", entry => (entry.packagingTransform.outerSignature.hardenedRuntime = false)],
        ["outer verification", entry => (entry.packagingTransform.outerSignature.verification = "invalid")],
        ["outer timestamp", entry => (entry.packagingTransform.outerSignature.secureTimestamp = false)]
    ];

    for (const [label, mutate] of mutations) {
        const mismatch = developerIdPrivateApiFixture();
        mutate(mismatch.document.files[0]);
        fs.writeFileSync(mismatch.manifest, JSON.stringify(mismatch.document));
        expectCode(
            "PROVENANCE_UNTRUSTED",
            () => verifyPrivateApiHelper(mismatch.manifest, mismatch.binary),
            `accepted ${label}`
        );
    }
});

test("Private API helper verification rejects paired but untrusted signer metadata", () => {
    for (const [label, mutate] of [
        [
            "paired malformed Team ID",
            transform => {
                transform.signature.teamIdentifier = "bad-team";
                transform.outerSignature.teamIdentifier = "bad-team";
            }
        ],
        [
            "paired malformed certificate",
            transform => {
                transform.signature.certificateSha1 = "G".repeat(40);
                transform.outerSignature.certificateSha1 = "G".repeat(40);
            }
        ]
    ]) {
        const mismatch = developerIdPrivateApiFixture();
        mutate(mismatch.document.files[0].packagingTransform);
        fs.writeFileSync(mismatch.manifest, JSON.stringify(mismatch.document));
        expectCode(
            "PROVENANCE_UNTRUSTED",
            () => verifyPrivateApiHelper(mismatch.manifest, mismatch.binary),
            `accepted ${label}`
        );
    }
});

test("updating helper bytes and their digest cannot bypass the exact reviewed payload gate", () => {
    const current = privateApiFixture();
    const changed = fs.readFileSync(current.binary);
    changed[0] ^= 0xff;
    fs.writeFileSync(current.binary, changed);
    current.document.files[0].sha256 = sha256(changed);
    fs.writeFileSync(current.manifest, JSON.stringify(current.document));

    assert.equal(verifyNativeBinary(current.manifest, current.binary).sha256, current.document.files[0].sha256);
    expectCode("PROVENANCE_UNTRUSTED", () => verifyPrivateApiHelper(current.manifest, current.binary));
});

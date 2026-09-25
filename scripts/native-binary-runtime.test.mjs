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
        machOUuid: "1CB7B0C1-258F-3D8C-BFBF-B8B2DC495E1E",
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
            sourceRevision: "4a18c827e56027428ac5371c76369b6bbca3e939",
            sourceBundlePath:
                "provenance/bluebubbles-helper/bluebubbles-helper-4a18c827e56027428ac5371c76369b6bbca3e939.bundle",
            sourceBundleSha256: "c93f4038eadfc37c6a1f412b11484a65b8cf479aec018bf663b67195bf53f317",
            sourceBinarySha256: "75fee2fe775ca4966450e92d1a0fd54846d9bf360e4db7f2af2312a6e24e9521"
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

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import * as asar from "@electron/asar";
import { build as buildPlist, parse as parsePlist } from "plist";
import {
    ARCHITECTURE_FILES,
    ARCHITECTURE_SPECIFIC_FILES,
    ARCHITECTURE_SPECIFIC_RESOURCES,
    ELECTRON_RUNTIME_FILES,
    MESSAGES_HELPER_PACKAGED_PATH,
    MESSAGES_HELPER_PAYLOAD,
    NATIVE_BUNDLED_LICENSE_POLICIES,
    NATIVE_LICENSE_POLICIES,
    PACKAGED_MAC_NATIVE_ADDON_MODULES,
    PACKAGED_MAC_NATIVE_ADDONS,
    PACKAGED_RUNTIME_PACKAGE_POLICIES,
    REQUIRED_FILES,
    REQUIRED_FRAMEWORK_SYMLINKS,
    REQUIRED_NATIVE_PAYLOADS,
    REQUIRED_PRIVATE_API_FILES,
    REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES,
    TRUSTED_ELECTRON_BINARY,
    UNSUPPORTED_NATIVE_PAYLOADS,
    appleDevelopmentDesignatedRequirementPattern,
    appleDevelopmentRequirement,
    daemonListsMessagesHelperDigest,
    parseVerifierArguments,
    verifyPackagedApp as verifyPackagedAppImpl
} from "./verify-packaged-app.mjs";

const temporaryRoots = [];
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const fakeApplications = new Map();
const finalizedFakeApplications = new Set();
const ASAR_INTEGRITY_BLOCK_BYTES = 4 * 1024 * 1024;
const FIXTURE_APP_UNPACKED_NATIVE_FILES = [
    "node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
    "node_modules/node-mac-contacts/build/Release/contacts.node",
    "node_modules/node-mac-permissions/build/Release/permissions.node"
].sort();
const FIXTURE_APP_UNPACKED_NATIVE_FILE_SET = new Set(FIXTURE_APP_UNPACKED_NATIVE_FILES);
const PRIVACY_ERASE_RESOURCE = "Contents/Resources/appResources/privacy-erase.sh";
const SQLITE_PROBE_RESULT = JSON.stringify({
    schemaVersion: 1,
    trees: [
        { name: "app", sqliteVersion: "3.53.4" },
        { name: "bbd", sqliteVersion: "3.53.4" }
    ]
});
const MAC_NATIVE_ADDON_PROBE_RESULT = JSON.stringify({
    schemaVersion: 1,
    modules: ["app-contacts", "app-permissions", "bbd-contacts", "bbd-permissions"].map(name => ({
        name,
        loaded: true
    }))
});
const ELECTRON_FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
const EXPECTED_ENTITLEMENTS = {
    "com.apple.security.automation.apple-events": true,
    "com.apple.security.cs.allow-jit": true,
    "com.apple.security.cs.disable-library-validation": true,
    "com.apple.security.personal-information.addressbook": true
};
const EXPECTED_JIT_ENTITLEMENTS = {
    "com.apple.security.cs.allow-jit": true
};
const NO_ENTITLEMENTS = {};
const MESSAGES_HELPER_SOURCE_REVISION = "7b5d0e16d784f88d3af0807e21fb5ef50234482f";
const MESSAGES_HELPER_SOURCE_BUNDLE_PATH =
    "provenance/bluebubbles-helper/bluebubbles-helper-7b5d0e16d784f88d3af0807e21fb5ef50234482f.bundle";
const MESSAGES_HELPER_SOURCE_BUNDLE_SHA256 = "6fff9ab6b0262e32ff91c67eebc20e7ee5700e9db4a1dfe2a93a1c032c6d6d04";
const MESSAGES_HELPER_SOURCE_BINARY_SHA256 = "7e098b21646bab9888bb0ee6264661e18cd1cd3785ab6ea7eb1c8c04ddd02938";
const MESSAGES_HELPER_UNSIGNED_SHA256 = "23ed169dbc4c708608889415756d03fcee67e2ce7d9f729ee6e424780a04f602";
const MESSAGES_HELPER_SIZE = 658480;
const MESSAGES_HELPER_MACH_O_UUID = "E4C958F9-50E3-3DDC-BCE8-4D5268D14000";
const RESIGNED_SIGNATURE_FIXTURE = Buffer.from("resigned-signature-fixture");
const DEVELOPER_ID_CERTIFICATE_FIXTURE = Buffer.from("developer-id-leaf-certificate-fixture");
const DEVELOPER_ID_CERTIFICATE_SHA1 = createHash("sha1")
    .update(DEVELOPER_ID_CERTIFICATE_FIXTURE)
    .digest("hex")
    .toUpperCase();
const MESSAGES_HELPER_SOURCE_PATH = path.join(
    repositoryRoot,
    "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib"
);
const OPTIONAL_BUNDLED_LICENSE_CONTENTS = "CocoaAsyncSocket fixture license\n";
const OPTIONAL_BUNDLED_LICENSE = {
    spdx: "BSD-3-Clause",
    sourceFile: "vendor/CocoaAsyncSocket/LICENSE",
    packagedPath: "licenses/CocoaAsyncSocket-BSD-3-Clause.txt",
    sha256: createHash("sha256").update(OPTIONAL_BUNDLED_LICENSE_CONTENTS).digest("hex")
};
const SIGNATURE_METADATA = [
    "Identifier=com.gator.server",
    "CodeDirectory v=20500 size=433 flags=0x10002(adhoc,runtime) hashes=3+7 location=embedded",
    "Signature=adhoc",
    "TeamIdentifier=not set"
].join("\n");
const MESSAGES_HELPER_SIGNATURE_METADATA = [
    "Identifier=BlueBubblesHelper",
    "CodeDirectory v=20500 size=433 flags=0x10002(adhoc,runtime) hashes=3+7 location=embedded",
    "Signature=adhoc",
    "TeamIdentifier=not set",
    "Timestamp=none"
].join("\n");

// Parts signed with an Apple Development certificate. The certificate bytes are fake: the verifier
// only ever hashes an extracted leaf certificate.
const APPLE_DEVELOPMENT_TEAM_ID = "L7FS2LN3TW";
const APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE = Buffer.from("apple-development-leaf-certificate-fixture");
const APPLE_DEVELOPMENT_CERTIFICATE_SHA1 = certificateSha1(APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE);
const OTHER_APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE = Buffer.from("another-apple-development-leaf-certificate");
const EXAMPLE_APPLE_DEVELOPMENT_NAME = "Apple Development: Example Person (ABCDE12345)";
// --local-apple-development options that match these fixtures.
const APPLE_DEVELOPMENT_OPTIONS = {
    localAppleDevelopment: true,
    expectedTeamId: APPLE_DEVELOPMENT_TEAM_ID,
    expectedCertificateSha1: APPLE_DEVELOPMENT_CERTIFICATE_SHA1
};
// What codesign prints for a certificate-signed Gator: the rule names the certificate, not a hash.
const APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT =
    'designated => identifier "com.gator.server" and anchor apple generic and certificate leaf[subject.CN] = ' +
    `"${EXAMPLE_APPLE_DEVELOPMENT_NAME}" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */`;
// codesign's own words when a -R requirement is not met (it exits with status 3).
const REQUIREMENT_FAILURE = "test-requirement: code failed to satisfy specified code requirement(s)";
const REQUIREMENT_FAILURE_PATTERN = escapeRegExp(REQUIREMENT_FAILURE);
const GATOR_RCS = "Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs";
// The 21 signed parts besides the app itself and the Messages helper, in the order they are checked.
const SIGNED_PARTS_EXCEPT_MESSAGES_HELPER = [
    "Contents/Frameworks/Gator Helper.app",
    "Contents/Frameworks/Gator Helper (Renderer).app",
    "Contents/Frameworks/Gator Helper (GPU).app",
    "Contents/Frameworks/Gator Helper (Plugin).app",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib",
    "Contents/Frameworks/Mantle.framework/Versions/A/Mantle",
    "Contents/Frameworks/ReactiveObjC.framework/Versions/A/ReactiveObjC",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
    "Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
    "Contents/Resources/app.asar.unpacked/node_modules/node-mac-contacts/build/Release/contacts.node",
    "Contents/Resources/app.asar.unpacked/node_modules/node-mac-permissions/build/Release/permissions.node",
    "Contents/Resources/bbd/node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
    "Contents/Resources/bbd/node_modules/node-mac-contacts/build/Release/contacts.node",
    "Contents/Resources/bbd/node_modules/node-mac-permissions/build/Release/permissions.node",
    GATOR_RCS,
    "Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok",
    "Contents/Resources/appResources/macos/tools/gator-video-poster/arm64/gator-video-poster"
];
// How one part of a fake package is signed. An identity without a certificate is ad-hoc.
const APPLE_DEVELOPMENT_IDENTITY = {
    authority: EXAMPLE_APPLE_DEVELOPMENT_NAME,
    certificate: APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE,
    teamIdentifier: APPLE_DEVELOPMENT_TEAM_ID,
    flags: "0x10000(runtime)",
    timestamp: "Oct 12, 2026 at 1:00:00 PM"
};
const ADHOC_IDENTITY = { flags: "0x10002(adhoc,runtime)" };
const DEVELOPER_ID_IDENTITY = {
    ...APPLE_DEVELOPMENT_IDENTITY,
    authority: "Developer ID Application: Example Person (ABCDE12345)",
    certificate: DEVELOPER_ID_CERTIFICATE_FIXTURE
};

function certificateSha1(certificate) {
    return createHash("sha1").update(certificate).digest("hex").toUpperCase();
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function successfulSignatureCommand(command, args) {
    if (command === "/bin/sh") {
        return path.basename(String(args.at(-1) ?? "")) === "BlueBubblesHelper.dylib"
            ? MESSAGES_HELPER_SIGNATURE_METADATA
            : SIGNATURE_METADATA;
    }
    if (command !== "/usr/bin/codesign") return undefined;
    if (args.includes("--sign")) {
        const target = String(args.at(-1) ?? "");
        const bytes = fs.readFileSync(target);
        if (bytes.subarray(-RESIGNED_SIGNATURE_FIXTURE.length).equals(RESIGNED_SIGNATURE_FIXTURE)) {
            fs.writeFileSync(target, bytes.subarray(0, -RESIGNED_SIGNATURE_FIXTURE.length));
        }
        return "";
    }
    if (args.includes("--entitlements")) {
        const targetName = path.basename(String(args.at(-1) ?? ""));
        if (targetName === "Gator.app" || targetName === "Gator Helper.app") {
            return buildPlist(EXPECTED_ENTITLEMENTS);
        }
        if (targetName === "Gator Helper (Renderer).app" || targetName === "Gator Helper (GPU).app") {
            return buildPlist(EXPECTED_JIT_ENTITLEMENTS);
        }
        return buildPlist(NO_ENTITLEMENTS);
    }
    return "";
}

function signatureOnlyRun(command, args) {
    const signatureResult = successfulSignatureCommand(command, args);
    if (signatureResult !== undefined) return signatureResult;
    throw new Error(`unexpected external verification before fixture rejection: ${command}`);
}

// Keep fixtures deterministic when the guard suite runs on any host. Product packages are ARM64-only.
function verifyPackagedApp(releasesDirectory, options = {}) {
    const fakeApplication = fakeApplications.get(path.resolve(releasesDirectory));
    if (fakeApplication) {
        finalizeFakeAppArchive(fakeApplication);
        listFixtureHelperInDaemon(fakeApplication);
    }
    return verifyPackagedAppImpl(releasesDirectory, {
        hostArchitecture: "arm64",
        ...options
    });
}

// Like a real build, the fixture daemon lists the digest of the helper the fixture packaged. A test
// that writes its own daemon source (anything without this marker) keeps it.
const FIXTURE_DAEMON_MARKER = "// fixture daemon: lists the packaged Messages helper\n";

function listFixtureHelperInDaemon(app) {
    const daemonEntry = path.join(app, "Contents/Resources/bbd/daemon-entry.cjs");
    const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
    let current;
    try {
        if (!fs.lstatSync(daemonEntry).isFile() || !fs.lstatSync(helper).isFile()) return;
        current = fs.readFileSync(daemonEntry, "utf8");
    } catch {
        return;
    }
    if (current !== "fixture" && !current.startsWith(FIXTURE_DAEMON_MARKER)) return;
    const digest = createHash("sha256").update(fs.readFileSync(helper)).digest("hex");
    fs.writeFileSync(
        daemonEntry,
        `${FIXTURE_DAEMON_MARKER}const FP006_MESSAGES_HELPER_SHA256S = new Set(["${digest}"]);\n`
    );
}

function fixtureAsarIntegrity(contents) {
    const blocks = [];
    for (let offset = 0; offset < contents.length; offset += ASAR_INTEGRITY_BLOCK_BYTES) {
        blocks.push(
            createHash("sha256")
                .update(contents.subarray(offset, offset + ASAR_INTEGRITY_BLOCK_BYTES))
                .digest("hex")
        );
    }
    if (blocks.length === 0) blocks.push(createHash("sha256").update(contents).digest("hex"));
    return {
        algorithm: "SHA256",
        hash: createHash("sha256").update(contents).digest("hex"),
        blockSize: ASAR_INTEGRITY_BLOCK_BYTES,
        blocks
    };
}

function buildFakeAsarDirectory(directory, relativeDirectory, state) {
    const files = {};
    for (const name of fs.readdirSync(directory).sort()) {
        const absolute = path.join(directory, name);
        const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
        const stat = fs.lstatSync(absolute);
        if (stat.isSymbolicLink()) {
            files[name] = { link: fs.readlinkSync(absolute) };
            continue;
        }
        if (stat.isDirectory()) {
            files[name] = buildFakeAsarDirectory(absolute, relative, state);
            continue;
        }
        assert.ok(stat.isFile(), `fake app.asar staging contains a non-file entry: ${relative}`);
        const contents = fs.readFileSync(absolute);
        const unpacked = FIXTURE_APP_UNPACKED_NATIVE_FILE_SET.has(relative);
        const entry = {
            size: contents.length,
            ...(unpacked ? { unpacked: true } : { offset: String(state.packedBytes) }),
            ...(stat.mode & 0o100 ? { executable: true } : {}),
            integrity: fixtureAsarIntegrity(contents)
        };
        files[name] = entry;
        if (unpacked) {
            const target = path.join(state.unpackedRoot, ...relative.split("/"));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, contents, { mode: stat.mode & 0o777 });
        } else {
            state.packed.push(contents);
            state.packedBytes += contents.length;
        }
    }
    return { files };
}

function pickleAsarHeader(headerString) {
    const source = Buffer.from(headerString, "utf8");
    const paddedSourceLength = source.length + ((4 - (source.length % 4)) % 4);
    const payloadSize = 4 + paddedSourceLength;
    const pickle = Buffer.alloc(4 + payloadSize);
    pickle.writeUInt32LE(payloadSize, 0);
    pickle.writeInt32LE(source.length, 4);
    source.copy(pickle, 8);
    return pickle;
}

function finalizeFakeAppArchive(app) {
    const resolvedApp = path.resolve(app);
    if (finalizedFakeApplications.has(resolvedApp)) return;

    const sourceRoot = path.join(app, "Contents/Resources/app");
    const archive = path.join(app, "Contents/Resources/app.asar");
    const unpackedRoot = `${archive}.unpacked`;
    assert.ok(fs.statSync(sourceRoot).isDirectory(), "fake Electron app staging tree is missing");
    fs.rmSync(archive, { force: true });
    fs.rmSync(unpackedRoot, { recursive: true, force: true });
    fs.mkdirSync(unpackedRoot, { recursive: true });

    const state = { packed: [], packedBytes: 0, unpackedRoot };
    const header = buildFakeAsarDirectory(sourceRoot, "", state);
    const headerString = JSON.stringify(header);
    const headerPickle = pickleAsarHeader(headerString);
    const sizePickle = Buffer.alloc(8);
    sizePickle.writeUInt32LE(4, 0);
    sizePickle.writeUInt32LE(headerPickle.length, 4);
    fs.writeFileSync(archive, Buffer.concat([sizePickle, headerPickle, ...state.packed]));

    const rawHeader = asar.getRawHeader(archive);
    assert.equal(rawHeader.headerString, headerString, "fake app.asar header did not round-trip");
    const infoPath = path.join(app, "Contents/Info.plist");
    const info = parsePlist(fs.readFileSync(infoPath, "utf8"));
    info.ElectronAsarIntegrity = {
        "Resources/app.asar": {
            algorithm: "SHA256",
            hash: createHash("sha256").update(rawHeader.headerString).digest("hex")
        }
    };
    fs.writeFileSync(infoPath, buildPlist(info));
    fs.rmSync(sourceRoot, { recursive: true });
    finalizedFakeApplications.add(resolvedApp);
}

function fakeElectronBinary(overrides = {}) {
    const states = Buffer.from([
        48, // RunAsNode: disabled
        48, // cookie encryption: unchanged/default disabled
        48, // NODE_OPTIONS: disabled
        48, // Node inspector arguments: disabled
        49, // embedded ASAR integrity: enabled
        49, // only-load-ASAR: enabled
        48, // browser-process-specific V8 snapshot: unchanged
        48, // extra file:// privileges: disabled
        49 // WebAssembly trap handlers: enabled
    ]);
    for (const [index, value] of Object.entries(overrides)) states[Number(index)] = value;
    return Buffer.concat([
        Buffer.from("fixture-electron-prefix"),
        ELECTRON_FUSE_SENTINEL,
        Buffer.from([1, states.length]),
        states,
        Buffer.from("fixture-electron-suffix")
    ]);
}

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    fakeApplications.clear();
    finalizedFakeApplications.clear();
});

function fakePackage(outputDirectory = "mac-arm64") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-package-test-"));
    temporaryRoots.push(root);
    const app = path.join(root, outputDirectory, "Gator.app");
    for (const relative of REQUIRED_FILES) {
        const target = path.join(app, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "fixture");
    }
    const messagesHelperSource = fs.readFileSync(MESSAGES_HELPER_SOURCE_PATH);
    assert.equal(messagesHelperSource.length, MESSAGES_HELPER_SIZE, "reviewed Messages helper fixture size changed");
    assert.equal(
        createHash("sha256").update(messagesHelperSource).digest("hex"),
        MESSAGES_HELPER_SOURCE_BINARY_SHA256,
        "reviewed Messages helper fixture digest changed"
    );
    fs.copyFileSync(MESSAGES_HELPER_SOURCE_PATH, path.join(app, MESSAGES_HELPER_PACKAGED_PATH));
    for (const policy of Object.values(NATIVE_LICENSE_POLICIES)) {
        fs.copyFileSync(
            path.join(repositoryRoot, ...policy.sourceFile.split("/")),
            path.join(app, "Contents/Resources/appResources", ...policy.packagedPath.split("/"))
        );
    }
    for (const policy of Object.values(NATIVE_BUNDLED_LICENSE_POLICIES).flat()) {
        fs.copyFileSync(
            path.join(repositoryRoot, ...policy.sourceFile.split("/")),
            path.join(app, "Contents/Resources/appResources", ...policy.packagedPath.split("/"))
        );
    }
    fs.copyFileSync(
        path.join(repositoryRoot, "packages/server/appResources/THIRD_PARTY_NOTICES.txt"),
        path.join(app, "Contents/Resources/appResources/THIRD_PARTY_NOTICES.txt")
    );
    for (const relative of ARCHITECTURE_SPECIFIC_FILES.arm64) {
        const target = path.join(app, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "fixture");
    }
    for (const relative of ARCHITECTURE_SPECIFIC_RESOURCES.arm64) {
        const target = path.join(app, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "fixture");
    }
    for (const relative of FIXTURE_APP_UNPACKED_NATIVE_FILES) {
        const source = path.join(app, "Contents/Resources/app.asar.unpacked", relative);
        const target = path.join(app, "Contents/Resources/app", relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
    }
    const uiRoot = path.join(app, "Contents/Resources/ui");
    const uiFiles = [
        "favicon.ico",
        "logo192.png",
        "manifest.json",
        "assets/index.js",
        "assets/runtime.js",
        "assets/index.css",
        "assets/icon.png"
    ];
    for (const relative of uiFiles) {
        const target = path.join(uiRoot, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "fixture");
    }
    fs.writeFileSync(
        path.join(uiRoot, "index.html"),
        `<!doctype html><html><head>
<link rel="icon" href="./favicon.ico">
<link rel="apple-touch-icon" href="./logo192.png">
<link rel="manifest" href="./manifest.json">
<link rel="modulepreload" href="./assets/runtime.js">
<link rel="stylesheet" href="./assets/index.css">
<script type="module" src="./assets/index.js"></script>
</head><body></body></html>`
    );
    fs.writeFileSync(
        path.join(uiRoot, ".vite/manifest.json"),
        JSON.stringify({
            "_runtime.js": { file: "assets/runtime.js" },
            "index.html": {
                file: "assets/index.js",
                src: "index.html",
                isEntry: true,
                imports: ["_runtime.js"],
                css: ["assets/index.css"],
                assets: ["assets/icon.png"]
            }
        })
    );
    fs.writeFileSync(
        path.join(app, "Contents/Resources/app/package.json"),
        JSON.stringify({
            name: "@bluebubbles/server",
            version: "2.0.15",
            main: "./dist/main.js"
        })
    );
    fs.writeFileSync(
        path.join(app, "Contents/Info.plist"),
        buildPlist({
            CFBundleIdentifier: "com.gator.server",
            CFBundleExecutable: "Gator",
            LSMinimumSystemVersion: "15.0"
        })
    );
    fs.writeFileSync(
        path.join(app, "Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist"),
        buildPlist({
            CFBundleIdentifier: "com.github.Electron.framework",
            CFBundleVersion: "44.10.0"
        })
    );
    const trustedNodeModules = fileURLToPath(new URL("../node_modules", import.meta.url));
    for (const tree of ["app", "bbd"]) {
        for (const policy of PACKAGED_RUNTIME_PACKAGE_POLICIES) {
            const packageRoot = path.join(app, `Contents/Resources/${tree}/node_modules/${policy.name}`);
            fs.writeFileSync(
                path.join(packageRoot, "package.json"),
                JSON.stringify({
                    name: policy.name,
                    version: policy.version,
                    main: policy.main
                })
            );
            for (const entry of policy.entries) {
                const destination = path.join(packageRoot, entry);
                fs.mkdirSync(path.dirname(destination), { recursive: true });
                fs.copyFileSync(path.join(trustedNodeModules, policy.name, entry), destination);
            }
        }
    }
    for (const [relative, policy] of Object.entries(REQUIRED_FRAMEWORK_SYMLINKS).sort(
        ([left], [right]) => Number(right.endsWith("/Versions/Current")) - Number(left.endsWith("/Versions/Current"))
    )) {
        const alias = path.join(app, relative);
        fs.mkdirSync(path.dirname(alias), { recursive: true });
        fs.symlinkSync(policy.target, alias);
    }
    const appResources = path.join(app, "Contents/Resources/appResources");
    const nativeManifest = {
        schemaVersion: 1,
        files: REQUIRED_NATIVE_PAYLOADS.map(relative => {
            const target = path.join(appResources, ...relative.split("/"));
            const contents = fs.readFileSync(target);
            const messagesHelper = relative === MESSAGES_HELPER_PAYLOAD;
            const product = messagesHelper ? "BlueBubblesHelper" : path.basename(target);
            return {
                path: `packages/server/appResources/${relative}`,
                product,
                version: messagesHelper ? "0.0.20" : "fixture",
                size: contents.length,
                sha256: createHash("sha256").update(contents).digest("hex"),
                license: structuredClone(NATIVE_LICENSE_POLICIES[product]),
                ...(Object.hasOwn(NATIVE_BUNDLED_LICENSE_POLICIES, product)
                    ? { bundledLicenses: structuredClone(NATIVE_BUNDLED_LICENSE_POLICIES[product]) }
                    : {}),
                ...(messagesHelper
                    ? {
                          architectures: ["arm64e"],
                          minimumMacOS: "26.0",
                          sdk: "27.0",
                          installName: "@rpath/BlueBubblesHelper.dylib",
                          machOUuid: MESSAGES_HELPER_MACH_O_UUID,
                          packagingPolicy: { allowedTransforms: ["developer-id-resign-v1", "local-adhoc-resign-v1"] },
                          helperRole: "messages",
                          helperProtocolVersion: 3,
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
                              sourceRevision: MESSAGES_HELPER_SOURCE_REVISION,
                              sourceBundlePath: MESSAGES_HELPER_SOURCE_BUNDLE_PATH,
                              sourceBundleSha256: MESSAGES_HELPER_SOURCE_BUNDLE_SHA256,
                              sourceBinarySize: MESSAGES_HELPER_SIZE,
                              sourceBinarySha256: MESSAGES_HELPER_SOURCE_BINARY_SHA256,
                              unsignedBuildSha256: MESSAGES_HELPER_UNSIGNED_SHA256
                          },
                          securityReview: { status: "source-reviewed" }
                      }
                    : {})
            };
        })
    };
    fs.writeFileSync(path.join(appResources, "native-binary-manifest.json"), JSON.stringify(nativeManifest));
    const electronFramework = ELECTRON_RUNTIME_FILES.find(relative => relative.endsWith("/Electron Framework"));
    assert.ok(electronFramework);
    fs.writeFileSync(path.join(app, electronFramework), fakeElectronBinary());
    fs.chmodSync(path.join(app, "Contents/MacOS/Gator"), 0o755);
    for (const relative of ELECTRON_RUNTIME_FILES) {
        fs.chmodSync(path.join(app, relative), 0o755);
    }
    for (const relative of REQUIRED_NATIVE_PAYLOADS) {
        fs.chmodSync(path.join(appResources, relative), 0o755);
    }
    addLocalAdhocMessagesHelperTransform(app);
    fakeApplications.set(path.resolve(root), app);
    return { root, app };
}

function addDeveloperIdMessagesHelperTransform(
    app,
    { teamIdentifier = "OUTERTEAM1", certificateSha1 = DEVELOPER_ID_CERTIFICATE_SHA1 } = {}
) {
    const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
    fs.writeFileSync(helper, Buffer.concat([fs.readFileSync(MESSAGES_HELPER_SOURCE_PATH), RESIGNED_SIGNATURE_FIXTURE]));
    const manifestPath = path.join(app, "Contents/Resources/appResources/native-binary-manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.size = fs.statSync(helper).size;
    entry.sha256 = createHash("sha256").update(fs.readFileSync(helper)).digest("hex");
    entry.packagingTransform = {
        kind: "developer-id-resign-v1",
        sourceBinarySize: MESSAGES_HELPER_SIZE,
        sourceBinarySha256: MESSAGES_HELPER_SOURCE_BINARY_SHA256,
        finalBinarySize: entry.size,
        finalBinarySha256: entry.sha256,
        contentProof: {
            algorithm: "codesign-adhoc-resign-v1",
            sourceCanonicalSize: MESSAGES_HELPER_SIZE,
            sourceCanonicalSha256: MESSAGES_HELPER_SOURCE_BINARY_SHA256,
            finalCanonicalSize: MESSAGES_HELPER_SIZE,
            finalCanonicalSha256: MESSAGES_HELPER_SOURCE_BINARY_SHA256
        },
        signature: {
            kind: "developer-id",
            identifier: "BlueBubblesHelper",
            teamIdentifier,
            certificateSha1,
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: true
        },
        outerSignature: {
            kind: "developer-id",
            identifier: "com.gator.server",
            teamIdentifier,
            certificateSha1,
            hardenedRuntime: true,
            verification: "valid",
            secureTimestamp: true
        }
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    return { entry, helper, manifestPath };
}

function addLocalAdhocMessagesHelperTransform(app) {
    const result = addDeveloperIdMessagesHelperTransform(app);
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.packagingTransform.kind = "local-adhoc-resign-v1";
    for (const signature of [entry.packagingTransform.signature, entry.packagingTransform.outerSignature]) {
        signature.kind = "adhoc";
        signature.secureTimestamp = false;
        delete signature.teamIdentifier;
        delete signature.certificateSha1;
    }
    fs.writeFileSync(result.manifestPath, JSON.stringify(manifest));
    return { ...result, entry };
}

function developerIdRun(
    app,
    {
        teamIdentifier = "OUTERTEAM1",
        helperMetadata,
        helperEntitlements,
        outerCertificate = DEVELOPER_ID_CERTIFICATE_FIXTURE,
        helperCertificate = outerCertificate
    } = {}
) {
    const fallback = successfulRun(app);
    return (command, args, options) => {
        if (command === "/bin/sh") {
            const target = String(args.at(-1) ?? "");
            const isMessagesHelper = path.basename(target) === "BlueBubblesHelper.dylib";
            if (isMessagesHelper && helperMetadata) return helperMetadata;
            return [
                isMessagesHelper ? "Identifier=BlueBubblesHelper" : "Identifier=com.gator.server",
                "CodeDirectory v=20500 size=433 flags=0x10000(runtime) hashes=3+7 location=embedded",
                "Authority=Developer ID Application: Example",
                `TeamIdentifier=${teamIdentifier}`,
                "Timestamp=Sep 26, 2026 at 1:00:00 PM"
            ].join("\n");
        }
        if (command === "/usr/bin/codesign" && args.includes("--sign")) {
            const target = String(args.at(-1) ?? "");
            const bytes = fs.readFileSync(target);
            const suffix = bytes.subarray(bytes.length - RESIGNED_SIGNATURE_FIXTURE.length);
            if (suffix.equals(RESIGNED_SIGNATURE_FIXTURE)) {
                fs.writeFileSync(target, bytes.subarray(0, bytes.length - RESIGNED_SIGNATURE_FIXTURE.length));
            }
            return "";
        }
        if (command === "/usr/bin/codesign") {
            const certificateArgument = args.find(argument => argument.startsWith("--extract-certificates="));
            if (certificateArgument) {
                const certificatePrefix = certificateArgument.slice("--extract-certificates=".length);
                const target = String(args.at(-1) ?? "");
                const isMessagesHelper = path.basename(target) === "BlueBubblesHelper.dylib";
                fs.writeFileSync(`${certificatePrefix}0`, isMessagesHelper ? helperCertificate : outerCertificate);
                return "";
            }
        }
        if (command === "/usr/bin/codesign" && args.includes("--entitlements")) {
            const targetName = path.basename(String(args.at(-1) ?? ""));
            if (targetName === "BlueBubblesHelper.dylib" && helperEntitlements) {
                return buildPlist(helperEntitlements);
            }
            if (targetName === "Gator.app" || targetName === "Gator Helper.app") {
                const developerIdEntitlements = { ...EXPECTED_ENTITLEMENTS };
                delete developerIdEntitlements["com.apple.security.cs.disable-library-validation"];
                return buildPlist(developerIdEntitlements);
            }
            if (targetName === "Gator Helper (Renderer).app" || targetName === "Gator Helper (GPU).app") {
                return buildPlist(EXPECTED_JIT_ENTITLEMENTS);
            }
            return buildPlist(NO_ENTITLEMENTS);
        }
        if (command === "/usr/bin/hdiutil" && args[0] === "attach") {
            const mountPoint = String(args[args.indexOf("-mountpoint") + 1]);
            fs.cpSync(app, path.join(mountPoint, "Gator.app"), {
                recursive: true,
                preserveTimestamps: true,
                verbatimSymlinks: true
            });
            return "";
        }
        if (
            (command === "/usr/bin/hdiutil" && args[0] === "detach") ||
            command === "/usr/bin/xcrun" ||
            command === "/usr/sbin/spctl"
        ) {
            return "";
        }
        return fallback(command, args, options);
    };
}

// The helper record a local-apple-development build seals: the helper re-sign is the same local
// ad-hoc one, and the outer signature names the exact certificate and team.
function addAppleDevelopmentMessagesHelperTransform(app, outerSignatureChanges = {}) {
    const result = addLocalAdhocMessagesHelperTransform(app);
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.packagingTransform.outerSignature = {
        kind: "apple-development",
        identifier: "com.gator.server",
        teamIdentifier: APPLE_DEVELOPMENT_TEAM_ID,
        certificateSha1: APPLE_DEVELOPMENT_CERTIFICATE_SHA1,
        hardenedRuntime: true,
        verification: "valid",
        secureTimestamp: true,
        ...outerSignatureChanges
    };
    fs.writeFileSync(result.manifestPath, JSON.stringify(manifest));
    return { ...result, entry };
}

function appleDevelopmentPackage() {
    const fixture = fakePackage();
    addAppleDevelopmentMessagesHelperTransform(fixture.app);
    return fixture;
}

function identityMetadata(identifier, identity) {
    return [
        `Identifier=${identifier}`,
        `CodeDirectory v=20500 size=433 flags=${identity.flags} hashes=3+7 location=embedded`,
        ...(identity.certificate
            ? [
                  `Authority=${identity.authority}`,
                  "Authority=Apple Worldwide Developer Relations Certification Authority",
                  "Authority=Apple Root CA"
              ]
            : ["Signature=adhoc"]),
        `Timestamp=${identity.timestamp ?? "none"}`,
        `TeamIdentifier=${identity.teamIdentifier ?? "not set"}`
    ].join("\n");
}

// What codesign -R decides for one fake part. Only the requirement texts the verifier writes are
// understood; any other text is a test bug, so it throws instead of passing quietly.
function fakeRequirementIsSatisfied(requirement, identifier, identity) {
    const identifierOnly = /^identifier "([^"]+)"$/.exec(requirement);
    if (identifierOnly) return identifier === identifierOnly[1];
    const certificateRule =
        /^(?:identifier "([^"]+)" and )?anchor apple generic and certificate leaf = H"([0-9A-F]{40})" and certificate leaf\[subject\.OU\] = "([^"]+)"$/.exec(
            requirement
        );
    if (!certificateRule) throw new Error(`the fake codesign cannot read this requirement: ${requirement}`);
    const [, requiredIdentifier, requiredCertificateSha1, requiredTeamIdentifier] = certificateRule;
    return (
        identity.certificate !== undefined &&
        (requiredIdentifier === undefined || requiredIdentifier === identifier) &&
        certificateSha1(identity.certificate) === requiredCertificateSha1 &&
        identity.teamIdentifier === requiredTeamIdentifier
    );
}

// A fake codesign for a local-apple-development package. The app and every part carry `signedWith`,
// except the Messages helper, which stays ad-hoc. `identities` changes how one part is signed:
// "Gator.app" for the app itself, otherwise the part's path inside the app. Unlike the ad-hoc fake,
// it checks each -R requirement against that part's identity and fails the way codesign does, so a
// wrong certificate or team can never pass by accident.
function appleDevelopmentRun(
    app,
    {
        signedWith = APPLE_DEVELOPMENT_IDENTITY,
        identities = {},
        designatedRequirement = APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT,
        calls = []
    } = {}
) {
    const fallback = successfulRun(app);
    const describePart = target => {
        if (path.basename(target) === "BlueBubblesHelper.dylib") {
            return {
                identifier: "BlueBubblesHelper",
                identity: identities[MESSAGES_HELPER_PACKAGED_PATH] ?? ADHOC_IDENTITY
            };
        }
        if (target === app) {
            return { identifier: "com.gator.server", identity: identities["Gator.app"] ?? signedWith };
        }
        const relative = path.relative(app, target);
        return { identifier: path.basename(relative), identity: identities[relative] ?? signedWith };
    };
    return (command, args, options) => {
        calls.push({ command, args, options });
        const target = String(args.at(-1) ?? "");
        if (command === "/bin/sh") {
            const { identifier, identity } = describePart(target);
            return identityMetadata(identifier, identity);
        }
        if (command === "/usr/bin/codesign" && !args.includes("--sign") && !args.includes("--entitlements")) {
            const { identifier, identity } = describePart(target);
            const requirement = args.find(argument => argument.startsWith("-R="));
            if (requirement && !fakeRequirementIsSatisfied(requirement.slice("-R=".length), identifier, identity)) {
                throw Object.assign(new Error(`Command failed: /usr/bin/codesign ${args.join(" ")}`), {
                    status: 3,
                    stderr: `${REQUIREMENT_FAILURE}\n`
                });
            }
            const certificateArgument = args.find(argument => argument.startsWith("--extract-certificates="));
            if (certificateArgument && identity.certificate) {
                fs.writeFileSync(
                    `${certificateArgument.slice("--extract-certificates=".length)}0`,
                    identity.certificate
                );
            }
            if (args.includes("--requirements")) return `${designatedRequirement}\n`;
            return "";
        }
        return fallback(command, args, options);
    };
}

function addProductionDistributionFixture(root, app) {
    fs.writeFileSync(path.join(root, "Gator.dmg"), "signed DMG fixture");
    fs.writeFileSync(
        path.join(app, "Contents/Resources/gator-build-metadata.json"),
        `${JSON.stringify(
            {
                schemaVersion: 1,
                product: "Gator",
                version: "2.0.15",
                commit: "a".repeat(40),
                sourceDirty: false,
                architecture: "arm64",
                toolchain: { node: "24.19.0", electron: "44.10.0" },
                buildTime: "2026-09-26T19:00:00.000Z",
                buildTimeSource: "source-date-epoch"
            },
            null,
            2
        )}\n`
    );
}

function setNativeBundledLicenses(app, product, bundledLicenses) {
    const manifestPath = path.join(app, "Contents/Resources/appResources/native-binary-manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const nativeEntry = manifest.files.find(entry => entry.product === product);
    assert.ok(nativeEntry);
    if (bundledLicenses === undefined) delete nativeEntry.bundledLicenses;
    else nativeEntry.bundledLicenses = bundledLicenses;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
}

function writeBundledLicense(app, contents = OPTIONAL_BUNDLED_LICENSE_CONTENTS) {
    const target = path.join(
        app,
        "Contents/Resources/appResources",
        ...OPTIONAL_BUNDLED_LICENSE.packagedPath.split("/")
    );
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
}

function successfulRun(app, architecture = "arm64", calls = []) {
    return (command, args, options) => {
        calls.push({ command, args, options });
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        if (command === "/usr/bin/lipo") {
            const relative = path.relative(app, args[1]);
            if (Object.hasOwn(REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES, relative)) {
                return `${REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES[relative].join(" ")}\n`;
            }
            return `${architecture}\n`;
        }
        if (command === "/usr/bin/otool") {
            if (args[0] === "-D" && path.relative(app, args[1]) === MESSAGES_HELPER_PACKAGED_PATH) {
                return `${args[1]}:\n@rpath/BlueBubblesHelper.dylib\n`;
            }
            assert.equal(args[0], "-l");
            assert.ok(PACKAGED_MAC_NATIVE_ADDONS.includes(path.relative(app, args[1])));
            return "Load command 1\n      cmd LC_UUID\n  cmdsize 24\n     uuid 00000000-0000-0000-0000-000000000000\n";
        }
        if (command === "/usr/bin/vtool") {
            assert.deepEqual(args, ["-show-build", path.join(app, MESSAGES_HELPER_PACKAGED_PATH)]);
            return "Load command 10\n      cmd LC_BUILD_VERSION\n platform MACOS\n    minos 26.0\n      sdk 27.0\n";
        }
        if (command === process.execPath) {
            assert.equal(options?.env?.ELECTRON_RUN_AS_NODE, undefined);
            assert.equal(options?.env?.NODE_OPTIONS, undefined);
            assert.equal(options?.timeout, 10_000);
            assert.equal(options?.maxBuffer, 64 * 1024);
            assert.equal(options?.killSignal, "SIGKILL");
            assert.match(args[2], /node_modules\/better-sqlite3$/);
            assert.deepEqual(
                args.slice(3),
                [
                    "Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/" + "darwin-arm64.node",
                    "Contents/Resources/bbd/node_modules/better-sqlite3/prebuilds/darwin-arm64.node"
                ].map(relative => path.join(app, relative))
            );
            return SQLITE_PROBE_RESULT;
        }
        if (command === TRUSTED_ELECTRON_BINARY) {
            assert.equal(options?.env?.ELECTRON_RUN_AS_NODE, "1");
            assert.equal(options?.env?.NODE_OPTIONS, undefined);
            assert.equal(options?.timeout, 10_000);
            assert.equal(options?.maxBuffer, 64 * 1024);
            assert.equal(options?.killSignal, "SIGKILL");
            assert.deepEqual(
                args.slice(2),
                PACKAGED_MAC_NATIVE_ADDON_MODULES.map(relative => path.join(app, relative))
            );
            return MAC_NATIVE_ADDON_PROBE_RESULT;
        }
        throw new Error(`unexpected command: ${command}`);
    };
}

test("packaging smoke independently verifies the signature and curated runtime architectures", () => {
    const { root, app } = fakePackage();
    const calls = [];
    const run = successfulRun(app, "arm64", calls);

    assert.equal(verifyPackagedApp(root, { run }), app);
    assert.ok(REQUIRED_FILES.includes("Contents/Resources/ui/index.html"));
    assert.ok(!REQUIRED_FILES.includes("Contents/Resources/app/dist/ui/index.html"));
    assert.ok(!REQUIRED_FILES.includes("Contents/Resources/app/dist/index.html"));
    assert.ok(REQUIRED_FILES.includes("Contents/Resources/appResources/native-binary-manifest.json"));
    assert.ok(REQUIRED_FILES.includes("Contents/Resources/appResources/THIRD_PARTY_NOTICES.txt"));
    assert.ok(REQUIRED_FILES.includes(MESSAGES_HELPER_PACKAGED_PATH));
    assert.deepEqual(REQUIRED_PRIVATE_API_FILES, ["macos11/BlueBubblesHelper.dylib"]);
    for (const policy of Object.values(NATIVE_LICENSE_POLICIES)) {
        assert.ok(REQUIRED_FILES.includes(`Contents/Resources/appResources/${policy.packagedPath}`));
    }
    for (const policy of Object.values(NATIVE_BUNDLED_LICENSE_POLICIES).flat()) {
        assert.ok(REQUIRED_FILES.includes(`Contents/Resources/appResources/${policy.packagedPath}`));
    }
    assert.deepEqual(
        { command: calls[0].command, args: calls[0].args },
        {
            command: "/usr/bin/codesign",
            args: ["--verify", "--deep", "--strict", "--verbose=2", app]
        }
    );
    assert.deepEqual(
        { command: calls[1].command, args: calls[1].args },
        {
            command: "/usr/bin/codesign",
            args: ["--verify", "--deep", "--strict", '-R=identifier "com.gator.server"', app]
        }
    );
    assert.deepEqual(
        calls.filter(({ command }) => command === "/usr/bin/lipo").map(({ command, args }) => ({ command, args })),
        [
            ...ARCHITECTURE_FILES,
            ...ARCHITECTURE_SPECIFIC_FILES.arm64,
            ...Object.keys(REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES)
        ].map(relative => ({
            command: "/usr/bin/lipo",
            args: ["-archs", path.join(app, relative)]
        }))
    );
    assert.deepEqual(
        calls.filter(({ command }) => command === "/usr/bin/otool").map(({ args }) => args),
        [
            ["-D", path.join(app, MESSAGES_HELPER_PACKAGED_PATH)],
            ...PACKAGED_MAC_NATIVE_ADDONS.map(relative => ["-l", path.join(app, relative)])
        ]
    );
    assert.deepEqual(
        calls.filter(({ command }) => command === "/usr/bin/vtool").map(({ args }) => args),
        [["-show-build", path.join(app, MESSAGES_HELPER_PACKAGED_PATH)]]
    );
    assert.equal(calls.filter(({ command }) => command === TRUSTED_ELECTRON_BINARY).length, 1);
    assert.equal(
        calls.filter(
            ({ command, args }) =>
                command === "/usr/bin/codesign" &&
                args.length === 5 &&
                args[0] === "--verify" &&
                args[1] === "--deep" &&
                args[2] === "--strict" &&
                args[3] === "--verbose=2" &&
                args[4] === app
        ).length,
        4,
        "the app seal must be authenticated before, during, and after resource inspection"
    );
    assert.ok(ELECTRON_RUNTIME_FILES.some(relative => relative.includes("Electron Framework")));
    assert.ok(ELECTRON_RUNTIME_FILES.some(relative => relative.includes("chrome_crashpad_handler")));
});

test("packaging performs its final app-seal check after native resource inspection", () => {
    const { root, app } = fakePackage();
    const fallback = successfulRun(app);
    let deepVerificationCount = 0;
    let nativeInspectionFinished = false;
    const run = (command, args, options) => {
        if (command === TRUSTED_ELECTRON_BINARY) {
            const result = fallback(command, args, options);
            nativeInspectionFinished = true;
            return result;
        }
        if (
            command === "/usr/bin/codesign" &&
            args.length === 5 &&
            args[0] === "--verify" &&
            args[1] === "--deep" &&
            args[2] === "--strict" &&
            args[3] === "--verbose=2" &&
            args[4] === app
        ) {
            deepVerificationCount += 1;
            if (deepVerificationCount === 4) {
                assert.equal(nativeInspectionFinished, true);
                throw new Error("late app-seal mutation");
            }
        }
        return fallback(command, args, options);
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /final packaged app seal verification failed/,
        "a failed final seal check must reject the package"
    );
    assert.equal(deepVerificationCount, 4);
});

test("packaging smoke requires the served dashboard to remain outside app.asar", () => {
    const { root, app } = fakePackage();
    const archivedUi = path.join(app, "Contents/Resources/app/dist/ui");
    fs.mkdirSync(archivedUi, { recursive: true });
    fs.writeFileSync(path.join(archivedUi, "index.html"), "unused archived dashboard");

    assert.throws(() => verifyPackagedApp(root, { run: signatureOnlyRun }), /browser UI must remain outside app\.asar/);
});

test("package verification rejects the retired x64 output before external inspection", () => {
    const { root, app } = fakePackage("mac-x64");
    const forbidden = () => {
        throw new Error("retired architectures must fail before external inspection");
    };
    assert.throws(() => verifyPackagedApp(root, { run: forbidden }), /ARM64-only/);
});

test("package verification rejects universal output and explicit non-ARM expectations", () => {
    const universal = fakePackage("mac-universal");
    const forbidden = () => {
        throw new Error("retired architectures must fail before external inspection");
    };
    assert.throws(() => verifyPackagedApp(universal.root, { run: forbidden }), /ARM64-only/);

    const arm = fakePackage();
    assert.throws(
        () => verifyPackagedApp(arm.root, { run: forbidden, expectedArchitectures: ["x86_64"] }),
        /accepts only one ARM64 architecture/
    );
});

test("ARM64 packaging rejects every retired Intel daemon path", () => {
    for (const retired of UNSUPPORTED_NATIVE_PAYLOADS) {
        const { root, app } = fakePackage();
        const unsupported = path.join(app, retired);
        if (retired === "Contents/Resources/app") {
            finalizeFakeAppArchive(app);
            fs.mkdirSync(unsupported, { recursive: true });
            fs.writeFileSync(path.join(unsupported, "retired-loose-app"), "retired application tree");
        } else {
            fs.mkdirSync(path.dirname(unsupported), { recursive: true });
            fs.writeFileSync(unsupported, "retired-intel-payload");
        }
        assert.throws(
            () => verifyPackagedApp(root, { run: successfulRun(app) }),
            new RegExp(`unexpectedly contains an unsupported native payload: ${retired.replaceAll("/", "\\/")}`)
        );
    }
});

test("packaging admits only the exact reviewed Messages helper file", () => {
    for (const unexpectedRelative of [
        "macos11/BlueBubblesFaceTimeHelper.dylib",
        "macos10/BlueBubblesHelper.dylib",
        "local-audit/macos11/BlueBubblesHelper.dylib",
        "macos11/UnreviewedHelper.dylib"
    ]) {
        const { root, app } = fakePackage();
        const unexpected = path.join(app, "Contents/Resources/appResources/private-api", unexpectedRelative);
        fs.mkdirSync(path.dirname(unexpected), { recursive: true });
        fs.writeFileSync(unexpected, "unreviewed helper payload");
        assert.throws(
            () => verifyPackagedApp(root, { run: signatureOnlyRun }),
            /Private API helper inventory must contain only the reviewed Messages dylib/
        );
    }
});

test("packaged Messages helper must have no entitlements and a valid nested signature", () => {
    const entitlementFixture = fakePackage();
    const entitlementBase = successfulRun(entitlementFixture.app);
    const changedEntitlements = (command, args, options) => {
        if (
            command === "/usr/bin/codesign" &&
            args.includes("--entitlements") &&
            path.basename(args.at(-1)) === "BlueBubblesHelper.dylib"
        ) {
            return buildPlist({ "com.apple.security.cs.allow-jit": true });
        }
        return entitlementBase(command, args, options);
    };
    assert.throws(
        () => verifyPackagedApp(entitlementFixture.root, { run: changedEntitlements }),
        /entitlements do not match the reviewed policy: .*BlueBubblesHelper\.dylib/
    );

    const signatureFixture = fakePackage();
    const signatureBase = successfulRun(signatureFixture.app);
    const invalidSignature = (command, args, options) => {
        if (
            command === "/usr/bin/codesign" &&
            args.includes("--verify") &&
            path.basename(args.at(-1)) === "BlueBubblesHelper.dylib"
        ) {
            throw new Error("invalid helper signature");
        }
        return signatureBase(command, args, options);
    };
    assert.throws(
        () => verifyPackagedApp(signatureFixture.root, { run: invalidSignature }),
        /BlueBubblesHelper\.dylib signature verification failed/
    );
});

test("local packaging requires an actual ad-hoc helper and outer signing profile", () => {
    const cases = [
        [
            "Apple Development signature",
            MESSAGES_HELPER_SIGNATURE_METADATA.replace("Signature=adhoc", "Authority=Apple Development: Example"),
            /must use an ad-hoc signature/
        ],
        [
            "extra signing flag",
            MESSAGES_HELPER_SIGNATURE_METADATA.replace("0x10002(adhoc,runtime)", "0x10102(adhoc,hard,runtime)"),
            /must use an ad-hoc CodeDirectory/
        ],
        [
            "missing ad-hoc flag",
            MESSAGES_HELPER_SIGNATURE_METADATA.replace("0x10002(adhoc,runtime)", "0x10000(runtime)"),
            /must use an ad-hoc CodeDirectory/
        ],
        [
            "missing hardened runtime",
            MESSAGES_HELPER_SIGNATURE_METADATA.replace("0x10002(adhoc,runtime)", "0x2(adhoc)"),
            /must enable the hardened runtime/
        ],
        [
            "Team ID",
            MESSAGES_HELPER_SIGNATURE_METADATA.replace("TeamIdentifier=not set", "TeamIdentifier=OTHERTEAM2"),
            /must not have a Team ID/
        ],
        [
            "certificate authority",
            MESSAGES_HELPER_SIGNATURE_METADATA + "\nAuthority=Apple Development: Example",
            /must not have a signing certificate/
        ],
        [
            "secure timestamp",
            MESSAGES_HELPER_SIGNATURE_METADATA.replace("Timestamp=none", "Timestamp=Oct 4, 2026 at 12:00:00 PM"),
            /must not have a secure signing timestamp/
        ]
    ];
    for (const [name, metadata, expected] of cases) {
        for (const target of ["BlueBubblesHelper.dylib", "Gator.app"]) {
            const { root, app } = fakePackage();
            const fallback = successfulRun(app);
            const run = (command, args, options) => {
                if (command === "/bin/sh" && path.basename(String(args.at(-1) ?? "")) === target) {
                    return target === "Gator.app"
                        ? metadata.replace("Identifier=BlueBubblesHelper", "Identifier=com.gator.server")
                        : metadata;
                }
                return fallback(command, args, options);
            };
            assert.throws(() => verifyPackagedApp(root, { run }), expected, `${target}: ${name}`);
        }
    }
});

test("an ad-hoc package must not contain a certificate-signed part", () => {
    const { root, app } = fakePackage();
    const withPartMetadata = (part, metadata) => {
        const fallback = successfulRun(app);
        return (command, args, options) =>
            command === "/bin/sh" && path.relative(app, String(args.at(-1) ?? "")) === part
                ? metadata
                : fallback(command, args, options);
    };
    const gatorRcs = `local packaged component ${escapeRegExp(GATOR_RCS)}`;
    for (const [name, metadata, expected] of [
        [
            "signing certificate",
            `${SIGNATURE_METADATA}\nAuthority=${EXAMPLE_APPLE_DEVELOPMENT_NAME}`,
            new RegExp(`${gatorRcs} must not have a signing certificate`)
        ],
        [
            "Team ID",
            SIGNATURE_METADATA.replace("TeamIdentifier=not set", `TeamIdentifier=${APPLE_DEVELOPMENT_TEAM_ID}`),
            new RegExp(`${gatorRcs} must not have a Team ID`)
        ],
        [
            "secure timestamp",
            `${SIGNATURE_METADATA}\nTimestamp=Oct 12, 2026 at 1:00:00 PM`,
            new RegExp(`${gatorRcs} must not have a secure signing timestamp`)
        ]
    ]) {
        assert.throws(() => verifyPackagedApp(root, { run: withPartMetadata(GATOR_RCS, metadata) }), expected, name);
    }

    // Every part is held to this, not only gator-rcs. The Messages helper has its own ad-hoc checks.
    for (const part of SIGNED_PARTS_EXCEPT_MESSAGES_HELPER) {
        const metadata = identityMetadata(path.basename(part), APPLE_DEVELOPMENT_IDENTITY);
        assert.throws(
            () => verifyPackagedApp(root, { run: withPartMetadata(part, metadata) }),
            new RegExp(`local packaged component ${escapeRegExp(part)} must use an ad-hoc signature`),
            part
        );
    }
});

test("local packaging rejects extracted certificates even when metadata claims an ad-hoc signature", () => {
    for (const target of ["Gator.app", "BlueBubblesHelper.dylib"]) {
        const { root, app } = fakePackage();
        const fallback = successfulRun(app);
        const run = (command, args, options) => {
            const certificateArgument = args.find(argument => argument.startsWith("--extract-certificates="));
            if (command === "/usr/bin/codesign" && certificateArgument && path.basename(args.at(-1)) === target) {
                fs.writeFileSync(
                    `${certificateArgument.slice("--extract-certificates=".length)}0`,
                    "unexpected certificate"
                );
            }
            return fallback(command, args, options);
        };
        assert.throws(() => verifyPackagedApp(root, { run }), /must not have a signing certificate/, target);
    }
});

test("local packaging rejects changed Messages helper bytes", () => {
    const { root, app } = fakePackage();
    const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
    const changed = fs.readFileSync(helper);
    changed[0] ^= 0xff;
    fs.writeFileSync(helper, changed);

    assert.throws(() => verifyPackagedApp(root, { run: signatureOnlyRun }), /helper transform final hash is incorrect/);
});

test("a Developer-ID Messages helper must use the outer app Team ID", () => {
    const { root, app } = fakePackage();
    const outerTeam = "OUTERTEAM1";
    const run = (command, args) => {
        if (command === "/bin/sh") {
            const isMessagesHelper = path.basename(args.at(-1)) === "BlueBubblesHelper.dylib";
            const team = isMessagesHelper ? "OTHERTEAM2" : outerTeam;
            return [
                isMessagesHelper ? "Identifier=BlueBubblesHelper" : "Identifier=com.gator.server",
                "CodeDirectory v=20500 size=433 flags=0x10000(runtime) hashes=3+7 location=embedded",
                "Authority=Developer ID Application: Example",
                `TeamIdentifier=${team}`,
                "Timestamp=Sep 18, 2026 at 1:00:00 PM"
            ].join("\n");
        }
        if (command === "/usr/bin/codesign") {
            const certificateArgument = args.find(argument => argument.startsWith("--extract-certificates="));
            if (certificateArgument) {
                const certificatePrefix = certificateArgument.slice("--extract-certificates=".length);
                fs.writeFileSync(`${certificatePrefix}0`, DEVELOPER_ID_CERTIFICATE_FIXTURE);
                return "";
            }
        }
        if (command === "/usr/bin/codesign" && args.includes("--entitlements")) {
            const targetName = path.basename(String(args.at(-1) ?? ""));
            if (targetName === "Gator.app" || targetName === "Gator Helper.app") {
                const developerIdEntitlements = { ...EXPECTED_ENTITLEMENTS };
                delete developerIdEntitlements["com.apple.security.cs.disable-library-validation"];
                return buildPlist(developerIdEntitlements);
            }
            if (targetName === "Gator Helper (Renderer).app" || targetName === "Gator Helper (GPU).app") {
                return buildPlist(EXPECTED_JIT_ENTITLEMENTS);
            }
            return buildPlist(NO_ENTITLEMENTS);
        }
        if (command === "/usr/bin/codesign") return "";
        throw new Error(`unexpected command before Team ID rejection: ${command}`);
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /packaged component must use the outer app Team ID: .*BlueBubblesHelper\.dylib/
    );
});

test("packaging accepts a local ad-hoc transform only with independently verified content and signatures", () => {
    const { root, app } = fakePackage();
    assert.equal(verifyPackagedApp(root, { run: successfulRun(app) }), app);
});

test("packaging rejects missing, mixed-profile, or unapproved local transform evidence", () => {
    const mutations = [
        [
            entry => {
                delete entry.packagingTransform;
            },
            /local ad-hoc helper transform is missing/
        ],
        [
            entry => {
                entry.packagingTransform.kind = "developer-id-resign-v1";
            },
            /local ad-hoc helper transform is missing/
        ],
        [
            entry => {
                entry.packagingPolicy.allowedTransforms.push("unknown-v1");
            },
            /packaging policy does not match/
        ],
        [
            entry => {
                entry.packagingTransform.signature.teamIdentifier = "FORGEDTEAM";
            },
            /actual local ad-hoc signature/
        ],
        [
            entry => {
                entry.packagingTransform.signature.certificateSha1 = "A".repeat(40);
            },
            /actual local ad-hoc signature/
        ],
        [
            entry => {
                entry.packagingTransform.outerSignature.kind = "developer-id";
            },
            /actual outer local ad-hoc signature/
        ],
        [
            entry => {
                entry.packagingTransform.outerSignature.secureTimestamp = true;
            },
            /actual outer local ad-hoc signature/
        ],
        [
            entry => {
                entry.packagingTransform.contentProof.sourceCanonicalSha256 = "0".repeat(64);
            },
            /independently recomputed canonical bytes/
        ]
    ];
    for (const [mutate, expected] of mutations) {
        const { root, app } = fakePackage();
        const manifestPath = path.join(app, "Contents/Resources/appResources/native-binary-manifest.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        mutate(manifest.files.find(candidate => candidate.product === "BlueBubblesHelper"));
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        assert.throws(() => verifyPackagedApp(root, { run: successfulRun(app) }), expected);
    }
});

test("packaging rejects local signing evidence under a Developer-ID outer signature", () => {
    const { root, app } = fakePackage();
    assert.throws(
        () => verifyPackagedApp(root, { run: developerIdRun(app) }),
        /Developer-ID helper transform is missing/
    );
});

test("local packaging rejects changed executable bytes even when final hashes are refreshed", () => {
    const { root, app } = fakePackage();
    const { helper, manifestPath } = addLocalAdhocMessagesHelperTransform(app);
    const changed = fs.readFileSync(helper);
    changed[0] ^= 0xff;
    fs.writeFileSync(helper, changed);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.sha256 = createHash("sha256").update(changed).digest("hex");
    entry.packagingTransform.finalBinarySha256 = entry.sha256;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(
        () => verifyPackagedApp(root, { run: successfulRun(app) }),
        /source and final contents are not canonically equivalent/
    );
});

test("packaging binds helper signature inspection to the exact bytes used for canonical proof", () => {
    const { root, app } = fakePackage();
    const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
    const approved = fs.readFileSync(helper);
    const forbiddenSignature = Buffer.from("unapproved-signature-fixture");
    const unapproved = Buffer.concat([fs.readFileSync(MESSAGES_HELPER_SOURCE_PATH), forbiddenSignature]);
    const manifestPath = path.join(app, "Contents/Resources/appResources/native-binary-manifest.json");
    const fallback = successfulRun(app);
    let swaps = 0;
    const run = (command, args, options) => {
        const target = String(args.at(-1) ?? "");
        if (command === "/usr/bin/codesign" && args.includes("--sign")) {
            const bytes = fs.readFileSync(target);
            if (bytes.subarray(-forbiddenSignature.length).equals(forbiddenSignature)) {
                fs.writeFileSync(target, bytes.subarray(0, -forbiddenSignature.length));
                return "";
            }
        }
        // Model a writer switching signing-only bytes around every live-path signature read.
        // The unapproved signature is left in place for the later stable content snapshot.
        if (target === helper && command === "/usr/bin/codesign" && args.includes("--verify")) {
            fs.writeFileSync(helper, approved);
        }
        if (
            command === "/bin/sh" &&
            path.basename(target) === "BlueBubblesHelper.dylib" &&
            fs.readFileSync(target).equals(unapproved)
        ) {
            return MESSAGES_HELPER_SIGNATURE_METADATA.replace(
                "Signature=adhoc",
                "Authority=Apple Development: Unapproved"
            );
        }
        const result = fallback(command, args, options);
        if (
            command === "/usr/bin/codesign" &&
            args.includes("--entitlements") &&
            path.basename(target) === "BlueBubblesHelper.dylib"
        ) {
            fs.writeFileSync(helper, unapproved);
            const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
            entry.size = unapproved.length;
            entry.sha256 = createHash("sha256").update(unapproved).digest("hex");
            entry.packagingTransform.finalBinarySize = entry.size;
            entry.packagingTransform.finalBinarySha256 = entry.sha256;
            fs.writeFileSync(manifestPath, JSON.stringify(manifest));
            swaps += 1;
        }
        return result;
    };
    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /Messages helper changed after signature inspection|must use an ad-hoc signature|packaged signing identity changed/
    );
    assert.ok(swaps > 0);
});

test("packaging rejects helper substitution after its content proof even with unchanged signature metadata", () => {
    for (const developerId of [false, true]) {
        const { root, app } = fakePackage();
        if (developerId) addDeveloperIdMessagesHelperTransform(app);
        const fallback = developerId ? developerIdRun(app) : successfulRun(app);
        let replaced = false;
        const run = (command, args, options) => {
            const result = fallback(command, args, options);
            if (command === TRUSTED_ELECTRON_BINARY) {
                const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
                const changed = fs.readFileSync(helper);
                changed[0] ^= 0xff;
                fs.writeFileSync(helper, changed);
                replaced = true;
            }
            return result;
        };
        assert.throws(() => verifyPackagedApp(root, { run }), /Messages helper changed after its content proof/);
        assert.equal(replaced, true);
    }
});

test("packaging accepts a Developer-ID helper only with matching outer-sealed transform evidence", () => {
    const { root, app } = fakePackage();
    addDeveloperIdMessagesHelperTransform(app);
    assert.equal(verifyPackagedApp(root, { run: developerIdRun(app) }), app);
});

test("production packaging accepts the externally required Developer Team ID through the DMG gate", () => {
    const { root, app } = fakePackage();
    const expectedTeamId = "OUTERTEAM1";
    addDeveloperIdMessagesHelperTransform(app, { teamIdentifier: expectedTeamId });
    addProductionDistributionFixture(root, app);

    assert.equal(
        verifyPackagedApp(root, {
            run: developerIdRun(app, { teamIdentifier: expectedTeamId }),
            production: true,
            expectedTeamId
        }),
        app
    );

    const rejected = fakePackage();
    assert.throws(
        () =>
            verifyPackagedApp(rejected.root, {
                run: developerIdRun(rejected.app, { teamIdentifier: expectedTeamId }),
                production: true,
                expectedTeamId: "OTHERTEAM2"
            }),
        /production packaged app does not use the expected Developer Team ID/
    );
});

test("packaging rejects matching recorded fingerprints when both differ from the actual certificate", () => {
    const { root, app } = fakePackage();
    const { manifestPath } = addDeveloperIdMessagesHelperTransform(app);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    const wrongCertificateSha1 = "0".repeat(40);
    entry.packagingTransform.signature.certificateSha1 = wrongCertificateSha1;
    entry.packagingTransform.outerSignature.certificateSha1 = wrongCertificateSha1;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
        () => verifyPackagedApp(root, { run: developerIdRun(app) }),
        /helper transform does not match the actual Developer-ID signature/
    );
});

test("packaging rejects an actual helper certificate that differs from the outer certificate", () => {
    const { root, app } = fakePackage();
    addDeveloperIdMessagesHelperTransform(app);

    assert.throws(
        () =>
            verifyPackagedApp(root, {
                run: developerIdRun(app, {
                    helperCertificate: Buffer.from("different-helper-leaf-certificate-fixture")
                })
            }),
        /Messages helper must use the outer app signing certificate/
    );
});

test("packaging rejects a content mutation hidden behind a Developer-ID signature transform", () => {
    const { root, app } = fakePackage();
    const { helper, manifestPath } = addDeveloperIdMessagesHelperTransform(app);
    const changed = fs.readFileSync(helper);
    changed[0] ^= 0xff;
    fs.writeFileSync(helper, changed);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.size = changed.length;
    entry.sha256 = createHash("sha256").update(changed).digest("hex");
    entry.packagingTransform.finalBinarySize = entry.size;
    entry.packagingTransform.finalBinarySha256 = entry.sha256;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
        () => verifyPackagedApp(root, { run: developerIdRun(app) }),
        /Messages helper source and final contents are not canonically equivalent/
    );
});

test("packaging rejects Developer-ID helper evidence that does not match the outer signer", () => {
    const { root, app } = fakePackage();
    const { manifestPath } = addDeveloperIdMessagesHelperTransform(app);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest.files.find(candidate => candidate.product === "BlueBubblesHelper");
    entry.packagingTransform.outerSignature.certificateSha1 = "B".repeat(40);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
        () => verifyPackagedApp(root, { run: developerIdRun(app) }),
        /helper transform certificate does not match the outer signer/
    );
});

test("the verifier command line accepts exactly three shapes", () => {
    const noFlags = {
        production: false,
        localAppleDevelopment: false,
        expectedTeamId: undefined,
        expectedCertificateSha1: undefined
    };
    assert.deepEqual(parseVerifierArguments([]), { releasesDir: "packages/server/releases", ...noFlags });
    assert.deepEqual(parseVerifierArguments(["out"]), { releasesDir: "out", ...noFlags });
    assert.deepEqual(parseVerifierArguments(["out", "--production", "--team-id", "OUTERTEAM1"]), {
        ...noFlags,
        releasesDir: "out",
        production: true,
        expectedTeamId: "OUTERTEAM1"
    });
    // The exact shape the package:local-signed script passes.
    assert.deepEqual(
        parseVerifierArguments([
            "packages/server/releases",
            "--local-apple-development",
            "--team-id",
            "L7FS2LN3TW",
            "--certificate-sha1",
            "250D123DD98D8292B2CB88D9224F9CF88496494D"
        ]),
        {
            ...noFlags,
            releasesDir: "packages/server/releases",
            localAppleDevelopment: true,
            expectedTeamId: "L7FS2LN3TW",
            expectedCertificateSha1: "250D123DD98D8292B2CB88D9224F9CF88496494D"
        }
    );
});

test("the verifier command line refuses anything else", () => {
    const team = "L7FS2LN3TW";
    const sha1 = "250D123DD98D8292B2CB88D9224F9CF88496494D";
    const local = (teamId, certificate) => [
        "--local-apple-development",
        "--team-id",
        teamId,
        "--certificate-sha1",
        certificate
    ];
    for (const [argv, expected] of [
        [["--production", "--production", "--team-id", team], /--production was given more than once/],
        [[...local(team, sha1), "--local-apple-development"], /--local-apple-development was given more than once/],
        [["--production", "--team-id", team, "--team-id", team], /--team-id was given more than once/],
        [[...local(team, sha1), "--certificate-sha1", sha1], /--certificate-sha1 was given more than once/],
        [["--production", ...local(team, sha1)], /--production and --local-apple-development cannot be combined/],
        [["--certificate-sha1", sha1], /--certificate-sha1 is valid only with --local-apple-development/],
        [
            ["--production", "--team-id", team, "--certificate-sha1", sha1],
            /--certificate-sha1 is valid only with --local-apple-development/
        ],
        [["--team-id", team], /--team-id is valid only with --production or --local-apple-development/],
        // An empty shell variable in quotes arrives as "", an unset one without quotes not at all.
        [local(team, ""), /--certificate-sha1 needs a value/],
        [local(team, sha1).slice(0, -1), /--certificate-sha1 needs a value/],
        [local("", sha1), /--team-id needs a value/],
        [local(team, "--production"), /--certificate-sha1 needs a value/],
        [["--production"], /--team-id must be the 10-character Team ID in capital letters/],
        [["--local-apple-development", "--certificate-sha1", sha1], /--team-id must be the 10-character Team ID/],
        [local(team.toLowerCase(), sha1), /--team-id must be the 10-character Team ID/],
        [local(team.slice(1), sha1), /--team-id must be the 10-character Team ID/],
        [["--local-apple-development", "--team-id", team], /--certificate-sha1 must be the certificate's 40-character/],
        [local(team, sha1.toLowerCase()), /--certificate-sha1 must be the certificate's 40-character/],
        [local(team, sha1.slice(1)), /--certificate-sha1 must be the certificate's 40-character/],
        [local(team, `${sha1}0`), /--certificate-sha1 must be the certificate's 40-character/],
        [local(team, ` ${sha1}`), /--certificate-sha1 must be the certificate's 40-character/],
        [local(team, `${sha1} `), /--certificate-sha1 must be the certificate's 40-character/],
        [["one", "two"], /only one releases directory can be given/],
        [["--releases", "out"], /unknown option --releases/]
    ]) {
        assert.throws(() => parseVerifierArguments(argv), expected, argv.join(" "));
    }
});

test("the verifier script reads its command line before it looks for a package", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-verifier-command-line-"));
    temporaryRoots.push(root);
    const missing = path.join(root, "missing-releases");
    const script = fileURLToPath(new URL("./verify-packaged-app.mjs", import.meta.url));
    const runScript = certificate =>
        spawnSync(
            process.execPath,
            [
                script,
                missing,
                "--local-apple-development",
                "--team-id",
                "L7FS2LN3TW",
                "--certificate-sha1",
                certificate
            ],
            { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } }
        );

    const refused = runScript("");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /--certificate-sha1 needs a value/);
    assert.doesNotMatch(refused.stderr, /package output directory does not exist/);

    const accepted = runScript("250D123DD98D8292B2CB88D9224F9CF88496494D");
    assert.equal(accepted.status, 1);
    assert.match(accepted.stderr, /package output directory does not exist: .*missing-releases/);
});

test("package verification refuses mixed or incomplete signing modes before any external command", () => {
    const { root } = fakePackage();
    const forbidden = () => {
        throw new Error("signing modes must be checked before any external command");
    };
    const team = APPLE_DEVELOPMENT_TEAM_ID;
    const sha1 = APPLE_DEVELOPMENT_CERTIFICATE_SHA1;
    for (const [options, expected] of [
        [
            { production: true, localAppleDevelopment: true, expectedTeamId: team, expectedCertificateSha1: sha1 },
            /production and local Apple Development verification cannot be combined/
        ],
        [{ localAppleDevelopment: true, expectedCertificateSha1: sha1 }, /requires an exact Team ID/],
        [{ localAppleDevelopment: true, expectedTeamId: "OUTERTEAM", expectedCertificateSha1: sha1 }, /exact Team ID/],
        [{ localAppleDevelopment: true, expectedTeamId: team }, /requires the exact certificate SHA-1/],
        [
            { localAppleDevelopment: true, expectedTeamId: team, expectedCertificateSha1: sha1.toLowerCase() },
            /requires the exact certificate SHA-1/
        ],
        [
            { localAppleDevelopment: true, expectedTeamId: team, expectedCertificateSha1: ` ${sha1}` },
            /requires the exact certificate SHA-1/
        ],
        [
            { localAppleDevelopment: "yes", expectedTeamId: team, expectedCertificateSha1: sha1 },
            /localAppleDevelopment must be a boolean/
        ],
        [
            { production: true, expectedTeamId: team, expectedCertificateSha1: sha1 },
            /--certificate-sha1 is valid only with local Apple Development verification/
        ],
        [{ expectedCertificateSha1: sha1 }, /--certificate-sha1 is valid only with local Apple Development/],
        [{ expectedTeamId: team }, /--team-id is valid only with production or local Apple Development verification/]
    ]) {
        assert.throws(() => verifyPackagedApp(root, { run: forbidden, ...options }), expected);
    }
});

test("local Apple Development verification accepts the exact certificate on every part but the ad-hoc helper", () => {
    const { root, app } = appleDevelopmentPackage();
    const calls = [];
    assert.equal(
        verifyPackagedApp(root, { run: appleDevelopmentRun(app, { calls }), ...APPLE_DEVELOPMENT_OPTIONS }),
        app
    );

    const certificateRule =
        `anchor apple generic and certificate leaf = H"${APPLE_DEVELOPMENT_CERTIFICATE_SHA1}" and ` +
        `certificate leaf[subject.OU] = "${APPLE_DEVELOPMENT_TEAM_ID}"`;
    const onePass = [
        ["--verify", "--deep", "--strict", `-R=identifier "com.gator.server" and ${certificateRule}`, app],
        ...SIGNED_PARTS_EXCEPT_MESSAGES_HELPER.map(relative => [
            "--verify",
            "--strict",
            "--verbose=2",
            `-R=${certificateRule}`,
            path.join(app, relative)
        ])
    ];
    // Three signature passes: before, during and after the resource checks.
    assert.deepEqual(
        calls
            .filter(({ args }) => args.some(argument => argument.startsWith("-R=")))
            .map(({ command, args }) => [command, ...args]),
        [...onePass, ...onePass, ...onePass].map(args => ["/usr/bin/codesign", ...args])
    );
    const helperChecks = calls.filter(
        ({ command, args }) =>
            command === "/usr/bin/codesign" &&
            args[0] === "--verify" &&
            path.basename(String(args.at(-1))) === "BlueBubblesHelper.dylib"
    );
    assert.equal(helperChecks.length, 3);
    assert.ok(
        helperChecks.every(({ args }) => !args.some(argument => argument.startsWith("-R="))),
        "the ad-hoc Messages helper gets no certificate rule"
    );
    assert.deepEqual(
        calls.filter(({ args }) => args.includes("--requirements")).map(({ args }) => args),
        Array(3).fill(["--display", "--requirements", "-", app])
    );
});

test("local Apple Development verification refuses another certificate or team on the app or any part", () => {
    const { root, app } = appleDevelopmentPackage();
    const verifyWith =
        (runOptions, options = APPLE_DEVELOPMENT_OPTIONS) =>
        () =>
            verifyPackagedApp(root, { run: appleDevelopmentRun(app, runOptions), ...options });
    const appFailure = new RegExp(`packaged app identifier verification failed: ${REQUIREMENT_FAILURE_PATTERN}`);
    const partFailure = part =>
        new RegExp(
            `packaged component ${escapeRegExp(part)} signature verification failed: ${REQUIREMENT_FAILURE_PATTERN}`
        );
    const otherCertificate = {
        ...APPLE_DEVELOPMENT_IDENTITY,
        certificate: OTHER_APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE
    };
    const otherTeam = { ...APPLE_DEVELOPMENT_IDENTITY, teamIdentifier: "OTHERTEAM9" };

    for (const identity of [otherCertificate, otherTeam, ADHOC_IDENTITY, DEVELOPER_ID_IDENTITY]) {
        assert.throws(verifyWith({ identities: { "Gator.app": identity } }), appFailure);
        assert.throws(verifyWith({ identities: { [GATOR_RCS]: identity } }), partFailure(GATOR_RCS));
    }
    for (const part of SIGNED_PARTS_EXCEPT_MESSAGES_HELPER) {
        assert.throws(verifyWith({ identities: { [part]: otherTeam } }), partFailure(part), part);
    }
    // The expected values are used exactly as given.
    assert.throws(
        verifyWith({}, { ...APPLE_DEVELOPMENT_OPTIONS, expectedCertificateSha1: "0".repeat(40) }),
        appFailure
    );
    assert.throws(verifyWith({}, { ...APPLE_DEVELOPMENT_OPTIONS, expectedTeamId: "OTHERTEAM9" }), appFailure);
});

test("local Apple Development verification compares the app's extracted leaf certificate with the expected SHA-1", () => {
    // Models the app changing between the -R check and the certificate read: -R saw the expected
    // certificate, the extracted leaf is another one, and the sealed record agrees with that leaf.
    const { root, app } = fakePackage();
    addAppleDevelopmentMessagesHelperTransform(app, {
        certificateSha1: certificateSha1(OTHER_APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE)
    });
    const fallback = appleDevelopmentRun(app);
    const run = (command, args, options) => {
        const certificateArgument = args.find(argument => argument.startsWith("--extract-certificates="));
        if (command === "/usr/bin/codesign" && certificateArgument && args.at(-1) === app) {
            fs.writeFileSync(
                `${certificateArgument.slice("--extract-certificates=".length)}0`,
                OTHER_APPLE_DEVELOPMENT_CERTIFICATE_FIXTURE
            );
            return "";
        }
        return fallback(command, args, options);
    };
    assert.throws(
        () => verifyPackagedApp(root, { run, ...APPLE_DEVELOPMENT_OPTIONS }),
        /Apple Development packaged app is not signed with the expected certificate/
    );
});

test("local Apple Development verification checks each signature's certificate kind, flags and timestamp", () => {
    const { root, app } = appleDevelopmentPackage();
    const verifyWith = (part, identity) => () =>
        verifyPackagedApp(root, {
            run: appleDevelopmentRun(app, { identities: { [part]: identity } }),
            ...APPLE_DEVELOPMENT_OPTIONS
        });
    const appDescription = "Apple Development packaged app";
    const partDescription = `Apple Development packaged component ${escapeRegExp(GATOR_RCS)}`;
    // Each identity below still satisfies the -R rule, so only the signature details can refuse it.
    for (const [name, identity, appExpected, partExpected] of [
        [
            "no timestamp",
            { ...APPLE_DEVELOPMENT_IDENTITY, timestamp: undefined },
            new RegExp(`${appDescription} must have a secure signing timestamp`),
            new RegExp(`${partDescription} must have a secure signing timestamp`)
        ],
        [
            "no flags",
            { ...APPLE_DEVELOPMENT_IDENTITY, flags: "0x0(none)" },
            /packaged app must enable the hardened runtime/,
            new RegExp(`${partDescription} must use a CodeDirectory with only the runtime flag`)
        ],
        [
            "an extra flag",
            { ...APPLE_DEVELOPMENT_IDENTITY, flags: "0x10200(kill,runtime)" },
            new RegExp(`${appDescription} must use a CodeDirectory with only the runtime flag`),
            new RegExp(`${partDescription} must use a CodeDirectory with only the runtime flag`)
        ],
        [
            "Developer ID details",
            { ...APPLE_DEVELOPMENT_IDENTITY, authority: "Developer ID Application: Example Person (ABCDE12345)" },
            new RegExp(`${appDescription} must be signed with an Apple Development certificate`),
            new RegExp(`${partDescription} must be signed with an Apple Development certificate`)
        ]
    ]) {
        assert.throws(verifyWith("Gator.app", identity), appExpected, `app: ${name}`);
        assert.throws(verifyWith(GATOR_RCS, identity), partExpected, `gator-rcs: ${name}`);
    }
});

test("local Apple Development verification checks the Electron helper bundles again in the runtime loop", () => {
    // Each pass reads a helper bundle twice: in the parts loop, then in the hardened-runtime loop.
    // The second read is held to the same team and timestamp.
    const gpuHelper = "Contents/Frameworks/Gator Helper (GPU).app";
    for (const [changed, expected] of [
        [
            { ...APPLE_DEVELOPMENT_IDENTITY, teamIdentifier: "OTHERTEAM9" },
            /Apple Development packaged helper must use Team ID L7FS2LN3TW: .*Gator Helper \(GPU\)\.app/
        ],
        [
            { ...APPLE_DEVELOPMENT_IDENTITY, timestamp: undefined },
            /Apple Development packaged helper .*Gator Helper \(GPU\)\.app must have a secure signing timestamp/
        ]
    ]) {
        const { root, app } = appleDevelopmentPackage();
        const fallback = appleDevelopmentRun(app);
        let reads = 0;
        const run = (command, args, options) => {
            if (command === "/bin/sh" && args.at(-1) === path.join(app, gpuHelper)) {
                reads += 1;
                if (reads === 2) return identityMetadata(path.basename(gpuHelper), changed);
            }
            return fallback(command, args, options);
        };
        assert.throws(() => verifyPackagedApp(root, { run, ...APPLE_DEVELOPMENT_OPTIONS }), expected);
        assert.equal(reads, 2);
    }
});

test("local Apple Development verification requires the designated requirement that names the certificate", () => {
    const { root, app } = appleDevelopmentPackage();
    for (const designatedRequirement of [
        '# designated => cdhash H"6f1e4a0b9c3d2e5f708192a3b4c5d6e7f8091a2b"',
        'designated => identifier "com.gator.server"',
        'designated => anchor apple generic and identifier "com.gator.server" and (certificate ' +
            "leaf[field.1.2.840.113635.100.6.1.9] /* exists */ or certificate 1[field.1.2.840.113635.100.6.2.6] " +
            "/* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate " +
            "leaf[subject.OU] = L7FS2LN3TW)",
        APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT.replace('"com.gator.server"', '"com.example.other"'),
        `${APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT} or anchor apple`
    ]) {
        assert.throws(
            () =>
                verifyPackagedApp(root, {
                    run: appleDevelopmentRun(app, { designatedRequirement }),
                    ...APPLE_DEVELOPMENT_OPTIONS
                }),
            /packaged app designated requirement must name its Apple Development certificate/,
            designatedRequirement
        );
    }
});

test("local Apple Development verification keeps the reviewed local entitlements", () => {
    const { root, app } = appleDevelopmentPackage();
    const withoutLibraryValidation = { ...EXPECTED_ENTITLEMENTS };
    delete withoutLibraryValidation["com.apple.security.cs.disable-library-validation"];
    for (const [target, entitlements] of [
        ["Gator.app", withoutLibraryValidation],
        ["Gator.app", { ...EXPECTED_ENTITLEMENTS, "com.apple.security.get-task-allow": true }],
        [
            "Gator Helper (Renderer).app",
            { ...EXPECTED_JIT_ENTITLEMENTS, "com.apple.security.cs.disable-library-validation": true }
        ]
    ]) {
        const fallback = appleDevelopmentRun(app);
        const run = (command, args, options) =>
            command === "/usr/bin/codesign" &&
            args.includes("--entitlements") &&
            path.basename(String(args.at(-1))) === target
                ? buildPlist(entitlements)
                : fallback(command, args, options);
        assert.throws(
            () => verifyPackagedApp(root, { run, ...APPLE_DEVELOPMENT_OPTIONS }),
            /entitlements do not match the reviewed policy/,
            target
        );
    }
});

test("local Apple Development verification keeps the Messages helper ad-hoc", () => {
    const { root, app } = appleDevelopmentPackage();
    assert.throws(
        () =>
            verifyPackagedApp(root, {
                run: appleDevelopmentRun(app, {
                    identities: { [MESSAGES_HELPER_PACKAGED_PATH]: APPLE_DEVELOPMENT_IDENTITY }
                }),
                ...APPLE_DEVELOPMENT_OPTIONS
            }),
        /local packaged Messages helper must use an ad-hoc signature/
    );
});

test("local Apple Development verification refuses a daemon that does not list the packaged helper digest", () => {
    const { root, app } = appleDevelopmentPackage();
    // 2.0.44's mistake: the daemon listed only the helper digest from before packaging re-signed it.
    fs.writeFileSync(
        path.join(app, "Contents/Resources/bbd/daemon-entry.cjs"),
        `const FP006_MESSAGES_HELPER_SHA256S = new Set(["${MESSAGES_HELPER_SOURCE_BINARY_SHA256}"]);\n`
    );
    const packagedDigest = createHash("sha256")
        .update(fs.readFileSync(path.join(app, MESSAGES_HELPER_PACKAGED_PATH)))
        .digest("hex");
    assert.notEqual(packagedDigest, MESSAGES_HELPER_SOURCE_BINARY_SHA256, "the fixture re-signs the helper");
    assert.throws(
        () => verifyPackagedApp(root, { run: appleDevelopmentRun(app), ...APPLE_DEVELOPMENT_OPTIONS }),
        new RegExp(`packaged daemon does not list the packaged Messages helper digest ${packagedDigest}`)
    );
});

test("other builds only get a notice when the daemon does not list the packaged helper digest", () => {
    const { root, app } = fakePackage();
    fs.writeFileSync(
        path.join(app, "Contents/Resources/bbd/daemon-entry.cjs"),
        "const FP006_MESSAGES_HELPER_SHA256S = new Set([]);\n"
    );
    const notices = [];
    assert.equal(verifyPackagedApp(root, { run: successfulRun(app), notice: message => notices.push(message) }), app);
    assert.equal(
        notices.filter(message => /restored iMessage features would stay off in this build/.test(message)).length,
        1
    );
});

test("the daemon digest check matches only the whole digest", () => {
    const packaged = "f8eb892bfa290988742f03a323a8c91723df8b6afac5008f9279009033058e3e";
    const listing = digests =>
        `const FP006_MESSAGES_HELPER_SHA256S = new Set([${digests.map(d => `"${d}"`).join(", ")}]);`;
    assert.equal(
        daemonListsMessagesHelperDigest(listing([MESSAGES_HELPER_SOURCE_BINARY_SHA256, packaged]), packaged),
        true
    );
    assert.equal(daemonListsMessagesHelperDigest(listing([MESSAGES_HELPER_SOURCE_BINARY_SHA256]), packaged), false);
    assert.equal(daemonListsMessagesHelperDigest(listing([`a${packaged}`]), packaged), false);
    assert.equal(daemonListsMessagesHelperDigest(listing([`${packaged}F`]), packaged), false);
    assert.throws(() => daemonListsMessagesHelperDigest("", packaged.toUpperCase()), /not a lowercase SHA-256/);
    assert.throws(() => daemonListsMessagesHelperDigest("", packaged.slice(1)), /not a lowercase SHA-256/);
    assert.throws(() => daemonListsMessagesHelperDigest(undefined, packaged), /must be text/);
});

test("local Apple Development verification binds the sealed helper record to the actual certificate", () => {
    const outerMismatch = /helper transform does not match the actual outer local ad-hoc signature/;
    for (const changes of [
        { certificateSha1: "0".repeat(40) },
        { teamIdentifier: "OTHERTEAM9" },
        { secureTimestamp: false },
        { kind: "adhoc" }
    ]) {
        const { root, app } = fakePackage();
        addAppleDevelopmentMessagesHelperTransform(app, changes);
        assert.throws(
            () => verifyPackagedApp(root, { run: appleDevelopmentRun(app), ...APPLE_DEVELOPMENT_OPTIONS }),
            outerMismatch,
            JSON.stringify(changes)
        );
    }

    // A record sealed for an ad-hoc app (fakePackage's default) does not fit an Apple Development app.
    const adhocRecord = fakePackage();
    assert.throws(
        () =>
            verifyPackagedApp(adhocRecord.root, {
                run: appleDevelopmentRun(adhocRecord.app),
                ...APPLE_DEVELOPMENT_OPTIONS
            }),
        outerMismatch
    );

    // The record kind stays local-adhoc-resign-v1.
    const developerIdKind = fakePackage();
    const { manifestPath } = addAppleDevelopmentMessagesHelperTransform(developerIdKind.app);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.files.find(candidate => candidate.product === "BlueBubblesHelper").packagingTransform.kind =
        "developer-id-resign-v1";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(
        () =>
            verifyPackagedApp(developerIdKind.root, {
                run: appleDevelopmentRun(developerIdKind.app),
                ...APPLE_DEVELOPMENT_OPTIONS
            }),
        /local ad-hoc helper transform is missing/
    );
});

test("each verifier mode refuses a package signed for another mode", () => {
    // An Apple Development app is neither an ad-hoc build nor a Developer ID release.
    const appleDevelopmentBuild = appleDevelopmentPackage();
    const appleDevelopmentSigned = appleDevelopmentRun(appleDevelopmentBuild.app);
    assert.throws(
        () => verifyPackagedApp(appleDevelopmentBuild.root, { run: appleDevelopmentSigned }),
        /local packaged app must use an ad-hoc signature/
    );
    assert.throws(
        () =>
            verifyPackagedApp(appleDevelopmentBuild.root, {
                run: appleDevelopmentSigned,
                production: true,
                expectedTeamId: APPLE_DEVELOPMENT_TEAM_ID
            }),
        /local packaged app must use an ad-hoc signature/
    );

    // The new mode refuses an ad-hoc build (what package:smoke makes) and a Developer ID build at
    // its first check, with codesign's own reason.
    const appFailure = new RegExp(`packaged app identifier verification failed: ${REQUIREMENT_FAILURE_PATTERN}`);
    for (const signedWith of [ADHOC_IDENTITY, DEVELOPER_ID_IDENTITY]) {
        const { root, app } = fakePackage();
        assert.throws(
            () =>
                verifyPackagedApp(root, {
                    run: appleDevelopmentRun(app, { signedWith }),
                    ...APPLE_DEVELOPMENT_OPTIONS
                }),
            appFailure
        );
    }
});

test("local Apple Development verification checks the identity again in its second pass", () => {
    for (const changed of [ADHOC_IDENTITY, { ...APPLE_DEVELOPMENT_IDENTITY, teamIdentifier: "OTHERTEAM9" }]) {
        const { root, app } = appleDevelopmentPackage();
        const before = appleDevelopmentRun(app);
        const after = appleDevelopmentRun(app, { identities: { "Gator.app": changed } });
        let sealChecks = 0;
        const run = (command, args, options) => {
            if (
                command === "/usr/bin/codesign" &&
                isDeepStrictEqual(args, ["--verify", "--deep", "--strict", "--verbose=2", app])
            ) {
                sealChecks += 1;
            }
            return (sealChecks > 1 ? after : before)(command, args, options);
        };
        assert.throws(
            () => verifyPackagedApp(root, { run, ...APPLE_DEVELOPMENT_OPTIONS }),
            new RegExp(`packaged app identifier verification failed: ${REQUIREMENT_FAILURE_PATTERN}`)
        );
        assert.equal(sealChecks, 2, "the change is caught at the start of the second pass");
    }
});

test("the designated-requirement pattern accepts only the rule that names an Apple Development certificate", () => {
    const gator = appleDevelopmentDesignatedRequirementPattern("com.gator.server");
    for (const accepted of [
        APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT,
        `# ${APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT}`,
        APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT.replace('"com.gator.server"', "com.gator.server"),
        `${APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT}\n`
    ]) {
        assert.match(accepted, gator);
    }
    for (const rejected of [
        '# designated => cdhash H"6f1e4a0b9c3d2e5f708192a3b4c5d6e7f8091a2b"',
        'designated => identifier "com.gator.server"',
        APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT.replace("Apple Development: ", "Developer ID Application: "),
        APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT.replace('"com.gator.server"', '"com.example.other"'),
        // The dots in the identifier are literal dots.
        APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT.replace('"com.gator.server"', '"comXgatorXserver"'),
        // Nothing may follow the rule: a trailing "or ..." would widen who the grant belongs to.
        `${APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT} or anchor apple`
    ]) {
        assert.doesNotMatch(rejected, gator);
    }
});

test(
    "real codesign: the part rule accepts the tracked helper's certificate and refuses another one",
    { skip: process.platform !== "darwin" },
    () => {
        // The tracked helper carries the project's Apple Development signature (its team and SHA-1
        // are already public in nativeBinaryPolicy.ts). This only reads that signature.
        const tracked = { teamId: "L7FS2LN3TW", certificateSha1: "250D123DD98D8292B2CB88D9224F9CF88496494D" };
        const check = requirement =>
            spawnSync("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, MESSAGES_HELPER_SOURCE_PATH], {
                encoding: "utf8"
            });
        const passed = check(appleDevelopmentRequirement({ ...tracked, withIdentifier: false }));
        assert.equal(passed.status, 0, passed.stderr);
        for (const other of [
            { ...tracked, withIdentifier: false, certificateSha1: "0".repeat(40) },
            { ...tracked, withIdentifier: false, teamId: "ABCDE12345" },
            // The app rule also names Gator's identifier, which the helper does not have.
            { ...tracked, withIdentifier: true }
        ]) {
            const failed = check(appleDevelopmentRequirement(other));
            assert.equal(failed.status, 3, JSON.stringify(other));
            assert.match(failed.stderr, new RegExp(REQUIREMENT_FAILURE_PATTERN));
        }
    }
);

test(
    "real codesign: the designated-requirement pattern matches what codesign and csreq print",
    { skip: process.platform !== "darwin" },
    () => {
        const helperRequirement = execFileSync(
            "/usr/bin/codesign",
            ["--display", "--requirements", "-", MESSAGES_HELPER_SOURCE_PATH],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        );
        // assert.ok, not assert.match: a failure must not print the certificate holder's name.
        assert.ok(
            appleDevelopmentDesignatedRequirementPattern("BlueBubblesHelper").test(helperRequirement),
            "the tracked helper's designated requirement does not have the Apple Development form"
        );
        const gator = appleDevelopmentDesignatedRequirementPattern("com.gator.server");
        assert.ok(!gator.test(helperRequirement), "another identifier must not match");

        // csreq compiles a sample rule in memory and prints it the way codesign prints Gator's.
        const compiled = execFileSync(
            "/usr/bin/csreq",
            [
                "-r",
                `=identifier com.gator.server and anchor apple generic and certificate leaf[subject.CN] = "${EXAMPLE_APPLE_DEVELOPMENT_NAME}" and certificate 1[field.1.2.840.113635.100.6.2.1] exists`,
                "-t"
            ],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        ).trim();
        assert.match(`designated => ${compiled}`, gator);
        assert.match(`# designated => ${compiled}`, gator);
        assert.equal(`designated => ${compiled}`, APPLE_DEVELOPMENT_DESIGNATED_REQUIREMENT);
    }
);

test("packaging smoke verification rejects an app missing a native runtime", () => {
    const { root, app } = fakePackage();
    fs.rmSync(path.join(app, "Contents/Resources/bbd/node_modules/better-sqlite3/prebuilds/darwin-arm64.node"));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /better-sqlite3\/prebuilds\/darwin-arm64\.node/
    );
});

test("packaging smoke requires the non-executable privacy eraser resource", () => {
    const { root, app } = fakePackage();
    const privacyEraser = path.join(app, PRIVACY_ERASE_RESOURCE);

    assert.ok(REQUIRED_FILES.includes(PRIVACY_ERASE_RESOURCE));
    assert.equal(
        fs.statSync(privacyEraser).mode & 0o100,
        0,
        "the privacy eraser is data for the absolute zsh launcher, not a directly executable runtime"
    );
    fs.rmSync(privacyEraser);

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /missing a regular required file: .*privacy-erase\.sh/
    );
});

test("packaging smoke rejects missing or changed native license evidence", () => {
    for (const [product, policy] of Object.entries(NATIVE_LICENSE_POLICIES)) {
        const missing = fakePackage();
        fs.rmSync(path.join(missing.app, "Contents/Resources/appResources", policy.packagedPath));
        assert.throws(
            () => verifyPackagedApp(missing.root, { run: signatureOnlyRun }),
            new RegExp(`missing a regular required file: .*${path.basename(policy.packagedPath)}`)
        );

        const changed = fakePackage();
        fs.appendFileSync(
            path.join(changed.app, "Contents/Resources/appResources", policy.packagedPath),
            `changed-${product}`
        );
        assert.throws(
            () => verifyPackagedApp(changed.root, { run: signatureOnlyRun }),
            new RegExp(`${product} packaged license SHA-256`)
        );
    }
});

test("packaging smoke requires the exact reviewed Messages helper bundled license policy", () => {
    const replacement = [
        {
            ...NATIVE_BUNDLED_LICENSE_POLICIES.BlueBubblesHelper[0],
            spdx: "BSD-3-Clause"
        }
    ];
    for (const [name, bundledLicenses] of [
        ["omitted", undefined],
        ["empty", []],
        ["replaced", replacement]
    ]) {
        const { root, app } = fakePackage();
        setNativeBundledLicenses(app, "BlueBubblesHelper", bundledLicenses);
        assert.throws(
            () => verifyPackagedApp(root, { run: signatureOnlyRun }),
            /BlueBubblesHelper bundled license metadata does not match the reviewed policy/,
            `${name} Messages helper bundled license policy should fail closed`
        );
    }
});

test("packaging smoke verifies optional bundled native license evidence", () => {
    const { root, app } = fakePackage();
    writeBundledLicense(app);
    setNativeBundledLicenses(app, "zrok", [structuredClone(OPTIONAL_BUNDLED_LICENSE)]);

    assert.equal(verifyPackagedApp(root, { run: successfulRun(app) }), app);
});

test("packaging smoke requires complete and confined bundled license metadata", () => {
    for (const bundledLicense of [
        { ...OPTIONAL_BUNDLED_LICENSE, packagedPath: undefined },
        { ...OPTIONAL_BUNDLED_LICENSE, sha256: undefined },
        { ...OPTIONAL_BUNDLED_LICENSE, packagedPath: "licenses/../outside-license.txt" }
    ]) {
        const { root, app } = fakePackage();
        setNativeBundledLicenses(app, "zrok", [bundledLicense]);
        assert.throws(
            () => verifyPackagedApp(root, { run: signatureOnlyRun }),
            bundledLicense.packagedPath === "licenses/../outside-license.txt"
                ? /bundled license 0 must stay inside appResources\/licenses/
                : /bundled license 0 must declare spdx, sourceFile, packagedPath, and a lowercase SHA-256/
        );
    }
});

test("packaging smoke rejects missing, linked, or changed bundled license files", () => {
    const missing = fakePackage();
    setNativeBundledLicenses(missing.app, "zrok", [structuredClone(OPTIONAL_BUNDLED_LICENSE)]);
    assert.throws(
        () => verifyPackagedApp(missing.root, { run: signatureOnlyRun }),
        /missing a regular zrok bundled license 0/
    );

    const linked = fakePackage();
    const outside = path.join(linked.root, "outside-bundled-license.txt");
    fs.writeFileSync(outside, OPTIONAL_BUNDLED_LICENSE_CONTENTS);
    const linkedLicense = path.join(
        linked.app,
        "Contents/Resources/appResources",
        ...OPTIONAL_BUNDLED_LICENSE.packagedPath.split("/")
    );
    fs.symlinkSync(outside, linkedLicense);
    setNativeBundledLicenses(linked.app, "zrok", [structuredClone(OPTIONAL_BUNDLED_LICENSE)]);
    assert.throws(
        () => verifyPackagedApp(linked.root, { run: signatureOnlyRun }),
        /application resources tree contains a symbolic link: .*CocoaAsyncSocket/
    );

    const changed = fakePackage();
    writeBundledLicense(changed.app, "changed bundled license\n");
    setNativeBundledLicenses(changed.app, "zrok", [structuredClone(OPTIONAL_BUNDLED_LICENSE)]);
    assert.throws(
        () => verifyPackagedApp(changed.root, { run: signatureOnlyRun }),
        /bundled license 0 SHA-256 does not match the manifest/
    );
});

test("packaging smoke requires the native source-delivery notice markers", () => {
    const { root, app } = fakePackage();
    const notices = path.join(app, "Contents/Resources/appResources/THIRD_PARTY_NOTICES.txt");
    fs.writeFileSync(notices, "Gator third-party notices\n");

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /third-party notices are missing required native marker/
    );
});

test("packaging smoke rejects a changed native payload after verifying the manifest seal", () => {
    const { root, app } = fakePackage();
    const payload = path.join(app, "Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok");
    fs.writeFileSync(payload, "changed");
    const calls = [];
    const run = (command, args) => {
        calls.push({ command, args });
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        return command === "/usr/bin/lipo" ? "arm64\n" : "";
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /PAYLOAD_(?:SIZE|HASH)_MISMATCH/);
    assert.ok(calls.length > 4, "the complete signature policy runs before manifest inspection");
    assert.ok(
        calls.every(({ command }) => command === "/usr/bin/codesign" || command === "/bin/sh"),
        "manifest rejection occurs before architecture or runtime probes"
    );
});

test("packaging smoke verification rejects a symlinked runtime before external checks", () => {
    const { root, app } = fakePackage();
    const runtime = path.join(app, "Contents/Resources/app/node_modules/better-sqlite3/prebuilds/darwin-arm64.node");
    const outside = path.join(root, "outside-better-sqlite3.node");
    fs.writeFileSync(outside, "fixture");
    fs.rmSync(runtime);
    fs.symlinkSync(outside, runtime);
    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /app\.asar contains a symbolic link: .*better-sqlite3\/prebuilds\/darwin-arm64\.node/
    );
});

test("packaging smoke requires the Electron framework and helper runtime", () => {
    const { root, app } = fakePackage();
    const framework = ELECTRON_RUNTIME_FILES.find(relative => relative.endsWith("/Electron Framework"));
    fs.rmSync(path.join(app, framework));
    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /missing a regular required file: .*Electron Framework/
    );
});

test("packaging smoke requires essential Electron data resources", () => {
    const { root, app } = fakePackage();
    fs.rmSync(path.join(app, "Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/icudtl.dat"));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /missing a regular required file: .*icudtl\.dat/
    );
});

test("packaging smoke requires the architecture-specific V8 snapshot", () => {
    const { root, app } = fakePackage();
    fs.rmSync(
        path.join(
            app,
            "Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/v8_context_snapshot.arm64.bin"
        )
    );

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /missing a regular required file: .*v8_context_snapshot\.arm64\.bin/
    );
});

test("packaging smoke verifies the exact framework loader symlinks", () => {
    const { root, app } = fakePackage();
    const current = path.join(app, "Contents/Frameworks/Electron Framework.framework/Versions/Current");
    fs.rmSync(current);
    fs.symlinkSync("../../../../outside-framework", current);

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /framework symbolic link is broken: .*Electron Framework$/
    );
});

test("packaging smoke rejects unreviewed framework symlinks", () => {
    const { root, app } = fakePackage();
    fs.symlinkSync("Versions/Current/Mantle", path.join(app, "Contents/Frameworks/Mantle.framework/Unexpected"));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /Frameworks tree contains an unexpected symbolic link: .*Unexpected/
    );
});

test("packaging smoke verifies the Electron version and honest macOS floor", () => {
    const versionFixture = fakePackage();
    const electronInfo = path.join(
        versionFixture.app,
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist"
    );
    fs.writeFileSync(
        electronInfo,
        buildPlist({
            CFBundleIdentifier: "com.github.Electron.framework",
            CFBundleVersion: "42.10.2"
        })
    );
    assert.throws(
        () => verifyPackagedApp(versionFixture.root, { run: signatureOnlyRun }),
        /Electron Framework must be version 44\.10\.0/
    );

    const floorFixture = fakePackage();
    const appInfo = path.join(floorFixture.app, "Contents/Info.plist");
    fs.writeFileSync(
        appInfo,
        buildPlist({
            CFBundleIdentifier: "com.gator.server",
            CFBundleExecutable: "Gator",
            LSMinimumSystemVersion: "14.0"
        })
    );
    assert.throws(
        () => verifyPackagedApp(floorFixture.root, { run: signatureOnlyRun }),
        /application must require macOS 15\.0/
    );
});

test("packaging pins the Messages helper install name and macOS deployment floor", () => {
    const installNameFixture = fakePackage();
    const installNameBase = successfulRun(installNameFixture.app);
    const wrongInstallName = (command, args, options) => {
        if (
            command === "/usr/bin/otool" &&
            args[0] === "-D" &&
            path.relative(installNameFixture.app, args[1]) === MESSAGES_HELPER_PACKAGED_PATH
        ) {
            return `${args[1]}:\n/usr/local/lib/BlueBubblesHelper.dylib\n`;
        }
        return installNameBase(command, args, options);
    };
    assert.throws(
        () => verifyPackagedApp(installNameFixture.root, { run: wrongInstallName }),
        /Messages helper has the wrong Mach-O install name/
    );

    const minimumFixture = fakePackage();
    const minimumBase = successfulRun(minimumFixture.app);
    const wrongMinimum = (command, args, options) => {
        if (command === "/usr/bin/vtool") {
            return "Load command 10\n      cmd LC_BUILD_VERSION\n platform MACOS\n    minos 25.0\n      sdk 27.0\n";
        }
        return minimumBase(command, args, options);
    };
    assert.throws(
        () => verifyPackagedApp(minimumFixture.root, { run: wrongMinimum }),
        /Messages helper must require macOS 26\.0/
    );
});

test("packaging smoke rejects enabled Electron command-execution fuses", () => {
    const { root, app } = fakePackage();
    const framework = ELECTRON_RUNTIME_FILES.find(relative => relative.endsWith("/Electron Framework"));
    assert.ok(framework);
    fs.writeFileSync(path.join(app, framework), fakeElectronBinary({ 0: 49 }));
    const calls = [];
    const run = (command, args) => {
        calls.push({ command, args });
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        throw new Error("architecture/runtime checks must not run with unsafe Electron fuses");
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /security fuse must be disabled: RunAsNode/);
    assert.ok(calls.length > 4, "the complete signature policy runs before fuse inspection");
    assert.ok(
        calls.every(({ command }) => command === "/usr/bin/codesign" || command === "/bin/sh"),
        "fuse rejection occurs before architecture or runtime probes"
    );
});

test("packaging smoke rejects a signature without hardened runtime", () => {
    const { root } = fakePackage();
    const run = (command, args) => {
        if (command === "/bin/sh") {
            return "Identifier=com.gator.server\nCodeDirectory flags=0x2(adhoc)";
        }
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        throw new Error(`unexpected command: ${command}`);
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /packaged app must enable the hardened runtime/);
});

test("packaging smoke rejects changed app entitlements", () => {
    const { root } = fakePackage();
    const run = (command, args) => {
        if (command === "/usr/bin/codesign" && args.includes("--entitlements")) {
            return buildPlist({
                ...EXPECTED_ENTITLEMENTS,
                "com.apple.security.cs.disable-library-validation": false
            });
        }
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        throw new Error(`unexpected command: ${command}`);
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /entitlements do not match the reviewed policy/);
});

test("packaging smoke checks every Electron fuse wire in one executable", () => {
    const { root, app } = fakePackage();
    const framework = ELECTRON_RUNTIME_FILES.find(relative => relative.endsWith("/Electron Framework"));
    assert.ok(framework);
    fs.writeFileSync(path.join(app, framework), Buffer.concat([fakeElectronBinary(), fakeElectronBinary({ 2: 49 })]));
    const run = (command, args) => {
        const signatureResult = successfulSignatureCommand(command, args);
        return signatureResult !== undefined ? signatureResult : "arm64\n";
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /security fuse must be disabled: EnableNodeOptionsEnvironmentVariable/
    );
});

test("packaging smoke requires every UI asset referenced by index.html", () => {
    const { root, app } = fakePackage();
    fs.rmSync(path.join(app, "Contents/Resources/ui/favicon.ico"));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /missing a regular required file: .*favicon\.ico/
    );
});

test("packaging smoke rejects broken Vite chunk relationships", () => {
    const { root, app } = fakePackage();
    const manifestPath = path.join(app, "Contents/Resources/ui/.vite/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest["index.html"].dynamicImports = ["private/missing-entry.tsx"];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /references unknown chunk: private\/missing-entry\.tsx/
    );
});

for (const scenario of [
    { name: "accepts shared and transitive assets without lazy-only assets" },
    {
        name: "rejects a missing transitive stylesheet",
        remove: '<link rel="stylesheet" href="./assets/shared.css">',
        error: /UI stylesheets do not match the Vite index entry/
    },
    {
        name: "rejects an extra lazy-only stylesheet",
        add: '<link rel="stylesheet" href="./assets/lazy.css">',
        error: /UI stylesheets do not match the Vite index entry/
    },
    {
        name: "rejects a missing transitive preload",
        remove: '<link rel="modulepreload" href="./assets/shared.js">',
        error: /UI module preloads do not match the Vite index entry imports/
    },
    {
        name: "rejects an extra lazy-only preload",
        add: '<link rel="modulepreload" href="./assets/lazy.js">',
        error: /UI module preloads do not match the Vite index entry imports/
    }
]) {
    test(`packaging smoke Vite static imports ${scenario.name}`, () => {
        const { root, app } = fakePackage();
        const uiRoot = path.join(app, "Contents/Resources/ui");
        const manifestPath = path.join(uiRoot, ".vite/manifest.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        manifest["index.html"].imports.push("_theme.js");
        manifest["index.html"].dynamicImports = ["lazy.tsx"];
        manifest["_runtime.js"].imports = ["_shared.js"];
        manifest["_theme.js"] = {
            file: "assets/theme.js",
            imports: ["_shared.js"],
            css: ["assets/theme.css"]
        };
        manifest["_shared.js"] = {
            file: "assets/shared.js",
            imports: ["_runtime.js"],
            css: ["assets/shared.css"]
        };
        manifest["lazy.tsx"] = {
            file: "assets/lazy.js",
            isDynamicEntry: true,
            css: ["assets/lazy.css"]
        };
        for (const asset of ["theme.js", "theme.css", "shared.js", "shared.css", "lazy.js", "lazy.css"]) {
            fs.writeFileSync(path.join(uiRoot, "assets", asset), "fixture");
        }
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        const index = path.join(uiRoot, "index.html");
        let html = fs.readFileSync(index, "utf8").replace(
            "</head>",
            `<link rel="modulepreload" href="./assets/theme.js">
<link rel="modulepreload" href="./assets/shared.js">
<link rel="stylesheet" href="./assets/theme.css">
<link rel="stylesheet" href="./assets/shared.css">
</head>`
        );
        if (scenario.remove) html = html.replace(scenario.remove, "");
        if (scenario.add) html = html.replace("</head>", `${scenario.add}</head>`);
        fs.writeFileSync(index, html);

        if (scenario.error) {
            assert.throws(() => verifyPackagedApp(root, { run: signatureOnlyRun }), scenario.error);
        } else {
            assert.equal(verifyPackagedApp(root, { run: successfulRun(app) }), app);
        }
    });
}

test("packaging smoke uses tag-specific HTML attributes", () => {
    const scriptFixture = fakePackage();
    const scriptIndex = path.join(scriptFixture.app, "Contents/Resources/ui/index.html");
    fs.writeFileSync(
        scriptIndex,
        fs
            .readFileSync(scriptIndex, "utf8")
            .replace(
                '<script type="module" src="./assets/index.js"></script>',
                '<script type="module" href="./assets/index.js" src="https://outside.invalid/entry.js"></script>'
            )
    );
    assert.throws(
        () => verifyPackagedApp(scriptFixture.root, { run: signatureOnlyRun }),
        /packaged UI script must not contain href/
    );

    const linkFixture = fakePackage();
    const linkIndex = path.join(linkFixture.app, "Contents/Resources/ui/index.html");
    fs.writeFileSync(
        linkIndex,
        fs
            .readFileSync(linkIndex, "utf8")
            .replace(
                '<link rel="stylesheet" href="./assets/index.css">',
                '<link rel="stylesheet" src="./assets/index.css" href="https://outside.invalid/index.css">'
            )
    );
    assert.throws(
        () => verifyPackagedApp(linkFixture.root, { run: signatureOnlyRun }),
        /packaged UI link must not contain src/
    );
});

test("packaging smoke rejects base URL rewriting in the UI index", () => {
    const { root, app } = fakePackage();
    const index = path.join(app, "Contents/Resources/ui/index.html");
    fs.writeFileSync(
        index,
        fs.readFileSync(index, "utf8").replace("<head>", '<head><base href="https://outside.invalid/">')
    );

    assert.throws(() => verifyPackagedApp(root, { run: signatureOnlyRun }), /must not contain a base element/);
});

test("packaging smoke binds HTML entry assets to the Vite index entry", () => {
    const { root, app } = fakePackage();
    const manifestPath = path.join(app, "Contents/Resources/ui/.vite/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest["index.html"].file = "assets/runtime.js";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /UI scripts do not match the Vite index entry/
    );
});

test("packaging smoke requires a single canonical Vite index entry", () => {
    const { root, app } = fakePackage();
    const manifestPath = path.join(app, "Contents/Resources/ui/.vite/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    delete manifest["index.html"].isEntry;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /must contain exactly the index\.html entry/
    );
});

test("packaging smoke requires fixed static assets used outside the Vite graph", () => {
    const { root, app } = fakePackage();
    fs.rmSync(path.join(app, "Contents/Resources/ui/tray-icon-dark.png"));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /missing a regular required file: .*tray-icon-dark\.png/
    );
});

test("packaging smoke rejects an Electron package that points at a different main entry", () => {
    const { root, app } = fakePackage();
    const packagePath = path.join(app, "Contents/Resources/app/package.json");
    const metadata = JSON.parse(fs.readFileSync(packagePath, "utf8"));
    metadata.main = "./private/other.js";
    fs.writeFileSync(packagePath, JSON.stringify(metadata));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /main entry must be exactly \.\/dist\/main\.js/
    );
});

test("packaging smoke rejects an absolute-looking Electron main entry", () => {
    const { root, app } = fakePackage();
    const packagePath = path.join(app, "Contents/Resources/app/package.json");
    const metadata = JSON.parse(fs.readFileSync(packagePath, "utf8"));
    metadata.main = "/dist/main.js";
    fs.writeFileSync(packagePath, JSON.stringify(metadata));

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /main entry must be exactly \.\/dist\/main\.js/
    );
});

test("packaging smoke compares packaged runtime JavaScript with the locked dependency graph", () => {
    const { root, app } = fakePackage();
    const wrapper = path.join(app, "Contents/Resources/bbd/node_modules/bindings/bindings.js");
    fs.appendFileSync(wrapper, "\nthrow new Error('unreviewed wrapper');\n");

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /runtime JavaScript size differs from the locked dependency: .*bindings\.js/
    );
});

test("packaging smoke rejects a linked parent directory in the app dependency tree", () => {
    const { root, app } = fakePackage();
    const nodeModules = path.join(app, "Contents/Resources/app/node_modules");
    const moved = path.join(root, "outside-app-node-modules");
    fs.renameSync(nodeModules, moved);
    fs.symlinkSync(moved, nodeModules);
    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /app\.asar contains a symbolic link: node_modules/
    );
});

test("packaging smoke rejects a linked appResources directory", () => {
    const { root, app } = fakePackage();
    const appResources = path.join(app, "Contents/Resources/appResources");
    const moved = path.join(root, "outside-appResources");
    fs.renameSync(appResources, moved);
    fs.symlinkSync(moved, appResources);
    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /Messages helper signature snapshot could not be captured safely: symbolic links are not allowed/
    );
});

test("packaging smoke rejects an otherwise-unused symlink in a runtime tree", () => {
    const { root, app } = fakePackage();
    const outside = path.join(root, "outside-runtime.js");
    const linked = path.join(app, "Contents/Resources/app/node_modules/better-sqlite3/lib/unreviewed.js");
    fs.writeFileSync(outside, "throw new Error('must never execute')");
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(outside, linked);

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /app\.asar contains a symbolic link: .*unreviewed\.js/
    );
});

test("packaging smoke enforces the native manifest size bound before parsing", () => {
    const { root, app } = fakePackage();
    const manifest = path.join(app, "Contents/Resources/appResources/native-binary-manifest.json");
    fs.writeFileSync(manifest, " ".repeat(1024 * 1024 + 1));
    const run = (command, args) => {
        const signatureResult = successfulSignatureCommand(command, args);
        return signatureResult !== undefined ? signatureResult : "arm64\n";
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /native binary manifest exceeds 1048576 bytes/);
});

test("packaging smoke requires owner-executable sidecars", () => {
    const { root, app } = fakePackage();
    const sidecar = path.join(app, "Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs");
    fs.chmodSync(sidecar, 0o011);

    assert.throws(
        () => verifyPackagedApp(root, { run: signatureOnlyRun }),
        /packaged runtime is not executable: .*gator-rcs/
    );
});

test("packaging smoke pins both packaged better-sqlite3 trees to version 13.0.3", () => {
    const { root, app } = fakePackage();
    const metadataPath = path.join(app, "Contents/Resources/bbd/node_modules/better-sqlite3/package.json");
    fs.writeFileSync(metadataPath, JSON.stringify({ name: "better-sqlite3", version: "13.0.4" }));
    const run = successfulRun(app);

    assert.throws(() => verifyPackagedApp(root, { run }), /bbd dependency has the wrong version: better-sqlite3/);
});

test("packaging smoke rejects an invalid packaged SQLite runtime result", () => {
    const { root, app } = fakePackage();
    const base = successfulRun(app);
    const run = (command, args, options) => {
        if (command === process.execPath) {
            return JSON.stringify({
                schemaVersion: 1,
                trees: [
                    { name: "app", sqliteVersion: "3.53.4" },
                    { name: "bbd", sqliteVersion: "private-path-canary" }
                ]
            });
        }
        return base(command, args, options);
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /packaged SQLite probe returned an invalid SQLite version/);
});

test("packaging smoke rejects a macOS native addon without an LC_UUID load command", () => {
    const { root, app } = fakePackage();
    const missingUuid = PACKAGED_MAC_NATIVE_ADDONS[1];
    const base = successfulRun(app);
    const run = (command, args, options) => {
        if (command === "/usr/bin/otool" && path.relative(app, args[1]) === missingUuid) {
            return "Load command 1\n      cmd LC_SEGMENT_64\n";
        }
        return base(command, args, options);
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /node-mac-permissions\/build\/Release\/permissions\.node has no LC_UUID load command/
    );
});

test("the native-addon probe names the Electron download when the binary is missing", () => {
    const { root, app } = fakePackage();
    const base = successfulRun(app);
    // A real spawn of a path that does not exist, like a fresh npm ci without Electron's binary.
    const missing = path.join(root, "no-electron", "Electron");
    const run = (command, args, options) =>
        command === TRUSTED_ELECTRON_BINARY ? execFileSync(missing, args, options) : base(command, args, options);

    assert.throws(() => verifyPackagedApp(root, { run }), /node node_modules\/electron\/install\.js/);
    assert.throws(() => verifyPackagedApp(root, { run }), /Download the checksum-verified Electron binary/);
});

test("the native-addon probe keeps its plain failure when Electron starts but fails", () => {
    const { root, app } = fakePackage();
    const base = successfulRun(app);
    const run = (command, args, options) =>
        command === TRUSTED_ELECTRON_BINARY
            ? execFileSync("/usr/bin/false", [], options)
            : base(command, args, options);

    assert.throws(() => verifyPackagedApp(root, { run }), /^Error: packaged macOS native-addon runtime probe failed$/);
});

test("packaging smoke verification rejects an invalid code signature", () => {
    const { root } = fakePackage();
    const calls = [];
    const signatureError = Object.assign(new Error("codesign failed"), {
        stderr: "code object is not signed at all"
    });
    const run = (command, args) => {
        calls.push({ command, args });
        throw signatureError;
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /signature verification failed: code object is not signed at all/
    );
    assert.equal(calls.length, 1, "architecture checks must not mask a signature failure");
});

test("packaging smoke verification rejects a native binary for the wrong architecture", () => {
    const { root, app } = fakePackage();
    const wrongBinary =
        "Contents/Resources/app.asar.unpacked/node_modules/node-mac-contacts/build/Release/contacts.node";
    const run = (command, args) => {
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        const relative = path.relative(app, args[1]);
        if (relative.endsWith(wrongBinary)) return "x86_64\n";
        if (Object.hasOwn(REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES, relative)) {
            return `${REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES[relative].join(" ")}\n`;
        }
        return "arm64\n";
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /app\.asar\.unpacked\/node_modules\/node-mac-contacts\/build\/Release\/contacts\.node does not contain expected architecture arm64; found x86_64/
    );
});

test("packaging smoke rejects unexpected architecture slices", () => {
    const { root, app } = fakePackage();
    const run = (command, args) => {
        const signatureResult = successfulSignatureCommand(command, args);
        if (signatureResult !== undefined) return signatureResult;
        if (command === "/usr/bin/lipo") {
            return args[1].endsWith("Contents/MacOS/Gator") ? "arm64 x86_64\n" : "arm64\n";
        }
        throw new Error(`runtime probe must not run: ${command}`);
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /Contents\/MacOS\/Gator contains unexpected architecture slices/
    );
});

test("packaging smoke rejects a reviewed native payload with the wrong architecture", () => {
    const { root, app } = fakePackage();
    const payload = "Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs";
    assert.deepEqual(REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES[payload], ["arm64"]);
    const base = successfulRun(app);
    const run = (command, args, options) => {
        if (command === "/usr/bin/lipo" && path.relative(app, args[1]) === payload) {
            return "x86_64\n";
        }
        return base(command, args, options);
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /gator-rcs does not contain expected architecture arm64; found x86_64/
    );
});

test("packaging smoke requires an arm64e Messages helper", () => {
    const { root, app } = fakePackage();
    assert.deepEqual(REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES[MESSAGES_HELPER_PACKAGED_PATH], ["arm64e"]);
    const base = successfulRun(app);
    const run = (command, args, options) => {
        if (command === "/usr/bin/lipo" && path.relative(app, args[1]) === MESSAGES_HELPER_PACKAGED_PATH) {
            return "arm64\n";
        }
        return base(command, args, options);
    };

    assert.throws(
        () => verifyPackagedApp(root, { run }),
        /BlueBubblesHelper\.dylib does not contain expected architecture arm64e; found arm64/
    );
});

test("packaging smoke verification rejects empty architecture output", () => {
    const { root } = fakePackage();
    const run = (command, args) => {
        const signatureResult = successfulSignatureCommand(command, args);
        return signatureResult !== undefined ? signatureResult : "\n";
    };

    assert.throws(() => verifyPackagedApp(root, { run }), /lipo returned no architectures for Contents\/MacOS\/Gator/);
});

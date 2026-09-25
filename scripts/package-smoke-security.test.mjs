import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const {
    inspectCodeSignature,
    refreshNativeBinaryManifest,
    resolveSignId,
    signPackagedApp
} = require("../packages/server/scripts/adhoc-sign.js");
const { ignoreForProfile, SIGNING_PROFILES } = require(
    "../packages/server/scripts/sign-scoped-entitlements.js"
);
const temporaryRoots = [];

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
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

    assert.equal(refreshNativeBinaryManifest(root), 1);
    const refreshed = JSON.parse(fs.readFileSync(path.join(root, "native-binary-manifest.json"), "utf8"));
    assert.equal(refreshed.files[0].size, fs.statSync(payload).size);
    assert.equal(refreshed.files[0].sha256, createHash("sha256").update(fs.readFileSync(payload)).digest("hex"));
    assert.equal(refreshed.files[0].provenance.sourceBinarySha256, "a".repeat(64));
    assert.equal(fs.existsSync(path.join(root, "native-binary-manifest.json.tmp")), false);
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
        flags: "0x10000(runtime)",
        runtimeVersion: "26.0.0",
        entitlementsSha256: createHash("sha256").update(entitlements).digest("hex"),
        requirementsSha256: createHash("sha256")
            .update('designated => identifier "com.gator.server" and certificate leaf = H"ABCDEF"')
            .digest("hex"),
        internalRequirementsCount: 1,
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
    assert.equal(serverPackage.devDependencies.electron, "42.10.1");
    assert.equal(serverPackage.dependencies["better-sqlite3"], "13.0.3");
    assert.match(source, /"electronVersion": "42\.10\.1"/);
    assert.match(source, /"minimumSystemVersion": "15\.0"/);
    assert.match(source, /"arch": \[\s*"arm64"\s*\]/);
    assert.doesNotMatch(source, /"arch": \[\s*"(?:x64|universal)"\s*\]/);
    assert.match(source, /"npmRebuild": false/);
});

test("local packaging preserves only the reviewed Messages helper signature", () => {
    const app = path.join(os.tmpdir(), "Gator.app");
    const helper = path.join(
        app,
        "Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib"
    );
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
        localRule(
            path.join(app, "Contents/Resources/appResources/private-api/macos11/UnreviewedHelper.dylib")
        ),
        false
    );
    assert.equal(
        localRule(
            path.join(app, "Contents/Resources/appResources/private-api/macos12/BlueBubblesHelper.dylib")
        ),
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
        ignoreForProfile(app, existingPredicate, SIGNING_PROFILES.localCompatible)(
            path.join(app, "Contents", "existing-helper.dylib")
        ),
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

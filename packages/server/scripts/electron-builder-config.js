// NOTE: All paths are relative to the package.json that will be loading this configuration file.
// Making them relative to the scripts folder will break the commands
const fs = require("node:fs");
const path = require("node:path");
const { resolveSignId } = require("./adhoc-sign");

const LOCAL_PROFILE = "local-compatible";
const APPLE_DEVELOPMENT_PROFILE = "local-apple-development";
const PRODUCTION_PROFILE = "developer-id";
const signingProfile = process.env.GATOR_SIGNING_PROFILE?.trim() || LOCAL_PROFILE;
if (![LOCAL_PROFILE, APPLE_DEVELOPMENT_PROFILE, PRODUCTION_PROFILE].includes(signingProfile)) {
    throw new Error("GATOR_SIGNING_PROFILE must be local-compatible, local-apple-development or developer-id");
}
const productionSigning = signingProfile === PRODUCTION_PROFILE;
const signingIdentity = resolveSignId();

if (signingProfile === LOCAL_PROFILE && signingIdentity !== "-") {
    throw new Error("certificate signing requires GATOR_SIGNING_PROFILE=local-apple-development or developer-id");
}
if (signingProfile === APPLE_DEVELOPMENT_PROFILE) {
    // electron-builder finds the identity with a case-sensitive text match, and later checks
    // compare the raw GATOR_SIGN_ID, so a stray space or lower-case letter must fail here, before
    // anything is signed.
    if (!/^[0-9A-F]{40}$/.test(signingIdentity) || process.env.GATOR_SIGN_ID !== signingIdentity) {
        throw new Error(
            "local-apple-development requires GATOR_SIGN_ID to be the exact certificate SHA-1 in capital letters, with no spaces"
        );
    }
    // These make electron-builder pick or import a certificate some other way. CSC_LINK even
    // creates a temporary keychain and changes the keychain search list, and electron-builder
    // does that for an empty CSC_LINK too, so a variable that is set at all is refused.
    for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_KEYCHAIN", "CSC_NAME"]) {
        if (process.env[name] !== undefined) {
            throw new Error(`local-apple-development signs only with GATOR_SIGN_ID; unset ${name}`);
        }
    }
}
if (productionSigning) {
    const required = ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER", "APPLE_TEAM_ID"];
    for (const name of required) {
        if (!process.env[name]?.trim()) throw new Error(`production signing requires ${name}`);
    }
    if (!/^[0-9A-Fa-f]{40}$/.test(signingIdentity)) {
        throw new Error("production signing requires GATOR_SIGN_ID to be an exact certificate SHA-1");
    }
    const apiKey = process.env.APPLE_API_KEY.trim();
    if (!path.isAbsolute(apiKey) || !fs.statSync(apiKey).isFile()) {
        throw new Error("APPLE_API_KEY must name an existing absolute file");
    }
    if (!/^[A-Z0-9]{10}$/.test(process.env.APPLE_API_KEY_ID.trim())) {
        throw new Error("APPLE_API_KEY_ID must be a 10-character App Store Connect key ID");
    }
    if (!/^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(process.env.APPLE_API_ISSUER.trim())) {
        throw new Error("APPLE_API_ISSUER must be an App Store Connect issuer UUID");
    }
    if (!/^[A-Z0-9]{10}$/.test(process.env.APPLE_TEAM_ID.trim())) {
        throw new Error("APPLE_TEAM_ID must be a 10-character Developer Team ID");
    }
}

module.exports = {
    "productName": "Gator",
    // Gator's own bundle id (renamed from the upstream com.BlueBubbles.BlueBubbles-Server).
    // A distinct id gives Gator its own macOS userData dir + TCC grants, so it can run
    // side-by-side with a stock BlueBubbles.app install. A fresh install re-grants Full Disk
    // Access under this id (needed to read chat.db) — expected on a new machine.
    "appId": "com.gator.server",
    // Match the locked development runtime so tests and shipped packages exercise the same patch.
    "electronVersion": "44.10.0",
    // Disable packaged-only command surfaces that Gator does not use, and require the signed
    // embedded ASAR header as the only application-code source. The daemon runs through
    // utilityProcess, and the renderer is served over HTTP rather than file://.
    "electronFuses": {
        "runAsNode": false,
        "enableNodeOptionsEnvironmentVariable": false,
        "enableNodeCliInspectArguments": false,
        "enableEmbeddedAsarIntegrityValidation": true,
        "onlyLoadAppFromAsar": true,
        "grantFileProtocolExtraPrivileges": false
    },
    // Electron Builder performs the complete inside-out sign with the selected identity, hardened
    // runtime and entitlements. Under local-apple-development the custom signer first signs the
    // Messages helper ad-hoc and has osx-sign skip it. The hook then refreshes the native manifest
    // and replaces only the outer resource seal while preserving that exact signing metadata.
    // Embed reviewed source/toolchain metadata while the app is still unsigned. Electron Builder
    // signs afterward, so the metadata is covered by the same outer resource seal as the app.
    "afterPack": "./scripts/build-metadata.js",
    "afterSign": "./scripts/adhoc-sign.js",
    // Every reviewed package path runs the workspace's deterministic native rebuild before
    // Electron Builder. A second implicit rebuild would replace those exact binaries and make the
    // two-build proof depend on fresh linker UUIDs and debug-symbol timestamps.
    "npmRebuild": false,
    // Production must never downgrade to an unsigned bundle if identity selection fails.
    "forceCodeSigning": productionSigning,
    "directories": {
        "output": "releases",
        "buildResources": "appResources"
    },
    // Archive application JavaScript. Native addons are the only application files unpacked; the
    // dashboard, bbd, and reviewed native resources remain explicit extraResources.
    "asar": {
        // Do not let Electron Builder expand a whole module directory merely because it contains a
        // native addon. The explicit rule below is the complete unpacked application-code policy.
        "smartUnpack": false
    },
    // Native bindings must live outside the asar because dlopen needs a real path. Electron's asar
    // resolver keeps their JavaScript/package metadata archived while mapping only `.node` payloads
    // to app.asar.unpacked.
    "asarUnpack": [
        "**/*.node"
    ],
    // Ship only the native addons reviewed for the ARM64 product. The packages also publish
    // foreign-platform prebuilds and redundant vendor copies that the runtime never loads.
    "files": [
        // The utility-process daemon serves the dashboard with OS-level descriptor checks, which
        // require normal files rather than Electron's virtual app.asar entries.
        "!dist/ui",
        "!dist/ui/**",
        "!node_modules/better-sqlite3/prebuilds/darwin-x64.node",
        "!node_modules/better-sqlite3/prebuilds/linux-arm64.node",
        "!node_modules/better-sqlite3/prebuilds/linux-x64.node",
        "!node_modules/better-sqlite3/prebuilds/linuxmusl-arm64.node",
        "!node_modules/better-sqlite3/prebuilds/linuxmusl-x64.node",
        "!node_modules/better-sqlite3/prebuilds/win32-arm64.node",
        "!node_modules/better-sqlite3/prebuilds/win32-x64.node",
        "!node_modules/node-mac-contacts/bin",
        "!node_modules/node-mac-contacts/bin/**",
        "!node_modules/node-mac-permissions/bin",
        "!node_modules/node-mac-permissions/bin/**"
    ],
    // Embed the bbd backend the Electron shell forks (utilityProcess) — its bundled
    // CJS entry plus the minimal native runtime it can't bundle (better-sqlite3 +
    // bindings; node-mac-* for contacts/permissions, which degrade gracefully if absent).
    // The forked process resolves these from resources/bbd/node_modules.
    "extraResources": [
        { "from": "dist/ui", "to": "ui" },
        {
            "from": "appResources",
            "to": "appResources",
            // Keep the helper tree excluded from this broad copy. The one admitted Messages helper
            // is copied by the exact-file rule below, so no ignored audit or FaceTime payload can
            // enter a package through a recursive resource match.
            "filter": ["**/*", "!private-api", "!private-api/**"]
        },
        {
            "from": "appResources/private-api/macos11/BlueBubblesHelper.dylib",
            "to": "appResources/private-api/macos11/BlueBubblesHelper.dylib"
        },
        {
            "from": "../rcs-sidecar/LICENSE",
            "to": "appResources/licenses/gator-rcs-AGPL-3.0-or-later.txt"
        },
        // The video-preview tool (packages/video-poster) is Gator's own code, under Gator's license.
        {
            "from": "../../LICENSE",
            "to": "appResources/licenses/gator-video-poster-Apache-2.0.txt"
        },
        { "from": "../bbd/dist/daemon-entry.cjs", "to": "bbd/daemon-entry.cjs" },
        {
            "from": "../../node_modules/better-sqlite3",
            "to": "bbd/node_modules/better-sqlite3",
            "filter": [
                "**/*",
                "!prebuilds/darwin-x64.node",
                "!prebuilds/linux-arm64.node",
                "!prebuilds/linux-x64.node",
                "!prebuilds/linuxmusl-arm64.node",
                "!prebuilds/linuxmusl-x64.node",
                "!prebuilds/win32-arm64.node",
                "!prebuilds/win32-x64.node"
            ]
        },
        { "from": "../../node_modules/bindings", "to": "bbd/node_modules/bindings" },
        { "from": "../../node_modules/file-uri-to-path", "to": "bbd/node_modules/file-uri-to-path" },
        {
            "from": "../../node_modules/node-mac-contacts",
            "to": "bbd/node_modules/node-mac-contacts",
            "filter": ["**/*", "!bin", "!bin/**"]
        },
        {
            "from": "../../node_modules/node-mac-permissions",
            "to": "bbd/node_modules/node-mac-permissions",
            "filter": ["**/*", "!bin", "!bin/**"]
        }
    ],
    "mac": {
        // local-compatible (package:smoke) is explicitly ad-hoc. local-apple-development requires the
        // exact Apple Development certificate SHA-1 from the build Mac's own keychain, and production
        // requires an exact fingerprint from the protected temporary release keychain. Neither
        // certificate profile can fall back to ad-hoc signing.
        "identity": signingIdentity,
        "category": "public.app-category.social-networking",
        // Packaging never publishes. The protected workflow verifies and attests fixed files before
        // its separate least-privilege upload job creates a GitHub release.
        "target": [
            {
                "target": "dmg",
                "arch": [
                    "arm64"
                ],
            }
        ],
        "type": "distribution",
        "icon": "../../icons/macos/dock-icon.png",
        "darkModeSupport": true,
        "hardenedRuntime": true,
        // The afterSign integrity hook performs the final outer reseal and only then invokes
        // @electron/notarize. Builder's earlier built-in stage must stay off or its ticket would be
        // invalidated by that final reseal.
        "notarize": false,
        "entitlements": "./scripts/entitlements.mac.plist",
        // Default every nested executable to no entitlements. The custom signer grants only exact
        // role paths and separates local-compatible from Developer ID production policy.
        "entitlementsInherit": "./scripts/entitlements.mac.none.plist",
        "sign": "./scripts/sign-scoped-entitlements.js",
        "extendInfo": {
            "NSContactsUsageDescription": "Gator needs access to your Contacts",
            "NSAppleEventsUsageDescription": "Gator needs access to run AppleScripts",
            "NSSystemAdministrationUsageDescription": "Gator needs access to manage your system",
        },
        "gatekeeperAssess": false,
        // Electron 44 itself supports macOS 13, but the reviewed official ARM64 zrok v2.0.4 payload
        // declares a macOS 15 deployment target. Advertising 15.0 keeps the complete bundled feature
        // set honest. Do not exclude zrok from signing: Electron Builder must replace the tracked
        // admission seal with the selected Gator package identity and the no-entitlement policy.
        "minimumSystemVersion": "15.0",
    },
    "dmg": {
        // A production image is Developer-ID signed. Local images (around an ad-hoc or an Apple
        // Development app) remain unsigned containers and are never release assets.
        "sign": productionSigning,
        "writeUpdateInfo": false
    }
};

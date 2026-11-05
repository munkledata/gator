import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as asar from "@electron/asar";
import { parse as parseHtml } from "parse5";
import { parse as parsePlist } from "plist";
import ts from "typescript";
import { compareArtifactDirectories } from "./build-equivalence.mjs";

const require = createRequire(import.meta.url);
const {
    MAX_MESSAGES_HELPER_BYTES,
    proveMessagesHelperContentEquivalent,
    readStableRegularFileSnapshot,
    withPrivateMessagesHelperCopy
} = require("../packages/server/scripts/messages-helper-signing-proof.js");

// Exercise the same TypeScript policy used by the Electron shell without making Node reinterpret
// packages/server (a CommonJS Electron package) as ESM and emit MODULE_TYPELESS_PACKAGE_JSON.
const nativePolicySource = fs.readFileSync(
    new URL("../packages/server/src/nativeBinaryPolicy.ts", import.meta.url),
    "utf8"
);
const nativePolicyJavaScript = ts.transpileModule(nativePolicySource, {
    compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022
    }
}).outputText;
const nativePolicyModuleUrl = `data:text/javascript;base64,${Buffer.from(nativePolicyJavaScript).toString("base64")}`;
const { verifyNativeBinary, verifyPrivateApiHelper } = await import(nativePolicyModuleUrl);

const APP_RESOURCES_PREFIX = "packages/server/appResources/";
const APP_ARCHIVE = "Contents/Resources/app.asar";
const APP_UNPACKED = "Contents/Resources/app.asar.unpacked";
const APP_LOGICAL_ROOT = "Contents/Resources/app";
const UI_ROOT = "Contents/Resources/ui";
const UI_INDEX = `${UI_ROOT}/index.html`;
const UI_MANIFEST = `${UI_ROOT}/.vite/manifest.json`;
const DAEMON_ENTRY = "Contents/Resources/bbd/daemon-entry.cjs";
const MAX_DAEMON_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_UI_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_NATIVE_MANIFEST_BYTES = 1024 * 1024;
const MAX_NATIVE_LICENSE_BYTES = 128 * 1024;
const MAX_THIRD_PARTY_NOTICES_BYTES = 1024 * 1024;
const MAX_PACKAGE_METADATA_BYTES = 64 * 1024;
const MAX_RUNTIME_JAVASCRIPT_BYTES = 1024 * 1024;
const MAX_SIGNING_CERTIFICATE_BYTES = 1024 * 1024;
const ASAR_INTEGRITY_BLOCK_BYTES = 4 * 1024 * 1024;
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_ASAR_ENTRY_COUNT = 100_000;
const MAX_ASAR_DEPTH = 64;
const MAX_ASAR_FILE_BYTES = 512 * 1024 * 1024;
const MAX_ASAR_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const SQLITE_PROBE_TIMEOUT_MS = 10_000;
const SQLITE_PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
const MAC_NATIVE_ADDON_PROBE_TIMEOUT_MS = 10_000;
const MAC_NATIVE_ADDON_PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
const BETTER_SQLITE3_VERSION = "13.0.3";
const ELECTRON_VERSION = "44.10.0";
const MINIMUM_MACOS_VERSION = "15.0";
const REPOSITORY_ROOT = fileURLToPath(new URL("../", import.meta.url));
const TRUSTED_BETTER_SQLITE3_MODULE = fileURLToPath(new URL("../node_modules/better-sqlite3", import.meta.url));
const TRUSTED_NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));
export const TRUSTED_ELECTRON_BINARY = fileURLToPath(
    new URL("../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", import.meta.url)
);
const ELECTRON_FRAMEWORK_BINARY = "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework";

const REQUIRED_UI_FILES = [
    "favicon.ico",
    "logo192.png",
    "logo512.png",
    "manifest.json",
    "robots.txt",
    "tray-icon-dark.png"
].map(relative => `${UI_ROOT}/${relative}`);

const ELECTRON_FRAMEWORK_RESOURCES = "Contents/Frameworks/Electron Framework.framework/Versions/A/Resources";
const REQUIRED_ELECTRON_RESOURCE_FILES = [
    "Info.plist",
    "MainMenu.nib",
    "chrome_100_percent.pak",
    "chrome_200_percent.pak",
    "en.lproj/locale.pak",
    "icudtl.dat",
    "resources.pak"
].map(relative => `${ELECTRON_FRAMEWORK_RESOURCES}/${relative}`);

function listJavaScriptFiles(root, relative = "") {
    const files = [];
    for (const entry of fs.readdirSync(path.join(root, relative), {
        withFileTypes: true
    })) {
        const child = path.posix.join(relative, entry.name);
        if (entry.isDirectory()) files.push(...listJavaScriptFiles(root, child));
        else if (entry.isFile() && entry.name.endsWith(".js")) files.push(child);
    }
    return files.sort();
}

export const PACKAGED_RUNTIME_PACKAGE_POLICIES = [
    {
        name: "better-sqlite3",
        version: BETTER_SQLITE3_VERSION,
        main: "lib/index.js",
        entries: listJavaScriptFiles(path.join(TRUSTED_NODE_MODULES, "better-sqlite3", "lib")).map(
            relative => `lib/${relative}`
        )
    },
    {
        name: "node-mac-contacts",
        version: "1.7.2",
        main: "index.js",
        entries: ["index.js"]
    },
    {
        name: "node-mac-permissions",
        version: "2.5.0",
        main: "index.js",
        entries: ["index.js"]
    },
    {
        name: "bindings",
        version: "1.5.0",
        main: "./bindings.js",
        entries: ["bindings.js"]
    },
    {
        name: "file-uri-to-path",
        version: "1.0.0",
        main: "index.js",
        entries: ["index.js"]
    }
];

const PACKAGED_RUNTIME_GRAPH_FILES = ["app", "bbd"].flatMap(tree =>
    PACKAGED_RUNTIME_PACKAGE_POLICIES.flatMap(policy => [
        `Contents/Resources/${tree}/node_modules/${policy.name}/package.json`,
        ...policy.entries.map(entry => `Contents/Resources/${tree}/node_modules/${policy.name}/${entry}`)
    ])
);

// These are the native Electron components the packaged launcher directly depends on. Use the
// framework's real Versions/A paths: the convenient top-level framework entries are symlinks by
// design, while the verifier deliberately rejects linked path components.
export const ELECTRON_RUNTIME_FILES = [
    ELECTRON_FRAMEWORK_BINARY,
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib",
    "Contents/Frameworks/Gator Helper.app/Contents/MacOS/Gator Helper",
    "Contents/Frameworks/Gator Helper (GPU).app/Contents/MacOS/Gator Helper (GPU)",
    "Contents/Frameworks/Gator Helper (Plugin).app/Contents/MacOS/Gator Helper (Plugin)",
    "Contents/Frameworks/Gator Helper (Renderer).app/Contents/MacOS/Gator Helper (Renderer)",
    "Contents/Frameworks/Mantle.framework/Versions/A/Mantle",
    "Contents/Frameworks/ReactiveObjC.framework/Versions/A/ReactiveObjC",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"
];

export const MESSAGES_HELPER_PAYLOAD = "private-api/macos11/BlueBubblesHelper.dylib";
export const MESSAGES_HELPER_PACKAGED_PATH = `Contents/Resources/appResources/${MESSAGES_HELPER_PAYLOAD}`;
const MESSAGES_HELPER_SOURCE_BUNDLE_PATH =
    "provenance/bluebubbles-helper/bluebubbles-helper-7b5d0e16d784f88d3af0807e21fb5ef50234482f.bundle";
const MESSAGES_HELPER_SOURCE_PATH = "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_SOURCE_BINARY_SHA256 = "7e098b21646bab9888bb0ee6264661e18cd1cd3785ab6ea7eb1c8c04ddd02938";
const MESSAGES_HELPER_SOURCE_SIZE = 658480;
const MESSAGES_HELPER_TRANSFORM_KIND = "developer-id-resign-v1";
const MESSAGES_HELPER_LOCAL_TRANSFORM_KIND = "local-adhoc-resign-v1";
export const REQUIRED_PRIVATE_API_FILES = ["macos11/BlueBubblesHelper.dylib"];
// Gator's own sandboxed frame grabber for video previews (packages/video-poster).
export const VIDEO_POSTER_PAYLOAD = "macos/tools/gator-video-poster/arm64/gator-video-poster";
const VIDEO_POSTER_PACKAGED_PATH = `Contents/Resources/appResources/${VIDEO_POSTER_PAYLOAD}`;
export const REQUIRED_NATIVE_PAYLOADS = [
    "macos/daemons/gator-rcs/arm64/gator-rcs",
    "macos/daemons/zrok/arm64/zrok",
    MESSAGES_HELPER_PAYLOAD,
    VIDEO_POSTER_PAYLOAD
];

export const PACKAGED_MAC_NATIVE_ADDONS = [
    `${APP_UNPACKED}/node_modules/node-mac-contacts/build/Release/contacts.node`,
    `${APP_UNPACKED}/node_modules/node-mac-permissions/build/Release/permissions.node`,
    "Contents/Resources/bbd/node_modules/node-mac-contacts/build/Release/contacts.node",
    "Contents/Resources/bbd/node_modules/node-mac-permissions/build/Release/permissions.node"
];

export const PACKAGED_MAC_NATIVE_ADDON_MODULES = [
    "Contents/Resources/app.asar/node_modules/node-mac-contacts",
    "Contents/Resources/app.asar/node_modules/node-mac-permissions",
    "Contents/Resources/bbd/node_modules/node-mac-contacts",
    "Contents/Resources/bbd/node_modules/node-mac-permissions"
];

export const NATIVE_LICENSE_POLICIES = {
    "gator-rcs": {
        spdx: "AGPL-3.0-or-later",
        sourceFile: "packages/rcs-sidecar/LICENSE",
        packagedPath: "licenses/gator-rcs-AGPL-3.0-or-later.txt",
        sha256: "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0",
        correspondingSourceAsset: "gator-rcs-corresponding-source.tar.gz",
        sourceRevision: "same-commit"
    },
    zrok: {
        spdx: "Apache-2.0",
        sourceFile: "packages/server/appResources/licenses/zrok-2.0.4-Apache-2.0.txt",
        packagedPath: "licenses/zrok-2.0.4-Apache-2.0.txt",
        sha256: "a1ac6968b53d0542a930420fc9933ee1ec3644bcf4278c77e8909c1876349dee"
    },
    BlueBubblesHelper: {
        spdx: "Apache-2.0",
        sourceFile: "packages/server/appResources/licenses/bluebubbles-helper-Apache-2.0.txt",
        packagedPath: "licenses/bluebubbles-helper-Apache-2.0.txt",
        sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"
    },
    "gator-video-poster": {
        spdx: "Apache-2.0",
        sourceFile: "LICENSE",
        packagedPath: "licenses/gator-video-poster-Apache-2.0.txt",
        sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"
    }
};

export const NATIVE_BUNDLED_LICENSE_POLICIES = {
    BlueBubblesHelper: [
        {
            spdx: "LicenseRef-Public-Domain OR BSD-3-Clause",
            sourceFile:
                "packages/server/appResources/licenses/CocoaAsyncSocket-7.6.5-Public-Domain-or-BSD-3-Clause.txt",
            packagedPath: "licenses/CocoaAsyncSocket-7.6.5-Public-Domain-or-BSD-3-Clause.txt",
            sha256: "a591e14acf21833e30d4dc8206bbbeaa36bc29e0447c6d05e544ea2f3ae4581d"
        }
    ]
};

export const REQUIRED_FILES = [
    "Contents/MacOS/Gator",
    "Contents/Info.plist",
    APP_ARCHIVE,
    // Browser assets are real signed resources so the forked daemon can securely open them by fd.
    UI_INDEX,
    UI_MANIFEST,
    ...REQUIRED_UI_FILES,
    "Contents/Resources/app/package.json",
    "Contents/Resources/app/dist/main.js",
    "Contents/Resources/app/dist/preload.js",
    DAEMON_ENTRY,
    ...PACKAGED_RUNTIME_GRAPH_FILES,
    ...PACKAGED_MAC_NATIVE_ADDONS,
    "Contents/Resources/appResources/native-binary-manifest.json",
    "Contents/Resources/appResources/THIRD_PARTY_NOTICES.txt",
    ...Object.values(NATIVE_LICENSE_POLICIES).map(policy => `Contents/Resources/appResources/${policy.packagedPath}`),
    ...Object.values(NATIVE_BUNDLED_LICENSE_POLICIES)
        .flat()
        .map(policy => `Contents/Resources/appResources/${policy.packagedPath}`),
    "Contents/Resources/appResources/privacy-erase.sh",
    ...REQUIRED_ELECTRON_RESOURCE_FILES,
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/vk_swiftshader_icd.json",
    "Contents/Frameworks/Gator Helper.app/Contents/Info.plist",
    "Contents/Frameworks/Gator Helper (GPU).app/Contents/Info.plist",
    "Contents/Frameworks/Gator Helper (Plugin).app/Contents/Info.plist",
    "Contents/Frameworks/Gator Helper (Renderer).app/Contents/Info.plist",
    "Contents/Frameworks/Mantle.framework/Versions/A/Resources/Info.plist",
    "Contents/Frameworks/ReactiveObjC.framework/Versions/A/Resources/Info.plist",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/Info.plist",
    ...ELECTRON_RUNTIME_FILES,
    ...REQUIRED_NATIVE_PAYLOADS.map(relative => `Contents/Resources/appResources/${relative}`)
];

export const ARCHITECTURE_FILES = ["Contents/MacOS/Gator", ...ELECTRON_RUNTIME_FILES, ...PACKAGED_MAC_NATIVE_ADDONS];

const EXECUTABLE_FILES = [
    "Contents/MacOS/Gator",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
    "Contents/Frameworks/Gator Helper.app/Contents/MacOS/Gator Helper",
    "Contents/Frameworks/Gator Helper (GPU).app/Contents/MacOS/Gator Helper (GPU)",
    "Contents/Frameworks/Gator Helper (Plugin).app/Contents/MacOS/Gator Helper (Plugin)",
    "Contents/Frameworks/Gator Helper (Renderer).app/Contents/MacOS/Gator Helper (Renderer)",
    "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
    "Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs",
    "Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok",
    `Contents/Resources/appResources/${MESSAGES_HELPER_PAYLOAD}`,
    VIDEO_POSTER_PACKAGED_PATH
];

/** Thin native payloads selected by the shell for each runtime architecture. */
export const ARCHITECTURE_SPECIFIC_FILES = {
    arm64: [
        // better-sqlite3 13 selects one platform prebuild at runtime. Inspect only the active slice in
        // both dependency trees instead of accepting an unrelated cached architecture.
        `${APP_UNPACKED}/node_modules/better-sqlite3/prebuilds/darwin-arm64.node`,
        "Contents/Resources/bbd/node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
        "Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs",
        "Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok",
        VIDEO_POSTER_PACKAGED_PATH
    ]
};

const EXPECTED_APP_UNPACKED_FILES = [
    "node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
    "node_modules/node-mac-contacts/build/Release/contacts.node",
    "node_modules/node-mac-permissions/build/Release/permissions.node"
].sort();
const EXPECTED_BBD_NATIVE_FILES = [
    "node_modules/better-sqlite3/prebuilds/darwin-arm64.node",
    "node_modules/node-mac-contacts/build/Release/contacts.node",
    "node_modules/node-mac-permissions/build/Release/permissions.node"
].sort();

export const ARCHITECTURE_SPECIFIC_RESOURCES = {
    arm64: [`${ELECTRON_FRAMEWORK_RESOURCES}/v8_context_snapshot.arm64.bin`]
};

export const REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES = {
    "Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs": ["arm64"],
    "Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok": ["arm64"],
    [`Contents/Resources/appResources/${MESSAGES_HELPER_PAYLOAD}`]: ["arm64e"],
    [VIDEO_POSTER_PACKAGED_PATH]: ["arm64"]
};

export const REQUIRED_FRAMEWORK_SYMLINKS = {
    "Contents/Frameworks/Electron Framework.framework/Electron Framework": {
        target: "Versions/Current/Electron Framework",
        kind: "file"
    },
    "Contents/Frameworks/Electron Framework.framework/Helpers": {
        target: "Versions/Current/Helpers",
        kind: "directory"
    },
    "Contents/Frameworks/Electron Framework.framework/Libraries": {
        target: "Versions/Current/Libraries",
        kind: "directory"
    },
    "Contents/Frameworks/Electron Framework.framework/Resources": {
        target: "Versions/Current/Resources",
        kind: "directory"
    },
    "Contents/Frameworks/Electron Framework.framework/Versions/Current": {
        target: "A",
        kind: "directory"
    },
    "Contents/Frameworks/Mantle.framework/Mantle": {
        target: "Versions/Current/Mantle",
        kind: "file"
    },
    "Contents/Frameworks/Mantle.framework/Resources": {
        target: "Versions/Current/Resources",
        kind: "directory"
    },
    "Contents/Frameworks/Mantle.framework/Versions/Current": {
        target: "A",
        kind: "directory"
    },
    "Contents/Frameworks/ReactiveObjC.framework/ReactiveObjC": {
        target: "Versions/Current/ReactiveObjC",
        kind: "file"
    },
    "Contents/Frameworks/ReactiveObjC.framework/Resources": {
        target: "Versions/Current/Resources",
        kind: "directory"
    },
    "Contents/Frameworks/ReactiveObjC.framework/Versions/Current": {
        target: "A",
        kind: "directory"
    },
    "Contents/Frameworks/Squirrel.framework/Resources": {
        target: "Versions/Current/Resources",
        kind: "directory"
    },
    "Contents/Frameworks/Squirrel.framework/Squirrel": {
        target: "Versions/Current/Squirrel",
        kind: "file"
    },
    "Contents/Frameworks/Squirrel.framework/Versions/Current": {
        target: "A",
        kind: "directory"
    }
};

// Gator packages are Apple-Silicon-only. Keep retired Intel daemon paths explicitly forbidden so
// an old build artifact cannot silently re-enter a signed ARM64 application.
export const UNSUPPORTED_NATIVE_PAYLOADS = [
    // Application JavaScript must be archived; a legacy unpacked app tree would make it directly
    // replaceable by the runtime account if installation ownership regressed.
    APP_LOGICAL_ROOT,
    "Contents/Resources/default_app.asar",
    "Contents/Resources/appResources/macos/daemons/gator-rcs/x86/gator-rcs",
    "Contents/Resources/appResources/macos/daemons/zrok/x86/zrok"
];

const CODESIGN = "/usr/bin/codesign";
const LIPO = "/usr/bin/lipo";
const OTOOL = "/usr/bin/otool";
const VTOOL = "/usr/bin/vtool";
const ELECTRON_FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
const ELECTRON_FUSE_VERSION_V1 = 1;
const ELECTRON_FUSE_DISABLED = "0".charCodeAt(0);
const REQUIRED_DISABLED_ELECTRON_FUSES = new Map([
    [0, "RunAsNode"],
    [2, "EnableNodeOptionsEnvironmentVariable"],
    [3, "EnableNodeCliInspectArguments"],
    [7, "GrantFileProtocolExtraPrivileges"]
]);
const REQUIRED_ENABLED_ELECTRON_FUSES = new Map([
    [4, "EnableEmbeddedAsarIntegrityValidation"],
    [5, "OnlyLoadAppFromAsar"]
]);
const EXPECTED_DEVELOPER_ID_APP_ENTITLEMENTS = {
    "com.apple.security.automation.apple-events": true,
    "com.apple.security.cs.allow-jit": true,
    "com.apple.security.personal-information.addressbook": true
};
const EXPECTED_LOCAL_APP_ENTITLEMENTS = {
    ...EXPECTED_DEVELOPER_ID_APP_ENTITLEMENTS,
    "com.apple.security.cs.disable-library-validation": true
};
// The Apple Development build (--local-apple-development) keeps exactly the local entitlement set.
const EXPECTED_LOCAL_APPLE_DEVELOPMENT_APP_ENTITLEMENTS = EXPECTED_LOCAL_APP_ENTITLEMENTS;
const EXPECTED_JIT_ENTITLEMENTS = {
    "com.apple.security.cs.allow-jit": true
};
const EXPECTED_NO_ENTITLEMENTS = {};
const APP_AND_UTILITY_ENTITLEMENT_POLICY = "app-and-utility";
const EXPECTED_NESTED_ENTITLEMENT_POLICIES = [
    ["Contents/Frameworks/Gator Helper.app", APP_AND_UTILITY_ENTITLEMENT_POLICY],
    ["Contents/Frameworks/Gator Helper (Renderer).app", EXPECTED_JIT_ENTITLEMENTS],
    ["Contents/Frameworks/Gator Helper (GPU).app", EXPECTED_JIT_ENTITLEMENTS],
    ["Contents/Frameworks/Gator Helper (Plugin).app", EXPECTED_NO_ENTITLEMENTS],
    [ELECTRON_FRAMEWORK_BINARY, EXPECTED_NO_ENTITLEMENTS],
    [
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
        EXPECTED_NO_ENTITLEMENTS
    ],
    ["Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib", EXPECTED_NO_ENTITLEMENTS],
    [
        "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib",
        EXPECTED_NO_ENTITLEMENTS
    ],
    ["Contents/Frameworks/Mantle.framework/Versions/A/Mantle", EXPECTED_NO_ENTITLEMENTS],
    ["Contents/Frameworks/ReactiveObjC.framework/Versions/A/ReactiveObjC", EXPECTED_NO_ENTITLEMENTS],
    ["Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel", EXPECTED_NO_ENTITLEMENTS],
    ["Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt", EXPECTED_NO_ENTITLEMENTS],
    [`${APP_UNPACKED}/node_modules/better-sqlite3/prebuilds/darwin-arm64.node`, EXPECTED_NO_ENTITLEMENTS],
    [`${APP_UNPACKED}/node_modules/node-mac-contacts/build/Release/contacts.node`, EXPECTED_NO_ENTITLEMENTS],
    [`${APP_UNPACKED}/node_modules/node-mac-permissions/build/Release/permissions.node`, EXPECTED_NO_ENTITLEMENTS],
    ["Contents/Resources/bbd/node_modules/better-sqlite3/prebuilds/darwin-arm64.node", EXPECTED_NO_ENTITLEMENTS],
    ["Contents/Resources/bbd/node_modules/node-mac-contacts/build/Release/contacts.node", EXPECTED_NO_ENTITLEMENTS],
    [
        "Contents/Resources/bbd/node_modules/node-mac-permissions/build/Release/permissions.node",
        EXPECTED_NO_ENTITLEMENTS
    ],
    ["Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs", EXPECTED_NO_ENTITLEMENTS],
    ["Contents/Resources/appResources/macos/daemons/zrok/arm64/zrok", EXPECTED_NO_ENTITLEMENTS],
    [`Contents/Resources/appResources/${MESSAGES_HELPER_PAYLOAD}`, EXPECTED_NO_ENTITLEMENTS],
    [VIDEO_POSTER_PACKAGED_PATH, EXPECTED_NO_ENTITLEMENTS]
];
const HARDENED_ELECTRON_HELPERS = [
    "Contents/Frameworks/Gator Helper.app",
    "Contents/Frameworks/Gator Helper (Renderer).app",
    "Contents/Frameworks/Gator Helper (GPU).app",
    "Contents/Frameworks/Gator Helper (Plugin).app"
];
const REVIEWED_HELPER_EXECUTABLE_DIRECTORIES = [
    ["Contents/Frameworks/Gator Helper.app/Contents/MacOS", "Gator Helper"],
    ["Contents/Frameworks/Gator Helper (Renderer).app/Contents/MacOS", "Gator Helper (Renderer)"],
    ["Contents/Frameworks/Gator Helper (GPU).app/Contents/MacOS", "Gator Helper (GPU)"],
    ["Contents/Frameworks/Gator Helper (Plugin).app/Contents/MacOS", "Gator Helper (Plugin)"]
];
const CODESIGN_METADATA_COMMAND = 'exec /usr/bin/codesign -d --verbose=4 "$1" 2>&1';

const SQLITE_PROBE_SOURCE = String.raw`
const [trustedModule, ...nativeBindings] = process.argv.slice(1);
if (!trustedModule || nativeBindings.length !== 2) {
  throw new Error("expected one trusted module and two packaged native bindings");
}
const BetterSqlite3 = require(trustedModule);
const names = ["app", "bbd"];
const trees = nativeBindings.map((nativeBinding, index) => {
  const database = new BetterSqlite3(":memory:", { nativeBinding });
  try {
    const row = database.prepare("select sqlite_version() AS version").get();
    if (!row || typeof row.version !== "string") throw new Error("SQLite returned no version");
    return { name: names[index], sqliteVersion: row.version };
  } finally {
    database.close();
  }
});
process.stdout.write(JSON.stringify({ schemaVersion: 1, trees }));
`;

const MAC_NATIVE_ADDON_PROBE_SOURCE = String.raw`
const nativeBindings = process.argv.slice(1);
const names = ["app-contacts", "app-permissions", "bbd-contacts", "bbd-permissions"];
if (nativeBindings.length !== names.length) {
  throw new Error("expected four packaged macOS native bindings");
}
const modules = nativeBindings.map((nativeBinding, index) => {
  const loaded = require(nativeBinding);
  if (!loaded || typeof loaded !== "object" || typeof loaded.getAuthStatus !== "function") {
    throw new Error("packaged macOS native binding has an invalid interface");
  }
  return { name: names[index], loaded: true };
});
process.stdout.write(JSON.stringify({ schemaVersion: 1, modules }));
`;

function findAppBundles(root) {
    const pending = [root];
    const found = [];

    while (pending.length > 0) {
        const current = pending.pop();
        if (!current) continue;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            if (/\.app$/i.test(entry.name)) {
                assert.equal(
                    entry.isDirectory(),
                    true,
                    `package output contains a non-directory app bundle candidate: ${absolute}`
                );
                found.push(absolute);
            } else if (entry.isDirectory()) {
                pending.push(absolute);
            }
        }
    }

    return found;
}

function inferExpectedArchitectures(app) {
    const outputDirectory = path.basename(path.dirname(app));
    if (outputDirectory === "mac-arm64") return ["arm64"];
    throw new Error(`unsupported package output directory ${outputDirectory}; Gator packages must be ARM64-only`);
}

function commandFailureDetail(error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : "";
    const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8").trim() : String(stderr ?? "").trim();
    return detail ? `: ${detail}` : "";
}

function runChecked(run, description, command, args, options = {}) {
    try {
        return run(command, args, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            ...options
        });
    } catch (error) {
        throw new Error(`${description}${commandFailureDetail(error)}`, {
            cause: error
        });
    }
}

function isContainedPath(root, candidate) {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function pathEntryExists(candidate) {
    try {
        fs.lstatSync(candidate);
        return true;
    } catch (error) {
        if (error && typeof error === "object" && error.code === "ENOENT") return false;
        throw error;
    }
}

const APP_ARCHIVE_VIEWS = new Map();

function assertAsarIntegrityMetadata(integrity, relative, size) {
    assert.ok(
        integrity && typeof integrity === "object" && !Array.isArray(integrity),
        `packaged app.asar file has no integrity metadata: ${relative}`
    );
    assert.deepEqual(
        Object.keys(integrity).sort(),
        ["algorithm", "blockSize", "blocks", "hash"],
        `packaged app.asar file has unexpected integrity metadata: ${relative}`
    );
    assert.equal(
        integrity.algorithm,
        "SHA256",
        `packaged app.asar file uses an unsupported integrity algorithm: ${relative}`
    );
    assert.equal(
        integrity.blockSize,
        ASAR_INTEGRITY_BLOCK_BYTES,
        `packaged app.asar file uses an unexpected integrity block size: ${relative}`
    );
    assert.match(integrity.hash, /^[0-9a-f]{64}$/, `packaged app.asar file has an invalid integrity hash: ${relative}`);
    const expectedBlocks = Math.max(1, Math.ceil(size / ASAR_INTEGRITY_BLOCK_BYTES));
    assert.ok(
        Array.isArray(integrity.blocks) &&
            integrity.blocks.length === expectedBlocks &&
            integrity.blocks.every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)),
        `packaged app.asar file has invalid integrity blocks: ${relative}`
    );
}

function collectAsarFileInventory(
    node,
    relative = "",
    inventory = {
        files: [],
        unpacked: [],
        metadata: new Map(),
        packedRanges: [],
        entryCount: 0,
        totalBytes: 0
    },
    depth = 0
) {
    assert.ok(depth <= MAX_ASAR_DEPTH, `packaged app.asar exceeds the maximum directory depth: ${relative || "/"}`);
    inventory.entryCount += 1;
    assert.ok(inventory.entryCount <= MAX_ASAR_ENTRY_COUNT, "packaged app.asar contains too many entries");
    assert.ok(
        node && typeof node === "object" && !Array.isArray(node),
        `packaged app.asar contains an invalid entry: ${relative || "/"}`
    );
    assert.equal(Object.hasOwn(node, "link"), false, `packaged app.asar contains a symbolic link: ${relative}`);
    if (Object.hasOwn(node, "files")) {
        assert.ok(
            node.files && typeof node.files === "object" && !Array.isArray(node.files),
            `packaged app.asar contains an invalid directory: ${relative || "/"}`
        );
        assert.notEqual(node.unpacked, true, `packaged app.asar unpacks an entire directory: ${relative || "/"}`);
        for (const [name, child] of Object.entries(node.files)) {
            assert.ok(
                name.length > 0 && name !== "." && name !== ".." && !/[\\/\0]/.test(name),
                `packaged app.asar contains an unsafe entry name: ${name}`
            );
            collectAsarFileInventory(child, relative ? `${relative}/${name}` : name, inventory, depth + 1);
        }
        return inventory;
    }

    assert.ok(
        Number.isSafeInteger(node.size) && node.size >= 0 && node.size <= MAX_ASAR_FILE_BYTES,
        `packaged app.asar contains an invalid file size: ${relative}`
    );
    inventory.totalBytes += node.size;
    assert.ok(
        Number.isSafeInteger(inventory.totalBytes) && inventory.totalBytes <= MAX_ASAR_TOTAL_BYTES,
        "packaged app.asar declares too many total bytes"
    );
    assertAsarIntegrityMetadata(node.integrity, relative, node.size);
    if (node.unpacked === true) {
        assert.ok(relative.endsWith(".node"), `packaged app.asar unpacks a non-native file: ${relative}`);
        assert.equal(
            Object.hasOwn(node, "offset"),
            false,
            `packaged app.asar unpacked entry has an archive offset: ${relative}`
        );
        inventory.unpacked.push(relative);
    } else {
        assert.equal(
            relative.endsWith(".node"),
            false,
            `packaged app.asar keeps a native addon inside the archive: ${relative}`
        );
        assert.match(node.offset, /^(?:0|[1-9]\d*)$/, `packaged app.asar contains an invalid file offset: ${relative}`);
        const offset = Number(node.offset);
        const end = offset + node.size;
        assert.ok(
            Number.isSafeInteger(offset) && Number.isSafeInteger(end),
            `packaged app.asar file range is outside the safe integer range: ${relative}`
        );
        inventory.packedRanges.push({ relative, offset, end });
    }
    inventory.files.push(relative);
    inventory.metadata.set(relative, {
        size: node.size,
        integrity: node.integrity,
        unpacked: node.unpacked === true
    });
    return inventory;
}

function listSafeRegularFiles(root, description) {
    const files = [];
    const pending = [{ absolute: root, relative: "" }];
    while (pending.length > 0) {
        const directory = pending.pop();
        if (!directory) continue;
        for (const entry of fs.readdirSync(directory.absolute, { withFileTypes: true })) {
            assert.ok(
                entry.name.length > 0 && entry.name !== "." && entry.name !== ".." && !entry.name.includes("\0"),
                `packaged ${description} contains an unsafe entry name`
            );
            const absolute = path.join(directory.absolute, entry.name);
            const relative = directory.relative ? `${directory.relative}/${entry.name}` : entry.name;
            const stat = fs.lstatSync(absolute);
            assert.equal(stat.isSymbolicLink(), false, `packaged ${description} contains a symbolic link: ${relative}`);
            if (stat.isDirectory()) {
                pending.push({ absolute, relative });
            } else {
                assert.ok(stat.isFile(), `packaged ${description} contains a non-regular entry: ${relative}`);
                files.push(relative);
            }
        }
    }
    return files.sort();
}

function prepareAppArchive(app) {
    const archive = assertRegularContainedFile(app, APP_ARCHIVE, "Electron application archive");
    assertSafeResourceTree(app, APP_UNPACKED, "Electron unpacked native tree");
    const archiveStat = fs.statSync(archive);
    assert.ok(
        archiveStat.size >= 8 && archiveStat.size <= MAX_ASAR_TOTAL_BYTES + MAX_ASAR_HEADER_BYTES + 8,
        "packaged app.asar has an invalid total size"
    );
    const prefix = Buffer.alloc(8);
    const descriptor = fs.openSync(archive, "r");
    try {
        assert.equal(
            fs.readSync(descriptor, prefix, 0, prefix.length, 0),
            prefix.length,
            "packaged app.asar has a truncated size prefix"
        );
    } finally {
        fs.closeSync(descriptor);
    }
    assert.equal(prefix.readUInt32LE(0), 4, "packaged app.asar has an invalid size pickle");
    const declaredHeaderSize = prefix.readUInt32LE(4);
    assert.ok(
        declaredHeaderSize > 0 &&
            declaredHeaderSize <= MAX_ASAR_HEADER_BYTES &&
            8 + declaredHeaderSize <= archiveStat.size,
        "packaged app.asar declares an invalid header size"
    );

    const rawHeader = asar.getRawHeader(archive);
    assert.equal(rawHeader.headerSize, declaredHeaderSize, "packaged app.asar header size changed during inspection");
    assert.ok(
        Buffer.byteLength(rawHeader.headerString, "utf8") <= MAX_ASAR_HEADER_BYTES,
        "packaged app.asar header exceeds the reviewed bound"
    );
    const inventory = collectAsarFileInventory(rawHeader.header);
    assert.deepEqual(
        [...inventory.unpacked].sort(),
        EXPECTED_APP_UNPACKED_FILES,
        "packaged app.asar unpacked native inventory does not match the reviewed ARM64 policy"
    );
    const archiveDataBytes = archiveStat.size - 8 - rawHeader.headerSize;
    const ranges = [...inventory.packedRanges].sort(
        (left, right) =>
            left.offset - right.offset ||
            left.end - left.offset - (right.end - right.offset) ||
            left.relative.localeCompare(right.relative)
    );
    let nextOffset = 0;
    for (const range of ranges) {
        assert.equal(
            range.offset,
            nextOffset,
            `packaged app.asar contains a gap or overlapping file range: ${range.relative}`
        );
        assert.ok(range.end <= archiveDataBytes, `packaged app.asar file range exceeds the archive: ${range.relative}`);
        nextOffset = range.end;
    }
    assert.equal(
        nextOffset,
        archiveDataBytes,
        "packaged app.asar declared ranges do not cover the exact archive data region"
    );
    const unpackedRoot = path.join(app, ...APP_UNPACKED.split("/"));
    assert.deepEqual(
        listSafeRegularFiles(unpackedRoot, "Electron unpacked native tree"),
        [...inventory.unpacked].sort(),
        "packaged app.asar.unpacked inventory does not match the archive header"
    );
    let unpackedPhysicalBytes = 0;
    for (const relative of inventory.unpacked) {
        const physical = path.join(unpackedRoot, ...relative.split("/"));
        const physicalSize = fs.statSync(physical).size;
        assert.ok(
            physicalSize > 0 && physicalSize <= MAX_ASAR_FILE_BYTES,
            `packaged app.asar unpacked file exceeds the reviewed physical size bound: ${relative}`
        );
        unpackedPhysicalBytes += physicalSize;
        assert.ok(
            Number.isSafeInteger(unpackedPhysicalBytes) && unpackedPhysicalBytes <= MAX_ASAR_TOTAL_BYTES,
            "packaged app.asar unpacked files exceed the reviewed aggregate physical size bound"
        );
    }
    assert.ok(
        archiveDataBytes + unpackedPhysicalBytes <= MAX_ASAR_TOTAL_BYTES,
        "packaged app.asar packed and unpacked files exceed the reviewed extraction size bound"
    );

    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gator-asar-inspection-"));
    const extractedRoot = path.join(temporaryRoot, "app");
    try {
        asar.uncache(archive);
        asar.extractAll(archive, extractedRoot);
        assert.deepEqual(
            listSafeRegularFiles(extractedRoot, "extracted Electron application tree"),
            [...inventory.files].sort(),
            "packaged app.asar extracted inventory does not match its header"
        );
        for (const [relative, metadata] of inventory.metadata) {
            const payload = fs.readFileSync(path.join(extractedRoot, ...relative.split("/")));
            if (metadata.unpacked) {
                assert.ok(
                    payload.length > 0 && payload.length <= MAX_ASAR_FILE_BYTES,
                    `packaged app.asar extracted unpacked file exceeds the reviewed size bound: ${relative}`
                );
                continue;
            }
            assert.equal(
                payload.length,
                metadata.size,
                `packaged app.asar file size does not match its header: ${relative}`
            );
            assert.equal(
                createHash("sha256").update(payload).digest("hex"),
                metadata.integrity.hash,
                `packaged app.asar file hash does not match its header: ${relative}`
            );
            const blocks = [];
            for (let offset = 0; offset < payload.length; offset += ASAR_INTEGRITY_BLOCK_BYTES) {
                blocks.push(
                    createHash("sha256")
                        .update(payload.subarray(offset, offset + ASAR_INTEGRITY_BLOCK_BYTES))
                        .digest("hex")
                );
            }
            if (blocks.length === 0) blocks.push(createHash("sha256").update(payload).digest("hex"));
            assert.deepEqual(
                blocks,
                metadata.integrity.blocks,
                `packaged app.asar block hashes do not match its header: ${relative}`
            );
        }
    } catch (error) {
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
        throw error;
    } finally {
        asar.uncache(archive);
    }
    return {
        temporaryRoot,
        extractedRoot,
        headerHash: createHash("sha256").update(rawHeader.headerString).digest("hex")
    };
}

function resolvePackagedFileLocation(app, relative) {
    const logicalPrefix = `${APP_LOGICAL_ROOT}/`;
    if (relative.startsWith(logicalPrefix)) {
        const view = APP_ARCHIVE_VIEWS.get(path.resolve(app));
        assert.ok(view, "packaged app.asar has not been prepared for inspection");
        return {
            root: view.extractedRoot,
            relative: relative.slice(logicalPrefix.length)
        };
    }
    return { root: path.resolve(app), relative };
}

function assertRegularContainedFile(app, relative, description = "required file") {
    assert.equal(typeof relative, "string", `packaged app ${description} path must be a string`);
    assert.ok(
        relative.length > 0 && !relative.includes("\0") && !path.isAbsolute(relative),
        `packaged app ${description} path is invalid: ${relative}`
    );

    const location = resolvePackagedFileLocation(app, relative);
    const appAbsolute = path.resolve(location.root);
    const candidate = path.resolve(appAbsolute, ...location.relative.split("/"));
    assert.ok(
        isContainedPath(appAbsolute, candidate) && candidate !== appAbsolute,
        `packaged app ${description} escapes the bundle: ${relative}`
    );

    let current = appAbsolute;
    const components = location.relative.split("/");
    for (const [index, component] of components.entries()) {
        assert.ok(
            component.length > 0 && component !== "." && component !== "..",
            `packaged app ${description} path is invalid: ${relative}`
        );
        current = path.join(current, component);
        let stat;
        try {
            stat = fs.lstatSync(current);
        } catch (error) {
            if (error && typeof error === "object" && error.code === "ENOENT") {
                assert.fail(`packaged app is missing a regular ${description}: ${relative}`);
            }
            throw error;
        }
        assert.equal(
            stat.isSymbolicLink(),
            false,
            `packaged app ${description} path contains a symbolic link: ${relative}`
        );
        const isFinal = index === components.length - 1;
        assert.ok(
            isFinal ? stat.isFile() : stat.isDirectory(),
            `packaged app is missing a regular ${description}: ${relative}`
        );
    }

    const realApp = fs.realpathSync(appAbsolute);
    const realCandidate = fs.realpathSync(candidate);
    assert.ok(
        isContainedPath(realApp, realCandidate) && realCandidate !== realApp,
        `packaged app ${description} resolves outside the bundle: ${relative}`
    );
    return candidate;
}

function assertSafeResourceTree(app, relative, description) {
    const appAbsolute = path.resolve(app);
    const root = path.resolve(appAbsolute, ...relative.split("/"));
    assert.ok(
        isContainedPath(appAbsolute, root) && root !== appAbsolute,
        `packaged ${description} escapes the bundle: ${relative}`
    );

    let current = appAbsolute;
    for (const component of relative.split("/")) {
        assert.ok(
            component.length > 0 && component !== "." && component !== "..",
            `packaged ${description} path is invalid: ${relative}`
        );
        current = path.join(current, component);
        const stat = fs.lstatSync(current);
        assert.equal(
            stat.isSymbolicLink(),
            false,
            `packaged ${description} path contains a symbolic link: ${relative}`
        );
        assert.ok(stat.isDirectory(), `packaged ${description} is not a regular directory: ${relative}`);
    }

    const pending = [{ absolute: root, relative }];
    while (pending.length > 0) {
        const directory = pending.pop();
        if (!directory) continue;
        for (const entry of fs.readdirSync(directory.absolute, {
            withFileTypes: true
        })) {
            const absolute = path.join(directory.absolute, entry.name);
            const childRelative = `${directory.relative}/${entry.name}`;
            const stat = fs.lstatSync(absolute);
            assert.equal(
                stat.isSymbolicLink(),
                false,
                `packaged ${description} contains a symbolic link: ${childRelative}`
            );
            if (stat.isDirectory()) {
                pending.push({ absolute, relative: childRelative });
                continue;
            }
            assert.ok(stat.isFile(), `packaged ${description} contains a non-regular entry: ${childRelative}`);
        }
    }
}

function verifyFrameworkSymlinks(app) {
    const appAbsolute = path.resolve(app);
    const frameworks = path.join(appAbsolute, "Contents/Frameworks");
    const found = new Map();
    const pending = [frameworks];

    while (pending.length > 0) {
        const directory = pending.pop();
        if (!directory) continue;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const absolute = path.join(directory, entry.name);
            const relative = path.relative(appAbsolute, absolute).split(path.sep).join("/");
            const stat = fs.lstatSync(absolute);
            if (stat.isSymbolicLink()) {
                const expected = REQUIRED_FRAMEWORK_SYMLINKS[relative];
                assert.ok(expected, `packaged Frameworks tree contains an unexpected symbolic link: ${relative}`);
                const target = fs.readlinkSync(absolute);
                assert.equal(
                    target,
                    expected.target,
                    `packaged framework symbolic link has the wrong target: ${relative}`
                );
                const resolvedTarget = path.resolve(path.dirname(absolute), target);
                assert.ok(
                    isContainedPath(appAbsolute, resolvedTarget),
                    `packaged framework symbolic link escapes the bundle: ${relative}`
                );
                let canonicalTarget;
                try {
                    canonicalTarget = fs.realpathSync(absolute);
                } catch (error) {
                    throw new Error(`packaged framework symbolic link is broken: ${relative}`, {
                        cause: error
                    });
                }
                assert.ok(
                    isContainedPath(fs.realpathSync(appAbsolute), canonicalTarget),
                    `packaged framework symbolic link resolves outside the bundle: ${relative}`
                );
                const targetStat = fs.statSync(absolute);
                assert.ok(
                    expected.kind === "file" ? targetStat.isFile() : targetStat.isDirectory(),
                    `packaged framework symbolic link has the wrong target type: ${relative}`
                );
                found.set(relative, target);
                continue;
            }
            if (stat.isDirectory()) {
                pending.push(absolute);
                continue;
            }
            assert.ok(stat.isFile(), `packaged Frameworks tree contains a non-regular entry: ${relative}`);
        }
    }

    assert.deepEqual(
        [...found.keys()].sort(),
        Object.keys(REQUIRED_FRAMEWORK_SYMLINKS).sort(),
        "packaged Frameworks symbolic-link inventory does not match the reviewed layout"
    );
}

function readBoundedUtf8(app, relative, description, maximumBytes) {
    const absolute = assertRegularContainedFile(app, relative, description);
    const size = fs.statSync(absolute).size;
    assert.ok(size <= maximumBytes, `packaged ${description} exceeds ${maximumBytes} bytes`);
    return fs.readFileSync(absolute, "utf8");
}

function readJsonMetadata(app, relative, description, maximumBytes) {
    const source = readBoundedUtf8(app, relative, description, maximumBytes);
    try {
        return JSON.parse(source);
    } catch (error) {
        throw new Error(`packaged ${description} is unreadable`, { cause: error });
    }
}

function readPlistMetadata(app, relative, description) {
    const source = readBoundedUtf8(app, relative, description, MAX_PACKAGE_METADATA_BYTES);
    try {
        return parsePlist(source);
    } catch (error) {
        throw new Error(`packaged ${description} is unreadable`, { cause: error });
    }
}

function verifyBundleMetadata(app, appAsarHeaderHash) {
    const appInfo = readPlistMetadata(app, "Contents/Info.plist", "application Info.plist");
    assert.equal(
        appInfo?.CFBundleIdentifier,
        "com.gator.server",
        "packaged application has the wrong bundle identifier"
    );
    assert.equal(appInfo?.CFBundleExecutable, "Gator", "packaged application has the wrong executable name");
    assert.equal(
        appInfo?.LSMinimumSystemVersion,
        MINIMUM_MACOS_VERSION,
        `packaged application must require macOS ${MINIMUM_MACOS_VERSION}`
    );
    assert.deepEqual(
        appInfo?.ElectronAsarIntegrity,
        {
            "Resources/app.asar": {
                algorithm: "SHA256",
                hash: appAsarHeaderHash
            }
        },
        "packaged application ASAR integrity metadata does not match app.asar"
    );

    const electronInfo = readPlistMetadata(
        app,
        `${ELECTRON_FRAMEWORK_RESOURCES}/Info.plist`,
        "Electron Framework Info.plist"
    );
    assert.equal(
        electronInfo?.CFBundleIdentifier,
        "com.github.Electron.framework",
        "packaged Electron Framework has the wrong bundle identifier"
    );
    assert.equal(
        electronInfo?.CFBundleVersion,
        ELECTRON_VERSION,
        `packaged Electron Framework must be version ${ELECTRON_VERSION}`
    );
}

function fileSha256(file) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function readReviewedMessagesHelperSnapshots(app) {
    const source = readStableRegularFileSnapshot(REPOSITORY_ROOT, MESSAGES_HELPER_SOURCE_PATH, {
        description: "tracked reviewed Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    assert.equal(
        source.size,
        MESSAGES_HELPER_SOURCE_SIZE,
        "tracked reviewed Messages helper size differs from the pinned source"
    );
    assert.equal(
        source.sha256,
        MESSAGES_HELPER_SOURCE_BINARY_SHA256,
        "tracked reviewed Messages helper hash differs from the pinned source"
    );
    const packaged = readStableRegularFileSnapshot(app, MESSAGES_HELPER_PACKAGED_PATH, {
        description: "packaged Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    return { packaged, source };
}

/**
 * Electron hands bbd the packaged Messages helper's digest (its manifest entry's `sha256`), and bbd
 * keeps every restored iMessage feature (FP-006) off unless that digest is in its
 * FP006_MESSAGES_HELPER_SHA256S list. bbd uses a helper digest for nothing else, so finding this one
 * as a whole hex string in the daemon bundle means the list holds it.
 */
export function daemonListsMessagesHelperDigest(daemonSource, helperSha256) {
    assert.equal(typeof daemonSource, "string", "packaged daemon source must be text");
    assert.match(String(helperSha256), /^[0-9a-f]{64}$/, "packaged Messages helper digest is not a lowercase SHA-256");
    return new RegExp(`(?<![0-9A-Fa-f])${helperSha256}(?![0-9A-Fa-f])`).test(daemonSource);
}

function verifyMessagesHelperPackagingEvidence(entry, app, signaturePolicy, run) {
    assert.deepEqual(
        entry?.packagingPolicy,
        { allowedTransforms: [MESSAGES_HELPER_TRANSFORM_KIND, MESSAGES_HELPER_LOCAL_TRANSFORM_KIND] },
        "Messages helper packaging policy does not match the reviewed transform"
    );
    assert.equal(
        entry?.provenance?.sourceBinarySize,
        MESSAGES_HELPER_SOURCE_SIZE,
        "Messages helper source-size evidence does not match the reviewed input"
    );
    assert.equal(
        entry?.provenance?.sourceBinarySha256,
        MESSAGES_HELPER_SOURCE_BINARY_SHA256,
        "Messages helper source hash does not match the reviewed input"
    );

    const { packaged, source } = readReviewedMessagesHelperSnapshots(app);
    assert.equal(
        packaged.sha256,
        signaturePolicy.messagesHelperSha256,
        "Messages helper changed after signature inspection"
    );

    const transform = entry.packagingTransform;
    assert.equal(
        transform?.kind,
        signaturePolicy.developerIdSigned ? MESSAGES_HELPER_TRANSFORM_KIND : MESSAGES_HELPER_LOCAL_TRANSFORM_KIND,
        signaturePolicy.developerIdSigned
            ? "Developer-ID helper transform is missing"
            : "local ad-hoc helper transform is missing"
    );
    assert.equal(transform.sourceBinarySize, MESSAGES_HELPER_SOURCE_SIZE, "helper transform source size is incorrect");
    assert.equal(
        transform.sourceBinarySha256,
        MESSAGES_HELPER_SOURCE_BINARY_SHA256,
        "helper transform source hash is incorrect"
    );
    assert.equal(transform.finalBinarySize, packaged.size, "helper transform final size is incorrect");
    assert.equal(transform.finalBinarySha256, packaged.sha256, "helper transform final hash is incorrect");
    const recomputedContentProof = proveMessagesHelperContentEquivalent(source.bytes, packaged.bytes, { run });
    assert.equal(
        recomputedContentProof.sourceCanonicalSize,
        recomputedContentProof.finalCanonicalSize,
        "packaged Messages helper canonical size differs from the reviewed source"
    );
    assert.equal(
        recomputedContentProof.sourceCanonicalSha256,
        recomputedContentProof.finalCanonicalSha256,
        "packaged Messages helper canonical bytes differ from the reviewed source"
    );
    assert.deepEqual(
        transform.contentProof,
        recomputedContentProof,
        "helper transform content proof does not match independently recomputed canonical bytes"
    );
    if (!signaturePolicy.developerIdSigned) {
        assert.deepEqual(
            transform.signature,
            signaturePolicy.messagesHelperSignature,
            "helper transform does not match the actual local ad-hoc signature"
        );
        assert.deepEqual(
            transform.outerSignature,
            signaturePolicy.outerSignature,
            "helper transform does not match the actual outer local ad-hoc signature"
        );
        return packaged;
    }
    assert.match(
        transform.signature?.certificateSha1,
        /^[0-9A-F]{40}$/,
        "helper transform certificate SHA-1 is invalid"
    );
    assert.equal(
        transform.outerSignature?.certificateSha1,
        transform.signature.certificateSha1,
        "helper transform certificate does not match the outer signer"
    );
    assert.deepEqual(
        {
            kind: transform.signature.kind,
            identifier: transform.signature.identifier,
            teamIdentifier: transform.signature.teamIdentifier,
            certificateSha1: transform.signature.certificateSha1,
            hardenedRuntime: transform.signature.hardenedRuntime,
            entitlements: transform.signature.entitlements,
            verification: transform.signature.verification,
            secureTimestamp: transform.signature.secureTimestamp
        },
        signaturePolicy.messagesHelperSignature,
        "helper transform does not match the actual Developer-ID signature"
    );
    assert.deepEqual(
        {
            kind: transform.outerSignature.kind,
            identifier: transform.outerSignature.identifier,
            teamIdentifier: transform.outerSignature.teamIdentifier,
            certificateSha1: transform.outerSignature.certificateSha1,
            hardenedRuntime: transform.outerSignature.hardenedRuntime,
            verification: transform.outerSignature.verification,
            secureTimestamp: transform.outerSignature.secureTimestamp
        },
        signaturePolicy.outerSignature,
        "helper transform does not match the actual outer Developer-ID signature"
    );
    return packaged;
}

function verifyPackagedRuntimeEntryGraph(app) {
    for (const tree of ["app", "bbd"]) {
        for (const policy of PACKAGED_RUNTIME_PACKAGE_POLICIES) {
            const packageRoot = `Contents/Resources/${tree}/node_modules/${policy.name}`;
            const metadata = readJsonMetadata(
                app,
                `${packageRoot}/package.json`,
                `${tree} ${policy.name} package metadata`,
                MAX_PACKAGE_METADATA_BYTES
            );
            assert.equal(
                metadata?.name,
                policy.name,
                `packaged ${tree} dependency has the wrong package name: ${policy.name}`
            );
            assert.equal(
                metadata?.version,
                policy.version,
                `packaged ${tree} dependency has the wrong version: ${policy.name}`
            );
            assert.equal(
                metadata?.main ?? "index.js",
                policy.main,
                `packaged ${tree} dependency has the wrong main entry: ${policy.name}`
            );

            for (const entry of policy.entries) {
                const relative = `${packageRoot}/${entry}`;
                const packaged = assertRegularContainedFile(app, relative, `${tree} ${policy.name} runtime entry`);
                const trusted = path.join(TRUSTED_NODE_MODULES, policy.name, ...entry.split("/"));
                const packagedSize = fs.statSync(packaged).size;
                const trustedSize = fs.statSync(trusted).size;
                assert.ok(
                    packagedSize <= MAX_RUNTIME_JAVASCRIPT_BYTES && trustedSize <= MAX_RUNTIME_JAVASCRIPT_BYTES,
                    `packaged runtime JavaScript exceeds ${MAX_RUNTIME_JAVASCRIPT_BYTES} bytes: ${relative}`
                );
                assert.equal(
                    packagedSize,
                    trustedSize,
                    `packaged runtime JavaScript size differs from the locked dependency: ${relative}`
                );
                assert.equal(
                    fileSha256(packaged),
                    fileSha256(trusted),
                    `packaged runtime JavaScript differs from the locked dependency: ${relative}`
                );
            }
        }
    }
}

function readCodeEntitlements(run, executable, description) {
    const entitlementsSource = runChecked(run, `${description} entitlement inspection failed`, CODESIGN, [
        "--display",
        "--verbose=4",
        "--xml",
        "--entitlements",
        "-",
        executable
    ]);
    const serialized = String(entitlementsSource).trim();
    // A verified signature with no entitlement blob emits no XML on some macOS/codesign versions.
    // The caller performs strict signature verification before treating successful empty output as
    // the reviewed empty policy.
    if (serialized.length === 0) return EXPECTED_NO_ENTITLEMENTS;
    try {
        return parsePlist(serialized);
    } catch (error) {
        throw new Error(`${description} entitlements are unreadable`, { cause: error });
    }
}

function readCodeSignatureMetadata(run, executable, description) {
    return String(
        runChecked(run, `${description} signature metadata inspection failed`, "/bin/sh", [
            "-c",
            CODESIGN_METADATA_COMMAND,
            "gator-codesign-metadata",
            executable
        ])
    );
}

function readCodeSigningCertificateSha1(run, executable, description, { requireAbsent = false } = {}) {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gator-codesign-certificate-"));
    const certificatePrefix = path.join(temporaryRoot, "certificate-");
    try {
        runChecked(run, `${description} certificate extraction failed`, CODESIGN, [
            "--display",
            `--extract-certificates=${certificatePrefix}`,
            executable
        ]);
        if (requireAbsent) {
            assert.deepEqual(fs.readdirSync(temporaryRoot), [], `${description} must not have a signing certificate`);
            return undefined;
        }
        const certificate = readStableRegularFileSnapshot(temporaryRoot, "certificate-0", {
            description: `${description} leaf signing certificate`,
            maxBytes: MAX_SIGNING_CERTIFICATE_BYTES
        });
        assert.ok(certificate.size > 0, `${description} leaf signing certificate is empty`);
        return createHash("sha1").update(certificate.bytes).digest("hex").toUpperCase();
    } finally {
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
}

function assertHardenedRuntime(metadata, description) {
    assert.match(
        metadata,
        /^CodeDirectory .*\bflags=.*\bruntime\b.*$/m,
        `${description} must enable the hardened runtime`
    );
}

function assertSecureTimestamp(metadata, description) {
    const value = metadata.match(/^Timestamp=(.*)$/m)?.[1]?.trim();
    const sentinel = value?.toLowerCase();
    assert.ok(
        value && sentinel !== "none" && sentinel !== "not set",
        `${description} must have a secure signing timestamp`
    );
}

function assertLocalAdhocSignature(metadata, description) {
    assert.match(metadata, /^Signature=adhoc$/m, `${description} must use an ad-hoc signature`);
    assert.match(
        metadata,
        /^CodeDirectory .*\bflags=0x0*10002\(adhoc,runtime\)(?: |$)/m,
        `${description} must use an ad-hoc CodeDirectory with only the runtime flag`
    );
    assert.doesNotMatch(metadata, /^Authority=/m, `${description} must not have a signing certificate`);
    const teamIdentifier = metadata.match(/^TeamIdentifier=(.*)$/m)?.[1]?.trim();
    assert.ok(teamIdentifier === undefined || teamIdentifier === "not set", `${description} must not have a Team ID`);
    const timestamp = metadata
        .match(/^Timestamp=(.*)$/m)?.[1]
        ?.trim()
        .toLowerCase();
    assert.ok(
        timestamp === undefined || timestamp === "none" || timestamp === "not set",
        `${description} must not have a secure signing timestamp`
    );
}

/**
 * The codesign -R rule for --local-apple-development: Apple's certificate chain, the exact leaf
 * certificate (by its SHA-1) and that certificate's team. The outer app also pins its identifier.
 */
export function appleDevelopmentRequirement({ teamId, certificateSha1, withIdentifier }) {
    const certificateRule =
        `anchor apple generic and certificate leaf = H"${certificateSha1}" and ` +
        `certificate leaf[subject.OU] = "${teamId}"`;
    return withIdentifier ? `identifier "com.gator.server" and ${certificateRule}` : certificateRule;
}

// One part of an Apple Development build: an Apple Development certificate of the expected team,
// only the hardened-runtime flag, and Apple's secure timestamp.
function assertAppleDevelopmentSignature(metadata, description, teamId) {
    assert.doesNotMatch(metadata, /^Signature=adhoc$/m, `${description} must not be ad-hoc signed`);
    const firstAuthority = metadata.match(/^Authority=(.*)$/m)?.[1];
    assert.ok(
        firstAuthority?.startsWith("Apple Development:"),
        `${description} must be signed with an Apple Development certificate`
    );
    assert.doesNotMatch(
        metadata,
        /^Authority=Developer ID Application:/m,
        `${description} must not use a Developer ID certificate`
    );
    assert.equal(
        metadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
        teamId,
        `${description} must use Team ID ${teamId}`
    );
    assert.match(
        metadata,
        /^CodeDirectory .*\bflags=0x0*10000\(runtime\)(?: |$)/m,
        `${description} must use a CodeDirectory with only the runtime flag`
    );
    assertSecureTimestamp(metadata, description);
}

/**
 * The designated requirement is the rule macOS stores with each privacy grant to recognise "the
 * same app" later. An Apple Development build must have the rule that names the certificate, so a
 * grant survives the next build. codesign prints a dotted identifier in quotes and a plain one
 * without, and adds "# " when it works the rule out instead of reading it from the signature.
 */
export function appleDevelopmentDesignatedRequirementPattern(identifier) {
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
        String.raw`^(?:# )?designated => identifier (?:"${escaped}"|${escaped}) and anchor apple generic and ` +
            String.raw`certificate leaf\[subject\.CN\] = "Apple Development: [^"]+" and ` +
            String.raw`certificate 1\[field\.1\.2\.840\.113635\.100\.6\.2\.1\] \/\* exists \*\/$`,
        "m"
    );
}

function verifySignaturePolicy(run, app, { requireDeveloperId = false, expectedTeamId, appleDevelopment } = {}) {
    runChecked(run, "packaged app signature verification failed", CODESIGN, [
        "--verify",
        "--deep",
        "--strict",
        "--verbose=2",
        app
    ]);
    // With --deep, codesign tests -R against the outer app only. So in --local-apple-development mode
    // each part also gets its own -R check below.
    const appRequirement = appleDevelopment
        ? appleDevelopmentRequirement({ ...appleDevelopment, withIdentifier: true })
        : 'identifier "com.gator.server"';
    runChecked(run, "packaged app identifier verification failed", CODESIGN, [
        "--verify",
        "--deep",
        "--strict",
        `-R=${appRequirement}`,
        app
    ]);
    const metadata = readCodeSignatureMetadata(run, app, "packaged app");
    assert.match(metadata, /^Identifier=com\.gator\.server$/m, "packaged app signature identifier is incorrect");
    assertHardenedRuntime(metadata, "packaged app");

    const developerIdSigned = /^Authority=Developer ID Application:/m.test(metadata);
    const expectedAppEntitlements = appleDevelopment
        ? EXPECTED_LOCAL_APPLE_DEVELOPMENT_APP_ENTITLEMENTS
        : developerIdSigned
          ? EXPECTED_DEVELOPER_ID_APP_ENTITLEMENTS
          : EXPECTED_LOCAL_APP_ENTITLEMENTS;
    const outerTeamIdentifier = metadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim();
    let outerCertificateSha1;
    if (appleDevelopment) {
        // --local-apple-development names the exact certificate; it is never guessed from the app.
        assertAppleDevelopmentSignature(metadata, "Apple Development packaged app", appleDevelopment.teamId);
        outerCertificateSha1 = readCodeSigningCertificateSha1(run, app, "Apple Development packaged app");
        assert.equal(
            outerCertificateSha1,
            appleDevelopment.certificateSha1,
            "Apple Development packaged app is not signed with the expected certificate"
        );
        const designatedRequirement = String(
            runChecked(run, "packaged app designated requirement inspection failed", CODESIGN, [
                "--display",
                "--requirements",
                "-",
                app
            ])
        );
        assert.match(
            designatedRequirement,
            appleDevelopmentDesignatedRequirementPattern("com.gator.server"),
            "packaged app designated requirement must name its Apple Development certificate"
        );
    } else if (developerIdSigned) {
        outerCertificateSha1 = readCodeSigningCertificateSha1(run, app, "Developer ID packaged app");
        assert.ok(
            outerTeamIdentifier && outerTeamIdentifier !== "not set",
            "Developer ID packaged app signature must expose a Team ID"
        );
        assertSecureTimestamp(metadata, "Developer ID packaged app");
    } else {
        assertLocalAdhocSignature(metadata, "local packaged app");
        readCodeSigningCertificateSha1(run, app, "local packaged app", { requireAbsent: true });
    }
    if (requireDeveloperId) {
        assert.equal(developerIdSigned, true, "production packaged app must use a Developer ID Application identity");
        assert.equal(
            outerTeamIdentifier,
            expectedTeamId,
            "production packaged app does not use the expected Developer Team ID"
        );
        assertSecureTimestamp(metadata, "production packaged app");
    }

    assert.deepEqual(
        readCodeEntitlements(run, app, "packaged app"),
        expectedAppEntitlements,
        "packaged app entitlements do not match the reviewed policy"
    );
    let messagesHelperSignature;
    let messagesHelperSha256;
    for (const [relative, policy] of EXPECTED_NESTED_ENTITLEMENT_POLICIES) {
        // The Messages helper stays ad-hoc in every local build, so it never gets the certificate rule.
        const requirementArguments =
            appleDevelopment && relative !== MESSAGES_HELPER_PACKAGED_PATH
                ? [`-R=${appleDevelopmentRequirement({ ...appleDevelopment, withIdentifier: false })}`]
                : [];
        const inspectComponent = executable => {
            const description = `packaged component ${relative}`;
            runChecked(run, `${description} signature verification failed`, CODESIGN, [
                "--verify",
                "--strict",
                "--verbose=2",
                ...requirementArguments,
                executable
            ]);
            const componentMetadata = readCodeSignatureMetadata(run, executable, description);
            if (developerIdSigned) {
                assert.match(
                    componentMetadata,
                    /^Authority=Developer ID Application:/m,
                    `Developer ID packaged component must use Developer ID: ${relative}`
                );
                assert.equal(
                    componentMetadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
                    outerTeamIdentifier,
                    `packaged component must use the outer app Team ID: ${relative}`
                );
                assertSecureTimestamp(componentMetadata, `Developer ID packaged component ${relative}`);
            }
            // Every part except the Messages helper is signed like the app: Developer ID (checked
            // just above), the exact Apple Development certificate, or ad-hoc. The helper has its own
            // checks below.
            if (relative !== MESSAGES_HELPER_PACKAGED_PATH) {
                if (appleDevelopment) {
                    assertAppleDevelopmentSignature(
                        componentMetadata,
                        `Apple Development ${description}`,
                        appleDevelopment.teamId
                    );
                } else if (!developerIdSigned) {
                    assertLocalAdhocSignature(componentMetadata, `local ${description}`);
                }
            }
            if (relative === MESSAGES_HELPER_PACKAGED_PATH) {
                assert.match(
                    componentMetadata,
                    /^Identifier=BlueBubblesHelper$/m,
                    "packaged Messages helper signature identifier is incorrect"
                );
                assertHardenedRuntime(componentMetadata, "packaged Messages helper");
                if (developerIdSigned) {
                    assert.match(
                        componentMetadata,
                        /^Authority=Developer ID Application:/m,
                        "Developer ID packaged Messages helper must use Developer ID"
                    );
                    assert.equal(
                        componentMetadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
                        outerTeamIdentifier,
                        "production packaged Messages helper must use the outer app Team ID"
                    );
                    assertSecureTimestamp(componentMetadata, "Developer ID packaged Messages helper");
                } else {
                    assertLocalAdhocSignature(componentMetadata, "local packaged Messages helper");
                    readCodeSigningCertificateSha1(run, executable, "local packaged Messages helper", {
                        requireAbsent: true
                    });
                }
            }
            const expectedEntitlements =
                policy === APP_AND_UTILITY_ENTITLEMENT_POLICY ? expectedAppEntitlements : policy;
            const componentEntitlements = readCodeEntitlements(run, executable, description);
            assert.deepEqual(
                componentEntitlements,
                expectedEntitlements,
                `packaged component entitlements do not match the reviewed policy: ${relative}`
            );
            if (relative === MESSAGES_HELPER_PACKAGED_PATH) {
                const certificateSha1 = developerIdSigned
                    ? readCodeSigningCertificateSha1(run, executable, "Developer ID packaged Messages helper")
                    : undefined;
                messagesHelperSignature = {
                    kind: developerIdSigned ? "developer-id" : "adhoc",
                    identifier: componentMetadata.match(/^Identifier=(.+)$/m)?.[1]?.trim(),
                    ...(developerIdSigned
                        ? {
                              teamIdentifier: componentMetadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
                              certificateSha1
                          }
                        : {}),
                    hardenedRuntime: /^CodeDirectory .*[,(]runtime[,)].*$/m.test(componentMetadata),
                    entitlements: Object.keys(componentEntitlements).sort(),
                    verification: "valid",
                    secureTimestamp: developerIdSigned
                        ? Boolean(componentMetadata.match(/^Timestamp=(.+)$/m)?.[1]?.trim())
                        : false
                };
            }
        };
        if (relative === MESSAGES_HELPER_PACKAGED_PATH) {
            const snapshot = readStableRegularFileSnapshot(app, relative, {
                description: "Messages helper signature snapshot",
                maxBytes: MAX_MESSAGES_HELPER_BYTES
            });
            messagesHelperSha256 = snapshot.sha256;
            // Signature/profile checks and later canonical proof must authenticate the same bytes,
            // even when the package path is replaced between external inspection commands.
            withPrivateMessagesHelperCopy(snapshot.bytes, inspectComponent);
        } else {
            inspectComponent(path.join(app, relative));
        }
    }
    for (const relative of HARDENED_ELECTRON_HELPERS) {
        const helperMetadata = readCodeSignatureMetadata(run, path.join(app, relative), `packaged helper ${relative}`);
        assertHardenedRuntime(helperMetadata, `packaged helper ${relative}`);
        if (developerIdSigned) {
            assert.equal(
                helperMetadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
                outerTeamIdentifier,
                `packaged helper must use the outer app Team ID: ${relative}`
            );
        }
        if (requireDeveloperId) {
            assertSecureTimestamp(helperMetadata, `production packaged helper ${relative}`);
        }
        if (appleDevelopment) {
            assert.equal(
                helperMetadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
                appleDevelopment.teamId,
                `Apple Development packaged helper must use Team ID ${appleDevelopment.teamId}: ${relative}`
            );
            assertSecureTimestamp(helperMetadata, `Apple Development packaged helper ${relative}`);
        }
    }
    for (const [relativeDirectory, expectedExecutable] of REVIEWED_HELPER_EXECUTABLE_DIRECTORIES) {
        assert.deepEqual(
            fs.readdirSync(path.join(app, relativeDirectory)).sort(),
            [expectedExecutable],
            `packaged helper contains an unexpected executable: ${relativeDirectory}`
        );
    }
    assert.ok(messagesHelperSignature, "packaged Messages helper signature evidence is missing");
    if (developerIdSigned) {
        assert.equal(
            messagesHelperSignature.certificateSha1,
            outerCertificateSha1,
            "Developer ID packaged Messages helper must use the outer app signing certificate"
        );
    }
    if (appleDevelopment) {
        // The 7-key outer signature a local-apple-development helper record must carry. The startup
        // policy (nativeBinaryPolicy.ts) and the afterSign hook (adhoc-sign.js) use the same shape.
        return {
            developerIdSigned,
            outerSignature: {
                kind: "apple-development",
                identifier: "com.gator.server",
                teamIdentifier: outerTeamIdentifier,
                certificateSha1: outerCertificateSha1,
                hardenedRuntime: true,
                verification: "valid",
                secureTimestamp: true
            },
            messagesHelperSignature,
            messagesHelperSha256
        };
    }
    return {
        developerIdSigned,
        outerSignature: {
            kind: developerIdSigned ? "developer-id" : "adhoc",
            identifier: "com.gator.server",
            ...(developerIdSigned
                ? { teamIdentifier: outerTeamIdentifier, certificateSha1: outerCertificateSha1 }
                : {}),
            hardenedRuntime: true,
            verification: "valid",
            secureTimestamp: developerIdSigned
        },
        messagesHelperSignature,
        messagesHelperSha256
    };
}

function findDistributionImages(root) {
    const pending = [root];
    const found = [];
    while (pending.length > 0) {
        const current = pending.pop();
        if (!current) continue;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const absolute = path.join(current, entry.name);
            if (entry.isSymbolicLink()) {
                assert.fail(`package output contains a symbolic link: ${absolute}`);
            }
            if (entry.isDirectory()) {
                if (!entry.name.endsWith(".app")) pending.push(absolute);
            } else if (entry.isFile() && entry.name.endsWith(".dmg")) {
                found.push(absolute);
            }
        }
    }
    return found.sort();
}

function verifyProductionDistribution(run, releasesDir, app, expectedTeamId) {
    assert.match(expectedTeamId, /^[A-Z0-9]{10}$/, "production verification requires an exact Developer Team ID");
    const images = findDistributionImages(releasesDir);
    assert.equal(images.length, 1, "production verification requires exactly one DMG");
    const image = images[0];
    runChecked(run, "production DMG signature verification failed", CODESIGN, [
        "--verify",
        "--strict",
        "--verbose=2",
        image
    ]);
    const imageMetadata = readCodeSignatureMetadata(run, image, "production DMG");
    assert.match(
        imageMetadata,
        /^Authority=Developer ID Application:/m,
        "production DMG must use a Developer ID Application identity"
    );
    assert.equal(
        imageMetadata.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim(),
        expectedTeamId,
        "production DMG does not use the expected Developer Team ID"
    );
    assertSecureTimestamp(imageMetadata, "production DMG");
    for (const target of [app, image]) {
        runChecked(run, "production notarization ticket validation failed", "/usr/bin/xcrun", [
            "stapler",
            "validate",
            target
        ]);
    }
    runChecked(run, "production Gatekeeper assessment failed", "/usr/sbin/spctl", [
        "--assess",
        "--type",
        "execute",
        "--verbose=4",
        app
    ]);
    runChecked(run, "production DMG Gatekeeper assessment failed", "/usr/sbin/spctl", [
        "--assess",
        "--type",
        "open",
        "--context",
        "context:primary-signature",
        "--verbose=4",
        image
    ]);

    const mountRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gator-dmg-inspection-"));
    const mountPoint = path.join(mountRoot, "volume");
    fs.mkdirSync(mountPoint, { mode: 0o700 });
    let mounted = false;
    let failure;
    try {
        runChecked(run, "production DMG read-only mount failed", "/usr/bin/hdiutil", [
            "attach",
            "-readonly",
            "-nobrowse",
            "-noautoopen",
            "-mountpoint",
            mountPoint,
            image
        ]);
        mounted = true;
        const mountedApp = path.join(mountPoint, "Gator.app");
        assert.deepEqual(
            findAppBundles(mountPoint)
                .map(candidate => path.resolve(candidate))
                .sort(),
            [path.resolve(mountedApp)],
            "production DMG must contain exactly one real Gator.app bundle"
        );
        assert.equal(
            fs.lstatSync(mountedApp).isSymbolicLink(),
            false,
            "production DMG app must not be a symbolic link"
        );
        verifySignaturePolicy(run, mountedApp, {
            requireDeveloperId: true,
            expectedTeamId
        });
        runChecked(run, "mounted production app ticket validation failed", "/usr/bin/xcrun", [
            "stapler",
            "validate",
            mountedApp
        ]);
        runChecked(run, "mounted production app Gatekeeper assessment failed", "/usr/sbin/spctl", [
            "--assess",
            "--type",
            "execute",
            "--verbose=4",
            mountedApp
        ]);
        compareArtifactDirectories(app, mountedApp);
        const metadataRelative = "Contents/Resources/gator-build-metadata.json";
        assert.equal(
            createHash("sha256")
                .update(fs.readFileSync(path.join(app, metadataRelative)))
                .digest("hex"),
            createHash("sha256")
                .update(fs.readFileSync(path.join(mountedApp, metadataRelative)))
                .digest("hex"),
            "production DMG contains different build metadata from the verified app"
        );
    } catch (error) {
        failure = error;
    }

    if (mounted) {
        try {
            runChecked(run, "production DMG detach failed", "/usr/bin/hdiutil", ["detach", "-quiet", mountPoint]);
        } catch (error) {
            failure ??= error;
        }
    }
    try {
        fs.rmSync(mountRoot, { recursive: true, force: true });
    } catch (error) {
        failure ??= error;
    }
    if (failure) throw failure;
    return image;
}

function resolveUiAssetReference(reference, sourceDescription) {
    assert.equal(typeof reference, "string", `${sourceDescription} contains a non-string asset reference`);
    const trimmed = reference.trim();
    assert.ok(trimmed.length > 0, `${sourceDescription} contains an empty asset reference`);

    const withoutSuffix = trimmed.split(/[?#]/, 1)[0];
    let decoded;
    try {
        decoded = decodeURIComponent(withoutSuffix);
    } catch (error) {
        throw new Error(`${sourceDescription} contains a malformed encoded asset path`, {
            cause: error
        });
    }
    assert.ok(
        decoded.length > 0 &&
            !decoded.includes("\\") &&
            !decoded.includes("\0") &&
            !decoded.startsWith("//") &&
            !/^[a-z][a-z\d+.-]*:/i.test(decoded),
        `${sourceDescription} contains a non-local asset reference: ${reference}`
    );

    // Vite may emit either ./assets/file.js or /assets/file.js. Both are rooted at the built UI.
    const uiRelative = decoded.startsWith("/") ? decoded.slice(1) : decoded;
    const packagedRelative = path.posix.normalize(path.posix.join(UI_ROOT, uiRelative));
    assert.ok(
        packagedRelative.startsWith(`${UI_ROOT}/`),
        `${sourceDescription} asset reference escapes the UI root: ${reference}`
    );
    return packagedRelative;
}

function verifyUiAssets(app) {
    const html = readBoundedUtf8(app, UI_INDEX, "UI index", MAX_UI_METADATA_BYTES);
    const parseErrors = [];
    const document = parseHtml(html, {
        onParseError: error => parseErrors.push(error)
    });
    assert.deepEqual(parseErrors, [], "packaged UI index contains invalid HTML");

    const references = [];
    const scripts = [];
    const stylesheets = [];
    const modulePreloads = [];
    const pending = [document];
    while (pending.length > 0) {
        const node = pending.pop();
        if (!node) continue;
        if (node.nodeName === "base") {
            assert.fail("packaged UI index must not contain a base element");
        }
        const attributes = new Map(
            Array.isArray(node.attrs) ? node.attrs.map(attribute => [attribute.name, attribute.value]) : []
        );
        if (node.nodeName === "script") {
            assert.equal(attributes.has("href"), false, "packaged UI script must not contain href");
            assert.ok(attributes.has("src"), "packaged UI index must not contain inline scripts");
            assert.equal(attributes.get("type"), "module", "packaged UI entry scripts must use type=module");
            references.push(attributes.get("src"));
            scripts.push(attributes.get("src"));
        }
        if (node.nodeName === "link") {
            assert.equal(attributes.has("src"), false, "packaged UI link must not contain src");
            assert.ok(attributes.has("href") && attributes.has("rel"), "packaged UI link must contain href and rel");
            const href = attributes.get("href");
            const relations = new Set(attributes.get("rel").toLowerCase().split(/\s+/).filter(Boolean));
            references.push(href);
            if (relations.has("stylesheet")) stylesheets.push(href);
            if (relations.has("modulepreload")) modulePreloads.push(href);
        }
        if (Array.isArray(node.childNodes)) pending.push(...node.childNodes);
    }
    assert.ok(references.length > 0, "packaged UI index references no entry assets");
    const resolvedReferences = references.map(reference => resolveUiAssetReference(reference, "packaged UI index"));
    for (const relative of resolvedReferences) {
        assertRegularContainedFile(app, relative, "referenced UI asset");
    }

    const manifest = readJsonMetadata(app, UI_MANIFEST, "Vite manifest", MAX_UI_METADATA_BYTES);
    assert.ok(
        manifest && typeof manifest === "object" && !Array.isArray(manifest),
        "packaged Vite manifest must be an object"
    );
    const entries = Object.entries(manifest);
    assert.ok(entries.length > 0, "packaged Vite manifest contains no entries");
    const keys = new Set(entries.map(([key]) => key));
    for (const [key, entry] of entries) {
        assert.ok(
            entry && typeof entry === "object" && !Array.isArray(entry),
            `packaged Vite manifest entry is invalid: ${key}`
        );
        assert.equal(typeof entry.file, "string", `packaged Vite manifest entry has no output file: ${key}`);
        for (const field of ["css", "assets"]) {
            if (entry[field] === undefined) continue;
            assert.ok(
                Array.isArray(entry[field]) && entry[field].every(reference => typeof reference === "string"),
                `packaged Vite manifest ${field} are invalid for entry: ${key}`
            );
        }
        for (const reference of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) {
            assertRegularContainedFile(
                app,
                resolveUiAssetReference(reference, `packaged Vite manifest entry ${key}`),
                "referenced UI asset"
            );
        }
        for (const field of ["imports", "dynamicImports"]) {
            if (entry[field] === undefined) continue;
            assert.ok(
                Array.isArray(entry[field]) && entry[field].every(reference => typeof reference === "string"),
                `packaged Vite manifest ${field} are invalid for entry: ${key}`
            );
            for (const reference of entry[field]) {
                assert.ok(
                    keys.has(reference),
                    `packaged Vite manifest entry ${key} references unknown chunk: ${reference}`
                );
            }
        }
    }

    const entryKeys = entries.filter(([, entry]) => entry?.isEntry === true).map(([key]) => key);
    assert.deepEqual(entryKeys, ["index.html"], "packaged Vite manifest must contain exactly the index.html entry");
    const entry = manifest["index.html"];
    assert.equal(entry.src, "index.html", "packaged Vite index entry must identify index.html as its source");

    // Vite links CSS and preloads from the entire static import graph, not only the entry.
    // Lazy imports remain validated above but must not widen the index's allowed asset set.
    const importedKeys = new Set();
    const pendingImports = [...(entry.imports ?? [])];
    while (pendingImports.length > 0) {
        const key = pendingImports.pop();
        if (importedKeys.has(key)) continue;
        importedKeys.add(key);
        pendingImports.push(...(manifest[key].imports ?? []));
    }
    const entryCss = [...(entry.css ?? []), ...[...importedKeys].flatMap(key => manifest[key].css ?? [])];
    const resolveManifestReference = reference => resolveUiAssetReference(reference, "packaged Vite index entry");
    const resolveHtmlReferences = values =>
        [...new Set(values.map(value => resolveUiAssetReference(value, "packaged UI index")))].sort();
    assert.deepEqual(
        resolveHtmlReferences(scripts),
        [resolveManifestReference(entry.file)],
        "packaged UI scripts do not match the Vite index entry"
    );
    assert.deepEqual(
        resolveHtmlReferences(stylesheets),
        [...new Set(entryCss.map(resolveManifestReference))].sort(),
        "packaged UI stylesheets do not match the Vite index entry"
    );
    assert.deepEqual(
        resolveHtmlReferences(modulePreloads),
        [...new Set([...importedKeys].map(key => resolveManifestReference(manifest[key].file)))].sort(),
        "packaged UI module preloads do not match the Vite index entry imports"
    );
}

function verifyPackagedSqlite(run, app, expectedArchitectures, hostArchitecture, notice) {
    const hostPolicy = {
        arm64: { lipo: "arm64", prebuild: "darwin-arm64.node" }
    }[hostArchitecture];
    if (!hostPolicy || !expectedArchitectures.includes(hostPolicy.lipo)) {
        notice(
            `skipped packaged SQLite runtime probe: host architecture ${hostArchitecture} ` +
                `cannot load package architectures ${expectedArchitectures.join(", ")}`
        );
        return;
    }

    const nativeBindings = ["app", "bbd"].map(tree =>
        assertRegularContainedFile(
            app,
            tree === "app"
                ? `${APP_UNPACKED}/node_modules/better-sqlite3/prebuilds/${hostPolicy.prebuild}`
                : `Contents/Resources/bbd/node_modules/better-sqlite3/prebuilds/${hostPolicy.prebuild}`,
            `${tree} packaged SQLite native binding`
        )
    );
    const environment = {};
    for (const name of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"]) {
        if (typeof process.env[name] === "string") environment[name] = process.env[name];
    }
    const output = runChecked(
        run,
        "packaged SQLite probe failed",
        process.execPath,
        ["-e", SQLITE_PROBE_SOURCE, TRUSTED_BETTER_SQLITE3_MODULE, ...nativeBindings],
        {
            env: environment,
            timeout: SQLITE_PROBE_TIMEOUT_MS,
            maxBuffer: SQLITE_PROBE_MAX_OUTPUT_BYTES,
            killSignal: "SIGKILL"
        }
    );
    let result;
    try {
        result = JSON.parse(String(output));
    } catch (error) {
        throw new Error("packaged SQLite probe returned invalid output", {
            cause: error
        });
    }
    assert.equal(result?.schemaVersion, 1, "packaged SQLite probe schema is invalid");
    assert.ok(Array.isArray(result?.trees), "packaged SQLite probe result must contain dependency trees");
    assert.deepEqual(
        result.trees.map(tree => tree?.name),
        ["app", "bbd"],
        "packaged SQLite probe did not exercise both dependency trees"
    );
    const versions = result.trees.map(tree => tree?.sqliteVersion);
    assert.ok(
        versions.every(version => typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)),
        "packaged SQLite probe returned an invalid SQLite version"
    );
    assert.equal(versions[0], versions[1], "packaged dependency trees loaded different SQLite versions");
}

function verifyPackagedMacNativeAddons(run, app, expectedArchitectures, hostArchitecture, notice) {
    const nativeBindings = PACKAGED_MAC_NATIVE_ADDONS.map(relative =>
        assertRegularContainedFile(app, relative, "packaged macOS native binding")
    );
    for (const [index, nativeBinding] of nativeBindings.entries()) {
        const output = runChecked(
            run,
            `could not inspect Mach-O load commands for ${PACKAGED_MAC_NATIVE_ADDONS[index]}`,
            OTOOL,
            ["-l", nativeBinding]
        );
        assert.ok(
            /(?:^|\n)\s*cmd LC_UUID(?:\n|$)/.test(String(output)),
            `${PACKAGED_MAC_NATIVE_ADDONS[index]} has no LC_UUID load command`
        );
    }

    if (hostArchitecture !== "arm64" || !expectedArchitectures.includes("arm64")) {
        notice(
            `skipped packaged macOS native-addon runtime probe: host architecture ${hostArchitecture} ` +
                `cannot load package architectures ${expectedArchitectures.join(", ")}`
        );
        return;
    }

    const environment = { ELECTRON_RUN_AS_NODE: "1" };
    for (const name of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"]) {
        if (typeof process.env[name] === "string") environment[name] = process.env[name];
    }
    let output;
    try {
        output = runChecked(
            run,
            "packaged macOS native-addon runtime probe failed",
            TRUSTED_ELECTRON_BINARY,
            [
                "-e",
                MAC_NATIVE_ADDON_PROBE_SOURCE,
                ...PACKAGED_MAC_NATIVE_ADDON_MODULES.map(relative => path.join(app, relative))
            ],
            {
                env: environment,
                timeout: MAC_NATIVE_ADDON_PROBE_TIMEOUT_MS,
                maxBuffer: MAC_NATIVE_ADDON_PROBE_MAX_OUTPUT_BYTES,
                killSignal: "SIGKILL"
            }
        );
    } catch (error) {
        // Only a missing binary means a setup step was skipped; any other failure is a real probe failure.
        if (error?.cause?.code === "ENOENT") {
            throw new Error(
                "packaged macOS native-addon runtime probe could not start Electron: its binary is missing from " +
                    "node_modules/electron/dist (npm ci does not download it). Run " +
                    "`node node_modules/electron/install.js` first; in CI this is the " +
                    "'Download the checksum-verified Electron binary' step.",
                { cause: error }
            );
        }
        throw error;
    }
    let result;
    try {
        result = JSON.parse(String(output));
    } catch (error) {
        throw new Error("packaged macOS native-addon runtime probe returned invalid output", {
            cause: error
        });
    }
    assert.equal(result?.schemaVersion, 1, "packaged macOS native-addon probe schema is invalid");
    assert.deepEqual(
        result?.modules,
        ["app-contacts", "app-permissions", "bbd-contacts", "bbd-permissions"].map(name => ({
            name,
            loaded: true
        })),
        "packaged macOS native-addon probe did not load both dependency trees"
    );
}

function verifyElectronFuses(executable) {
    const binary = fs.readFileSync(executable);
    let searchFrom = 0;
    let wireCount = 0;
    while (searchFrom < binary.length) {
        const sentinel = binary.indexOf(ELECTRON_FUSE_SENTINEL, searchFrom);
        if (sentinel < 0) break;
        const wire = sentinel + ELECTRON_FUSE_SENTINEL.length;
        assert.ok(wire + 2 <= binary.length, "packaged Electron fuse wire is truncated");
        const version = binary[wire];
        const length = binary[wire + 1];
        assert.equal(version, ELECTRON_FUSE_VERSION_V1, "packaged Electron fuse version is unsupported");
        const requiredFuseIndices = [
            ...REQUIRED_DISABLED_ELECTRON_FUSES.keys(),
            ...REQUIRED_ENABLED_ELECTRON_FUSES.keys()
        ];
        assert.ok(
            length >= Math.max(...requiredFuseIndices) + 1 && wire + 2 + length <= binary.length,
            "packaged Electron fuse wire is incomplete"
        );
        for (const [index, name] of REQUIRED_DISABLED_ELECTRON_FUSES) {
            assert.equal(
                binary[wire + 2 + index],
                ELECTRON_FUSE_DISABLED,
                `packaged Electron security fuse must be disabled: ${name}`
            );
        }
        for (const [index, name] of REQUIRED_ENABLED_ELECTRON_FUSES) {
            assert.equal(
                binary[wire + 2 + index],
                "1".charCodeAt(0),
                `packaged Electron security fuse must be enabled: ${name}`
            );
        }
        wireCount += 1;
        searchFrom = wire + 2 + length;
    }
    assert.ok(wireCount > 0, "packaged Electron executable contains no fuse wire");
}

function verifyNativeLicenseEvidence(app, nativeManifest) {
    for (const [product, policy] of Object.entries(NATIVE_LICENSE_POLICIES)) {
        const entry = nativeManifest.files.find(candidate => candidate?.product === product);
        assert.ok(entry, `packaged native manifest is missing the ${product} entry`);
        assert.deepEqual(entry.license, policy, `${product} license metadata does not match the reviewed policy`);

        const relative = `Contents/Resources/appResources/${policy.packagedPath}`;
        const absolute = path.join(app, ...relative.split("/"));
        const size = fs.statSync(absolute).size;
        assert.ok(size > 0 && size <= MAX_NATIVE_LICENSE_BYTES, `${product} packaged license has an unsafe size`);
        assert.equal(
            createHash("sha256").update(fs.readFileSync(absolute)).digest("hex"),
            policy.sha256,
            `${product} packaged license SHA-256 does not match the reviewed source`
        );
    }

    for (const [product, policy] of Object.entries(NATIVE_BUNDLED_LICENSE_POLICIES)) {
        const entry = nativeManifest.files.find(candidate => candidate?.product === product);
        assert.ok(entry, `packaged native manifest is missing the ${product} entry`);
        assert.deepEqual(
            entry.bundledLicenses,
            policy,
            `${product} bundled license metadata does not match the reviewed policy`
        );
    }

    for (const [entryIndex, nativeEntry] of nativeManifest.files.entries()) {
        if (nativeEntry?.bundledLicenses === undefined) continue;
        const nativeLabel =
            typeof nativeEntry.product === "string" && nativeEntry.product.length > 0
                ? nativeEntry.product
                : `native manifest entry ${entryIndex}`;
        assert.ok(Array.isArray(nativeEntry.bundledLicenses), `${nativeLabel} bundledLicenses must be an array`);

        for (const [licenseIndex, bundledLicense] of nativeEntry.bundledLicenses.entries()) {
            const description = `${nativeLabel} bundled license ${licenseIndex}`;
            assert.ok(
                bundledLicense && typeof bundledLicense === "object" && !Array.isArray(bundledLicense),
                `${description} metadata must be an object`
            );
            assert.ok(
                typeof bundledLicense.spdx === "string" &&
                    bundledLicense.spdx.length > 0 &&
                    typeof bundledLicense.sourceFile === "string" &&
                    bundledLicense.sourceFile.length > 0 &&
                    typeof bundledLicense.packagedPath === "string" &&
                    bundledLicense.packagedPath.length > 0 &&
                    typeof bundledLicense.sha256 === "string" &&
                    /^[0-9a-f]{64}$/.test(bundledLicense.sha256),
                `${description} must declare spdx, sourceFile, packagedPath, and a lowercase SHA-256`
            );

            const packagedPath = bundledLicense.packagedPath;
            assert.ok(
                !path.posix.isAbsolute(packagedPath) &&
                    path.posix.normalize(packagedPath) === packagedPath &&
                    packagedPath.startsWith("licenses/") &&
                    packagedPath.length > "licenses/".length,
                `${description} must stay inside appResources/licenses`
            );
            const relative = `Contents/Resources/appResources/${packagedPath}`;
            const absolute = assertRegularContainedFile(app, relative, description);
            const licensesRoot = fs.realpathSync(path.join(app, "Contents/Resources/appResources/licenses"));
            assert.ok(
                isContainedPath(licensesRoot, fs.realpathSync(absolute)),
                `${description} resolves outside appResources/licenses`
            );
            const size = fs.statSync(absolute).size;
            assert.ok(size > 0 && size <= MAX_NATIVE_LICENSE_BYTES, `${description} has an unsafe size`);
            assert.equal(
                createHash("sha256").update(fs.readFileSync(absolute)).digest("hex"),
                bundledLicense.sha256,
                `${description} SHA-256 does not match the manifest`
            );
        }
    }

    const notices = readBoundedUtf8(
        app,
        "Contents/Resources/appResources/THIRD_PARTY_NOTICES.txt",
        "third-party notices",
        MAX_THIRD_PARTY_NOTICES_BYTES
    );
    for (const marker of [
        "gator-rcs (same Gator source revision)",
        "License: AGPL-3.0-or-later",
        "Corresponding Source release asset: gator-rcs-corresponding-source.tar.gz",
        "zrok 2.0.4",
        "License: Apache-2.0",
        "https://github.com/openziti/zrok/tree/6ff920390e77bf04b8e64871a049400cc417d871",
        "The verified upstream source and binary archives contain LICENSE and no NOTICE file.",
        "BlueBubblesHelper 0.0.20 (Messages helper)",
        `Exact source checkpoint: ${MESSAGES_HELPER_SOURCE_BUNDLE_PATH}`,
        "CocoaAsyncSocket 7.6.5",
        "License: Public Domain OR BSD-3-Clause"
    ]) {
        assert.ok(notices.includes(marker), `third-party notices are missing required native marker: ${marker}`);
    }
}

function verifyMessagesHelperMachO(run, app) {
    const helper = path.join(app, MESSAGES_HELPER_PACKAGED_PATH);
    const installNameOutput = String(
        runChecked(run, "could not inspect the packaged Messages helper install name", OTOOL, ["-D", helper])
    );
    const installNames = installNameOutput
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.endsWith(":"));
    assert.deepEqual(
        installNames,
        ["@rpath/BlueBubblesHelper.dylib"],
        "packaged Messages helper has the wrong Mach-O install name"
    );

    const buildOutput = String(
        runChecked(run, "could not inspect the packaged Messages helper build version", VTOOL, ["-show-build", helper])
    );
    assert.equal(
        /^\s*minos\s+(\S+)\s*$/m.exec(buildOutput)?.[1],
        "26.0",
        "packaged Messages helper must require macOS 26.0"
    );
}

export function verifyPackagedApp(
    releasesDir,
    {
        run = execFileSync,
        expectedArchitectures,
        hostArchitecture = process.arch,
        notice = console.warn,
        production = false,
        localAppleDevelopment = false,
        expectedTeamId,
        expectedCertificateSha1
    } = {}
) {
    assert.ok(fs.existsSync(releasesDir), `package output directory does not exist: ${releasesDir}`);
    assert.ok(fs.statSync(releasesDir).isDirectory(), `package output path is not a directory: ${releasesDir}`);
    const apps = findAppBundles(releasesDir);
    assert.equal(apps.length, 1, `expected exactly one packaged .app under ${releasesDir}, found ${apps.length}`);

    const app = apps[0];
    const expected = expectedArchitectures ?? inferExpectedArchitectures(app);
    assert.deepEqual(expected, ["arm64"], "Gator package verification accepts only one ARM64 architecture");
    assert.equal(typeof hostArchitecture, "string", "hostArchitecture must be a Node architecture name");
    assert.equal(typeof notice, "function", "notice must be a function");
    assert.equal(typeof production, "boolean", "production must be a boolean");
    assert.equal(typeof localAppleDevelopment, "boolean", "localAppleDevelopment must be a boolean");
    assert.ok(
        !(production && localAppleDevelopment),
        "production and local Apple Development verification cannot be combined"
    );
    if (production) {
        assert.match(expectedTeamId, /^[A-Z0-9]{10}$/, "production verification requires an exact Developer Team ID");
        assert.equal(
            expectedCertificateSha1,
            undefined,
            "--certificate-sha1 is valid only with local Apple Development verification"
        );
    } else if (localAppleDevelopment) {
        assert.match(
            expectedTeamId,
            /^[A-Z0-9]{10}$/,
            "local Apple Development verification requires an exact Team ID"
        );
        assert.match(
            expectedCertificateSha1,
            /^[0-9A-F]{40}$/,
            "local Apple Development verification requires the exact certificate SHA-1 in capital letters"
        );
    } else {
        assert.equal(
            expectedTeamId,
            undefined,
            "--team-id is valid only with production or local Apple Development verification"
        );
        assert.equal(
            expectedCertificateSha1,
            undefined,
            "--certificate-sha1 is valid only with local Apple Development verification"
        );
    }
    // All three signature passes below check the same identity.
    const signatureOptions = {
        requireDeveloperId: production,
        expectedTeamId,
        appleDevelopment: localAppleDevelopment
            ? { teamId: expectedTeamId, certificateSha1: expectedCertificateSha1 }
            : undefined
    };

    // Authenticate the sealed bundle before parsing archive-controlled metadata. The same complete
    // policy is checked again after inspection to detect any concurrent mutation.
    const initialSignaturePolicy = verifySignaturePolicy(run, app, signatureOptions);

    const appKey = path.resolve(app);
    assert.equal(APP_ARCHIVE_VIEWS.has(appKey), false, "packaged app archive inspection is already active");
    const archiveView = prepareAppArchive(app);
    APP_ARCHIVE_VIEWS.set(appKey, archiveView);
    try {
        assert.equal(
            pathEntryExists(path.join(archiveView.extractedRoot, "dist", "ui")),
            false,
            "packaged browser UI must remain outside app.asar for OS-backed file serving"
        );
        const activeArchitectureFiles = expected.flatMap(architecture => ARCHITECTURE_SPECIFIC_FILES[architecture]);
        const activeArchitectureResources = expected.flatMap(
            architecture => ARCHITECTURE_SPECIFIC_RESOURCES[architecture]
        );
        for (const relative of new Set([
            ...REQUIRED_FILES,
            ...activeArchitectureFiles,
            ...activeArchitectureResources
        ])) {
            assertRegularContainedFile(app, relative);
        }

        // The runtime loads JavaScript and native modules throughout these trees. Checking just a few
        // leaf files would still permit an unreviewed symlink elsewhere to escape the signed bundle.
        for (const [relative, description] of [
            ["Contents/Resources/bbd", "daemon application tree"],
            ["Contents/Resources/appResources", "application resources tree"],
            [UI_ROOT, "browser UI tree"]
        ]) {
            assertSafeResourceTree(app, relative, description);
        }
        assert.deepEqual(
            listSafeRegularFiles(path.join(app, "Contents/Resources/bbd"), "daemon application tree").filter(relative =>
                relative.endsWith(".node")
            ),
            EXPECTED_BBD_NATIVE_FILES,
            "packaged daemon native inventory does not match the reviewed ARM64 policy"
        );
        verifyFrameworkSymlinks(app);
        verifyBundleMetadata(app, archiveView.headerHash);

        const appPackage = readJsonMetadata(
            app,
            "Contents/Resources/app/package.json",
            "Electron package metadata",
            MAX_PACKAGE_METADATA_BYTES
        );
        assert.equal(
            appPackage?.name,
            "@bluebubbles/server",
            "packaged Electron application has the wrong package name"
        );
        assert.equal(appPackage?.main, "./dist/main.js", "packaged Electron main entry must be exactly ./dist/main.js");
        verifyPackagedRuntimeEntryGraph(app);

        verifyUiAssets(app);

        for (const relative of EXECUTABLE_FILES) {
            const executable = path.join(app, relative);
            assert.notEqual(fs.statSync(executable).mode & 0o100, 0, `packaged runtime is not executable: ${relative}`);
            assert.doesNotThrow(
                () => fs.accessSync(executable, fs.constants.X_OK),
                `packaged runtime is not executable by the verifier: ${relative}`
            );
        }

        const signaturePolicy = verifySignaturePolicy(run, app, signatureOptions);
        assert.deepEqual(
            signaturePolicy,
            initialSignaturePolicy,
            "packaged signing identity changed during verification"
        );
        verifyElectronFuses(path.join(app, ELECTRON_FRAMEWORK_BINARY));

        // Trust the manifest only after verifying the outer signature that seals it. The afterSign
        // hook refreshes the copied hashes after nested dylibs are signed and before this outer seal.
        const appResources = path.join(app, "Contents/Resources/appResources");
        assert.deepEqual(
            listSafeRegularFiles(path.join(appResources, "private-api"), "Private API helper tree"),
            REQUIRED_PRIVATE_API_FILES,
            "packaged Private API helper inventory must contain only the reviewed Messages dylib"
        );
        const manifestPath = path.join(appResources, "native-binary-manifest.json");
        const nativeManifestSource = readBoundedUtf8(
            app,
            "Contents/Resources/appResources/native-binary-manifest.json",
            "native binary manifest",
            MAX_NATIVE_MANIFEST_BYTES
        );
        let nativeManifest;
        try {
            nativeManifest = JSON.parse(nativeManifestSource);
        } catch (error) {
            throw new Error("packaged native binary manifest is unreadable", {
                cause: error
            });
        }
        const declaredPayloads = Array.isArray(nativeManifest?.files)
            ? nativeManifest.files
                  .map(entry =>
                      typeof entry?.path === "string" && entry.path.startsWith(APP_RESOURCES_PREFIX)
                          ? entry.path.slice(APP_RESOURCES_PREFIX.length)
                          : "<invalid>"
                  )
                  .sort()
            : [];
        assert.deepEqual(
            declaredPayloads,
            [...REQUIRED_NATIVE_PAYLOADS].sort(),
            "packaged native manifest inventory does not match the reviewed payload set"
        );
        verifyNativeLicenseEvidence(app, nativeManifest);
        let verifiedMessagesHelper;
        for (const relative of REQUIRED_NATIVE_PAYLOADS) {
            const binary = path.join(appResources, ...relative.split("/"));
            if (relative === MESSAGES_HELPER_PAYLOAD) {
                const manifestEntry = nativeManifest.files.find(
                    entry => entry?.path === `${APP_RESOURCES_PREFIX}${MESSAGES_HELPER_PAYLOAD}`
                );
                assert.ok(manifestEntry, "packaged Messages helper manifest entry is missing");
                verifiedMessagesHelper = verifyMessagesHelperPackagingEvidence(
                    manifestEntry,
                    app,
                    signaturePolicy,
                    run
                );
                verifyPrivateApiHelper(manifestPath, binary);
            } else {
                verifyNativeBinary(manifestPath, binary);
            }
        }

        for (const relative of UNSUPPORTED_NATIVE_PAYLOADS) {
            assert.equal(
                pathEntryExists(path.join(app, relative)),
                false,
                `packaged app unexpectedly contains an unsupported native payload: ${relative}`
            );
        }

        const inspectArchitectures = (relative, required) => {
            const binary = path.join(app, relative);
            const output = runChecked(run, `could not inspect packaged architecture for ${relative}`, LIPO, [
                "-archs",
                binary
            ]);
            const actual = new Set(String(output).trim().split(/\s+/).filter(Boolean));
            assert.ok(actual.size > 0, `lipo returned no architectures for ${relative}`);
            for (const architecture of required) {
                assert.ok(
                    actual.has(architecture),
                    `${relative} does not contain expected architecture ${architecture}; found ${[...actual].join(
                        ", "
                    )}`
                );
            }
            const requiredSet = new Set(required);
            assert.equal(
                actual.size,
                requiredSet.size,
                `${relative} contains unexpected architecture slices; expected ${[...requiredSet].join(
                    ", "
                )}, found ${[...actual].join(", ")}`
            );
        };

        for (const relative of ARCHITECTURE_FILES) {
            inspectArchitectures(relative, expected);
        }
        for (const architecture of expected) {
            for (const relative of ARCHITECTURE_SPECIFIC_FILES[architecture]) {
                inspectArchitectures(relative, [architecture]);
            }
        }
        for (const [relative, architectures] of Object.entries(REVIEWED_NATIVE_PAYLOAD_ARCHITECTURES)) {
            inspectArchitectures(relative, architectures);
        }
        verifyMessagesHelperMachO(run, app);

        verifyPackagedSqlite(run, app, expected, hostArchitecture, notice);
        verifyPackagedMacNativeAddons(run, app, expected, hostArchitecture, notice);

        if (production) verifyProductionDistribution(run, releasesDir, app, expectedTeamId);

        // All later checks read signed resources. Authenticate the complete bundle one final time
        // so a concurrent replacement after the earlier policy check cannot be returned as a
        // successfully verified package.
        const finalSignaturePolicy = verifySignaturePolicy(run, app, signatureOptions);
        assert.equal(
            finalSignaturePolicy.messagesHelperSha256,
            verifiedMessagesHelper?.sha256,
            "Messages helper changed after its content proof"
        );
        assert.deepEqual(
            finalSignaturePolicy,
            initialSignaturePolicy,
            "packaged signing identity changed before verification completed"
        );
        runChecked(run, "final packaged app seal verification failed", CODESIGN, [
            "--verify",
            "--deep",
            "--strict",
            "--verbose=2",
            app
        ]);

        const finalMessagesHelper = readStableRegularFileSnapshot(app, MESSAGES_HELPER_PACKAGED_PATH, {
            description: "final packaged Messages helper",
            maxBytes: MAX_MESSAGES_HELPER_BYTES
        });
        assert.ok(
            verifiedMessagesHelper && finalMessagesHelper.bytes.equals(verifiedMessagesHelper.bytes),
            "Messages helper changed after its content proof"
        );

        // Packaging re-signs the helper, which changes its digest; 2.0.44 shipped a daemon that listed
        // only the digest from before packaging, so the owner's restored-features switch did nothing.
        // The local Apple Development build is the one deployed (docs/PROD_OPS.md section 0), so it
        // must list its helper. Other builds only get a notice: their helper is signed differently,
        // and a Developer ID signature carries a timestamp, so its digest changes with every build.
        const daemonSource = readBoundedUtf8(app, DAEMON_ENTRY, "daemon entry", MAX_DAEMON_ENTRY_BYTES);
        if (!daemonListsMessagesHelperDigest(daemonSource, finalMessagesHelper.sha256)) {
            if (localAppleDevelopment) {
                assert.fail(
                    `the packaged daemon does not list the packaged Messages helper digest ${finalMessagesHelper.sha256}, ` +
                        "so every restored iMessage feature would stay off. The checks above proved the helper's code " +
                        "is the reviewed build, so add this digest to FP006_MESSAGES_HELPER_SHA256S in " +
                        "packages/bbd/src/private-api/IMessageRestoredFeatures.ts and build again"
                );
            }
            notice(
                "restored iMessage features would stay off in this build: the packaged daemon does not list its " +
                    `Messages helper digest ${finalMessagesHelper.sha256} (only the local Apple Development build, ` +
                    "the one deployed, is refused for this)"
            );
        }

        return app;
    } finally {
        APP_ARCHIVE_VIEWS.delete(appKey);
        fs.rmSync(archiveView.temporaryRoot, { recursive: true, force: true });
    }
}

const VERIFIER_USAGE = [
    "usage: verify-packaged-app [releases-dir]",
    "       verify-packaged-app [releases-dir] --production --team-id TEAMID",
    "       verify-packaged-app [releases-dir] --local-apple-development --team-id TEAMID --certificate-sha1 SHA1"
].join("\n");

/**
 * Reads the command line. Exactly three shapes are accepted, and anything else is refused here,
 * before any external command runs:
 *   [releases-dir]                                          ad-hoc (or Developer ID) build
 *   [releases-dir] --production --team-id T                 Developer ID release
 *   [releases-dir] --local-apple-development --team-id T --certificate-sha1 S
 * T is a 10-character Team ID and S the certificate's SHA-1, both in capital letters.
 */
export function parseVerifierArguments(argv) {
    const refuse = problem => assert.fail(`${problem}\n${VERIFIER_USAGE}`);
    const modes = new Set();
    const values = new Map();
    const directories = [];
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === "--production" || argument === "--local-apple-development") {
            if (modes.has(argument)) refuse(`${argument} was given more than once`);
            modes.add(argument);
        } else if (argument === "--team-id" || argument === "--certificate-sha1") {
            if (values.has(argument)) refuse(`${argument} was given more than once`);
            const value = argv[index + 1];
            // An empty or unset shell variable arrives as "" or not at all.
            if (!value || value.startsWith("--")) refuse(`${argument} needs a value`);
            values.set(argument, value);
            index += 1;
        } else if (argument.startsWith("--")) {
            refuse(`unknown option ${argument}`);
        } else {
            directories.push(argument);
        }
    }

    const production = modes.has("--production");
    const localAppleDevelopment = modes.has("--local-apple-development");
    const expectedTeamId = values.get("--team-id");
    const expectedCertificateSha1 = values.get("--certificate-sha1");
    if (directories.length > 1) refuse("only one releases directory can be given");
    if (production && localAppleDevelopment) refuse("--production and --local-apple-development cannot be combined");
    if (production || localAppleDevelopment) {
        if (!/^[A-Z0-9]{10}$/.test(expectedTeamId ?? "")) {
            refuse("--team-id must be the 10-character Team ID in capital letters");
        }
    } else if (expectedTeamId !== undefined) {
        refuse("--team-id is valid only with --production or --local-apple-development");
    }
    if (localAppleDevelopment) {
        if (!/^[0-9A-F]{40}$/.test(expectedCertificateSha1 ?? "")) {
            refuse(
                "--certificate-sha1 must be the certificate's 40-character SHA-1 in capital letters, with no spaces"
            );
        }
    } else if (expectedCertificateSha1 !== undefined) {
        refuse("--certificate-sha1 is valid only with --local-apple-development");
    }
    return {
        releasesDir: directories[0] ?? "packages/server/releases",
        production,
        localAppleDevelopment,
        expectedTeamId,
        expectedCertificateSha1
    };
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
    const { releasesDir, ...options } = parseVerifierArguments(process.argv.slice(2));
    const app = verifyPackagedApp(path.resolve(releasesDir), options);
    console.log(`verified packaged app: ${app}`);
}

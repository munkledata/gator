const path = require("path");
const { signAsync } = require("@electron/osx-sign");
const {
    MAX_MESSAGES_HELPER_BYTES,
    proveMessagesHelperContentEquivalent,
    readStableRegularFileSnapshot
} = require("./messages-helper-signing-proof");

const SIGNING_PROFILE_ENV = "GATOR_SIGNING_PROFILE";
const SIGNING_PROFILES = Object.freeze({
    localCompatible: "local-compatible",
    developerId: "developer-id"
});

const ENTITLEMENT_FILES = Object.freeze({
    appAndUtility: path.join(__dirname, "entitlements.mac.plist"),
    localAppAndUtility: path.join(__dirname, "entitlements.mac.local.plist"),
    jit: path.join(__dirname, "entitlements.mac.jit.plist"),
    none: path.join(__dirname, "entitlements.mac.none.plist")
});

const APP_AND_UTILITY_PATHS = new Set([
    "",
    "Contents/MacOS/Gator",
    "Contents/Frameworks/Gator Helper.app",
    "Contents/Frameworks/Gator Helper.app/Contents/MacOS/Gator Helper"
]);
const JIT_HELPER_PATHS = new Set([
    "Contents/Frameworks/Gator Helper (Renderer).app",
    "Contents/Frameworks/Gator Helper (Renderer).app/Contents/MacOS/Gator Helper (Renderer)",
    "Contents/Frameworks/Gator Helper (GPU).app",
    "Contents/Frameworks/Gator Helper (GPU).app/Contents/MacOS/Gator Helper (GPU)"
]);
const MESSAGES_HELPER_PACKAGED_PATH = "Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_MANIFEST_PATH = "packages/server/appResources/private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_SOURCE_SIZE = 601_520;
const MESSAGES_HELPER_SOURCE_SHA256 = "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3";
const MESSAGES_HELPER_TRANSFORM_KINDS = ["developer-id-resign-v1", "local-adhoc-resign-v1"];
const NATIVE_MANIFEST_PATH = "Contents/Resources/appResources/native-binary-manifest.json";
const MAX_NATIVE_MANIFEST_BYTES = 1024 * 1024;

const normalizedRelativePath = (appPath, filePath) =>
    path.relative(path.resolve(appPath), path.resolve(filePath)).split(path.sep).join("/");

function resolveSigningProfile(env = process.env) {
    const profile = env[SIGNING_PROFILE_ENV]?.trim() || SIGNING_PROFILES.localCompatible;
    if (!Object.values(SIGNING_PROFILES).includes(profile)) {
        throw new Error(`${SIGNING_PROFILE_ENV} must be local-compatible or developer-id`);
    }
    return profile;
}

/** Assign privileges only to exact reviewed bundles/executables; unknown nested code gets none. */
function entitlementsForFile(appPath, filePath, profile = SIGNING_PROFILES.localCompatible) {
    const relative = normalizedRelativePath(appPath, filePath);
    if (APP_AND_UTILITY_PATHS.has(relative)) {
        return profile === SIGNING_PROFILES.developerId
            ? ENTITLEMENT_FILES.appAndUtility
            : ENTITLEMENT_FILES.localAppAndUtility;
    }
    if (JIT_HELPER_PATHS.has(relative)) return ENTITLEMENT_FILES.jit;
    return ENTITLEMENT_FILES.none;
}

/** Sign the admitted local helper while retaining ignore rules for every other component. */
function ignoreForProfile(appPath, existingIgnore, profile = SIGNING_PROFILES.localCompatible) {
    if (profile !== SIGNING_PROFILES.localCompatible) return existingIgnore;
    const existingRules =
        existingIgnore === undefined ? [] : Array.isArray(existingIgnore) ? [...existingIgnore] : [existingIgnore];
    // @electron/osx-sign 2.0.1 normalizes a single rule but drops an array in validateOptsIgnore.
    // Collapse rules into one predicate; the admitted helper must receive its local signature.
    return filePath =>
        normalizedRelativePath(appPath, filePath) !== MESSAGES_HELPER_PACKAGED_PATH &&
        existingRules.some(rule => (typeof rule === "function" ? rule(filePath) : filePath.match(rule) !== null));
}

/** Refuse to sign anything except the exact reviewed Apple-Development helper input. */
function assertReviewedMessagesHelperInput(appPath) {
    const appRoot = path.resolve(appPath);
    const helper = readStableRegularFileSnapshot(appRoot, MESSAGES_HELPER_PACKAGED_PATH, {
        description: "pre-sign Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    const manifestSnapshot = readStableRegularFileSnapshot(appRoot, NATIVE_MANIFEST_PATH, {
        description: "pre-sign native binary manifest",
        maxBytes: MAX_NATIVE_MANIFEST_BYTES
    });
    const manifest = JSON.parse(manifestSnapshot.bytes.toString("utf8"));
    const entries = Array.isArray(manifest?.files)
        ? manifest.files.filter(entry => entry?.path === MESSAGES_HELPER_MANIFEST_PATH)
        : [];
    const entry = entries[0];
    const allowedTransforms = entry?.packagingPolicy?.allowedTransforms;
    if (
        entries.length !== 1 ||
        helper.size !== MESSAGES_HELPER_SOURCE_SIZE ||
        helper.sha256 !== MESSAGES_HELPER_SOURCE_SHA256 ||
        entry.size !== MESSAGES_HELPER_SOURCE_SIZE ||
        entry.sha256 !== MESSAGES_HELPER_SOURCE_SHA256 ||
        entry.provenance?.sourceBinarySize !== MESSAGES_HELPER_SOURCE_SIZE ||
        entry.provenance?.sourceBinarySha256 !== MESSAGES_HELPER_SOURCE_SHA256 ||
        !Array.isArray(allowedTransforms) ||
        allowedTransforms.length !== MESSAGES_HELPER_TRANSFORM_KINDS.length ||
        allowedTransforms.some((kind, index) => kind !== MESSAGES_HELPER_TRANSFORM_KINDS[index]) ||
        entry.packagingTransform !== undefined
    ) {
        throw new Error("signing refused an unreviewed Messages helper input");
    }
    return helper;
}

/**
 * Preserve electron-builder's signing identity/options while replacing its one-size inherited plist.
 * Electron Builder owns argument two (MacPackager); tests may inject dependencies only in argument three.
 */
async function sign(
    configuration,
    _macPackager,
    { env = process.env, signApp = signAsync, proveContentEquivalent = proveMessagesHelperContentEquivalent, run } = {}
) {
    const profile = resolveSigningProfile(env);
    if (profile === SIGNING_PROFILES.developerId && (!configuration.identity || configuration.identity === "-")) {
        throw new Error("developer-id signing profile requires a certificate identity");
    }
    if (profile === SIGNING_PROFILES.localCompatible && configuration.identity !== "-") {
        throw new Error("local-compatible signing profile requires an explicit ad-hoc identity");
    }
    const reviewedHelper = assertReviewedMessagesHelperInput(configuration.app);
    const builderOptionsForFile = configuration.optionsForFile;
    await signApp({
        ...configuration,
        ...(profile === SIGNING_PROFILES.localCompatible
            ? { ignore: ignoreForProfile(configuration.app, configuration.ignore, profile) }
            : {}),
        optionsForFile(filePath) {
            return {
                ...(builderOptionsForFile ? builderOptionsForFile(filePath) : {}),
                entitlements: entitlementsForFile(configuration.app, filePath, profile),
                ...(normalizedRelativePath(configuration.app, filePath) === MESSAGES_HELPER_PACKAGED_PATH
                    ? {
                          hardenedRuntime: true,
                          signatureFlags: "runtime",
                          requirements: undefined,
                          additionalArguments: ["--identifier", "BlueBubblesHelper"],
                          ...(profile === SIGNING_PROFILES.localCompatible ? { timestamp: "none" } : {})
                      }
                    : {})
            };
        }
    });
    const finalHelper = readStableRegularFileSnapshot(path.resolve(configuration.app), MESSAGES_HELPER_PACKAGED_PATH, {
        description: "post-sign Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    proveContentEquivalent(reviewedHelper.bytes, finalHelper.bytes, { run, env });
}

module.exports = sign;
module.exports.sign = sign;
module.exports.entitlementsForFile = entitlementsForFile;
module.exports.ignoreForProfile = ignoreForProfile;
module.exports.assertReviewedMessagesHelperInput = assertReviewedMessagesHelperInput;
module.exports.resolveSigningProfile = resolveSigningProfile;
module.exports.ENTITLEMENT_FILES = ENTITLEMENT_FILES;
module.exports.SIGNING_PROFILES = SIGNING_PROFILES;

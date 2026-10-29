const path = require("path");
const { setTimeout: delay } = require("timers/promises");
const { signAsync } = require("@electron/osx-sign");
const {
    MAX_MESSAGES_HELPER_BYTES,
    proveMessagesHelperContentEquivalent,
    readStableRegularFileSnapshot,
    signMessagesHelperAdhoc
} = require("./messages-helper-signing-proof");

const SIGNING_PROFILE_ENV = "GATOR_SIGNING_PROFILE";
const SIGNING_PROFILES = Object.freeze({
    localCompatible: "local-compatible",
    localAppleDevelopment: "local-apple-development",
    developerId: "developer-id"
});
// local-apple-development asks Apple's timestamp service once per signed file, and that service
// sometimes fails for a moment. For that profile only, a timestamp-service failure signs the whole
// app again: at most 3 attempts in all, 5 s apart.
const TIMESTAMP_ATTEMPTS = 3;
const TIMESTAMP_RETRY_DELAY_MS = 5000;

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
const MESSAGES_HELPER_SOURCE_SIZE = 658_480;
const MESSAGES_HELPER_SOURCE_SHA256 = "7e098b21646bab9888bb0ee6264661e18cd1cd3785ab6ea7eb1c8c04ddd02938";
const MESSAGES_HELPER_TRANSFORM_KINDS = ["developer-id-resign-v1", "local-adhoc-resign-v1"];
const NATIVE_MANIFEST_PATH = "Contents/Resources/appResources/native-binary-manifest.json";
const MAX_NATIVE_MANIFEST_BYTES = 1024 * 1024;

const normalizedRelativePath = (appPath, filePath) =>
    path.relative(path.resolve(appPath), path.resolve(filePath)).split(path.sep).join("/");

function resolveSigningProfile(env = process.env) {
    const profile = env[SIGNING_PROFILE_ENV]?.trim() || SIGNING_PROFILES.localCompatible;
    if (!Object.values(SIGNING_PROFILES).includes(profile)) {
        throw new Error(`${SIGNING_PROFILE_ENV} must be local-compatible, local-apple-development or developer-id`);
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

/**
 * Keep the builder's ignore rules for every other component, and decide what osx-sign does with
 * the admitted Messages helper:
 * - local-compatible: osx-sign gives the helper its local ad-hoc signature, so it is never skipped;
 * - local-apple-development: the helper is already signed ad-hoc before osx-sign runs, so osx-sign
 *   must skip it rather than sign it with the certificate;
 * - developer-id: the builder's rules pass through unchanged.
 */
function ignoreForProfile(appPath, existingIgnore, profile = SIGNING_PROFILES.localCompatible) {
    if (profile !== SIGNING_PROFILES.localCompatible && profile !== SIGNING_PROFILES.localAppleDevelopment) {
        return existingIgnore;
    }
    const existingRules =
        existingIgnore === undefined ? [] : Array.isArray(existingIgnore) ? [...existingIgnore] : [existingIgnore];
    const isMessagesHelper = filePath => normalizedRelativePath(appPath, filePath) === MESSAGES_HELPER_PACKAGED_PATH;
    const matchesExistingRule = filePath =>
        existingRules.some(rule => (typeof rule === "function" ? rule(filePath) : filePath.match(rule) !== null));
    // @electron/osx-sign 1.3.3 normalizes a single rule but drops an array in validateOptsIgnore,
    // so the rules are collapsed into one predicate.
    if (profile === SIGNING_PROFILES.localAppleDevelopment) {
        return filePath => isMessagesHelper(filePath) || matchesExistingRule(filePath);
    }
    return filePath => !isMessagesHelper(filePath) && matchesExistingRule(filePath);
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

// Node's error text begins with the failing codesign command line, which itself contains
// "--timestamp". So match codesign's own message ("The timestamp service is not available.").
function isTimestampServiceFailure(error) {
    return /timestamp service/i.test(`${error?.message ?? ""}\n${error?.stderr ?? ""}`);
}

/**
 * Preserve electron-builder's signing identity/options while replacing its one-size inherited plist.
 * Under local-apple-development the Messages helper is signed ad-hoc first and osx-sign skips it,
 * and only a failure of Apple's timestamp service makes osx-sign sign the app again.
 * Electron Builder owns argument two (MacPackager); tests may inject dependencies only in argument three.
 */
async function sign(
    configuration,
    _macPackager,
    {
        env = process.env,
        signApp = signAsync,
        proveContentEquivalent = proveMessagesHelperContentEquivalent,
        run,
        wait = delay,
        log = console.log
    } = {}
) {
    const profile = resolveSigningProfile(env);
    if (profile === SIGNING_PROFILES.developerId && (!configuration.identity || configuration.identity === "-")) {
        throw new Error("developer-id signing profile requires a certificate identity");
    }
    if (profile === SIGNING_PROFILES.localCompatible && configuration.identity !== "-") {
        throw new Error("local-compatible signing profile requires an explicit ad-hoc identity");
    }
    if (profile === SIGNING_PROFILES.localAppleDevelopment) {
        if (!/^[0-9A-F]{40}$/.test(configuration.identity ?? "") || configuration.identity !== env.GATOR_SIGN_ID) {
            throw new Error(
                "local-apple-development signing profile requires the exact GATOR_SIGN_ID certificate SHA-1"
            );
        }
        if (configuration.keychain) {
            throw new Error("local-apple-development signing profile must not use a separate keychain");
        }
    }
    const reviewedHelper = assertReviewedMessagesHelperInput(configuration.app);
    if (profile === SIGNING_PROFILES.localAppleDevelopment) {
        // Keep the helper in the exact ad-hoc form that production already runs. Its reviewed bytes
        // were captured just above, so the content proof at the end still compares them with the
        // final bytes.
        const packagedHelper = path.join(path.resolve(configuration.app), MESSAGES_HELPER_PACKAGED_PATH);
        signMessagesHelperAdhoc(packagedHelper, { run, env });
    }
    const builderOptionsForFile = configuration.optionsForFile;
    const options = {
        ...configuration,
        ...(profile === SIGNING_PROFILES.localCompatible || profile === SIGNING_PROFILES.localAppleDevelopment
            ? { ignore: ignoreForProfile(configuration.app, configuration.ignore, profile) }
            : {}),
        // Never copy a stray *.provisionprofile file from the build folder into the app.
        preEmbedProvisioningProfile: false,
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
    };
    const attempts = profile === SIGNING_PROFILES.localAppleDevelopment ? TIMESTAMP_ATTEMPTS : 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            await signApp(options);
            break;
        } catch (error) {
            if (attempt === attempts || !isTimestampServiceFailure(error)) throw error;
            log(
                `  • [sign-scoped-entitlements] Apple's timestamp service failed (attempt ${attempt} of ${attempts}); signing again in 5 s`
            );
            await wait(TIMESTAMP_RETRY_DELAY_MS);
        }
    }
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

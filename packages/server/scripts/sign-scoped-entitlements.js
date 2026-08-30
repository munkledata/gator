const path = require("path");
const { signAsync } = require("@electron/osx-sign");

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

/** Preserve electron-builder's signing identity/options while replacing its one-size inherited plist. */
async function sign(configuration) {
    const profile = resolveSigningProfile();
    if (
        profile === SIGNING_PROFILES.developerId &&
        (!configuration.identity || configuration.identity === "-")
    ) {
        throw new Error("developer-id signing profile requires a certificate identity");
    }
    const builderOptionsForFile = configuration.optionsForFile;
    await signAsync({
        ...configuration,
        optionsForFile(filePath) {
            return {
                ...(builderOptionsForFile ? builderOptionsForFile(filePath) : {}),
                entitlements: entitlementsForFile(configuration.app, filePath, profile)
            };
        }
    });
}

module.exports = sign;
module.exports.sign = sign;
module.exports.entitlementsForFile = entitlementsForFile;
module.exports.resolveSigningProfile = resolveSigningProfile;
module.exports.ENTITLEMENT_FILES = ENTITLEMENT_FILES;
module.exports.SIGNING_PROFILES = SIGNING_PROFILES;

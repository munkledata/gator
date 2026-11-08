// electron-builder `afterSign` hook — finalizes and verifies the packaged .app.
//
// Electron Builder resolves the identity through this module and performs the full inside-out
// signature with the configured hardened runtime and entitlements. Local verification defaults to
// an explicit ad-hoc identity. The local-apple-development profile signs with the Apple Development
// certificate whose exact SHA-1 is in GATOR_SIGN_ID, and keeps the Messages helper ad-hoc. A
// production workflow must supply GATOR_SIGN_ID from its protected, temporary keychain and select
// the developer-id signing profile. Repository code never discovers, unlocks, or retains a
// machine-local signing identity.

const { execFileSync, spawnSync } = require("child_process");
const { createHash, randomBytes } = require("crypto");
const os = require("os");
const path = require("path");
const fs = require("fs");
const { isDeepStrictEqual } = require("util");
const { notarize } = require("@electron/notarize");
const { minimalChildProcessEnv } = require("./child-process-env");
const {
    MAX_MESSAGES_HELPER_BYTES,
    assertMessagesHelperContentProof,
    proveMessagesHelperContentEquivalent,
    readStableRegularFileSnapshot,
    withPrivateMessagesHelperCopy
} = require("./messages-helper-signing-proof");

// No identity discovery is allowed here. A build stays ad-hoc unless GATOR_SIGN_ID deliberately
// names one exact certificate fingerprint, and the build config then requires the
// local-apple-development or developer-id profile.
function resolveSignId({ env = process.env } = {}) {
    const explicit = env.GATOR_SIGN_ID?.trim();
    if (!explicit) return "-";
    if (/[\0\r\n]/.test(explicit)) throw new Error("GATOR_SIGN_ID contains an invalid character");
    return explicit;
}

exports.resolveSignId = resolveSignId;

const MANIFEST_PREFIX = "packages/server/appResources/";
const MESSAGES_HELPER_MANIFEST_PATH = `${MANIFEST_PREFIX}private-api/macos11/BlueBubblesHelper.dylib`;
const MESSAGES_HELPER_PACKAGED_PATH = "Contents/Resources/appResources/private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_APP_RESOURCES_PATH = "private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_SOURCE_PATH = "appResources/private-api/macos11/BlueBubblesHelper.dylib";
const MESSAGES_HELPER_SOURCE_SHA256 = "1377ed65360b52fa2d7c026848a2f593f69c5a18e08da439181d7ec6edc0cf78";
const MESSAGES_HELPER_SOURCE_SIZE = 676_752;
const MESSAGES_HELPER_TRANSFORM_KIND = "developer-id-resign-v1";
const LOCAL_MESSAGES_HELPER_TRANSFORM_KIND = "local-adhoc-resign-v1";
const MAX_NATIVE_MANIFEST_BYTES = 1024 * 1024;
const MAX_SIGNING_CERTIFICATE_BYTES = 1024 * 1024;
// The Apple Developer team of Gator's Apple Development certificate. A local-apple-development
// build must be signed by it. A team ID does not change when the certificate is renewed, and this
// one is already public in src/nativeBinaryPolicy.ts.
const APPLE_DEVELOPMENT_TEAM_ID = "L7FS2LN3TW";
// electron-builder skips signing without an error when it cannot find the GATOR_SIGN_ID identity.
// This hint follows codesign's own message, or stands alone when the app is unsigned or ad-hoc.
const LOCAL_APPLE_DEVELOPMENT_SIGNING_HINT =
    "local-apple-development: if `codesign -dvv` on this app shows no `Authority=Apple Development` line, " +
    "electron-builder did not find GATOR_SIGN_ID. In Terminal on this Mac's own screen, run " +
    "`security find-identity -p codesigning` and look for that exact SHA-1 in capitals.";

function sha256(file) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sha1(bytes) {
    return createHash("sha1").update(bytes).digest("hex").toUpperCase();
}

function entitlementsAreEmpty(source) {
    const trimmed = source.trim();
    if (trimmed.length === 0) return true;
    return !/<key(?:\s|>)/u.test(trimmed) && (/<dict\s*\/>/u.test(trimmed) || /<dict>\s*<\/dict>/u.test(trimmed));
}

/** Refresh the COPY inside the app after Electron Builder finalizes native signatures. */
function refreshNativeBinaryManifest(appResourcesDir, { messagesHelperTransform } = {}) {
    const manifestPath = path.join(appResourcesDir, "native-binary-manifest.json");
    const manifestSnapshot = readStableRegularFileSnapshot(appResourcesDir, "native-binary-manifest.json", {
        description: "packaged native binary manifest",
        maxBytes: MAX_NATIVE_MANIFEST_BYTES
    });
    const manifest = JSON.parse(manifestSnapshot.bytes.toString("utf8"));
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || manifest.files.length === 0) {
        throw new Error("native binary manifest is missing or invalid");
    }
    const seen = new Set();
    for (const entry of manifest.files) {
        if (
            typeof entry.path !== "string" ||
            !entry.path.startsWith(MANIFEST_PREFIX) ||
            path.posix.normalize(entry.path) !== entry.path ||
            seen.has(entry.path)
        ) {
            throw new Error("native binary manifest contains an unsafe or duplicate path");
        }
        if (
            ["same-commit-source", "same-commit-swift-source"].includes(entry.provenance?.status) &&
            !/^[0-9a-f]{64}$/.test(entry.provenance.sourceBinarySha256 ?? "")
        ) {
            throw new Error("same-commit native provenance is missing its pre-sign binary hash");
        }
        seen.add(entry.path);
        const relative = entry.path.slice(MANIFEST_PREFIX.length);
        const payload = path.resolve(appResourcesDir, ...relative.split("/"));
        const root = `${path.resolve(appResourcesDir)}${path.sep}`;
        if (!payload.startsWith(root)) throw new Error("native binary manifest path escaped appResources");
        if (entry.path === MESSAGES_HELPER_MANIFEST_PATH) {
            const helper = readStableRegularFileSnapshot(appResourcesDir, MESSAGES_HELPER_APP_RESOURCES_PATH, {
                description: "packaged Messages helper",
                maxBytes: MAX_MESSAGES_HELPER_BYTES
            });
            entry.size = helper.size;
            entry.sha256 = helper.sha256;
            if (messagesHelperTransform === undefined) {
                if (entry.packagingTransform !== undefined) {
                    throw new Error("local packaging cannot retain a Messages helper signing transform");
                }
            } else {
                if (entry.packagingTransform !== undefined) {
                    throw new Error("Messages helper signing transform was present before afterSign");
                }
                if (
                    ![MESSAGES_HELPER_TRANSFORM_KIND, LOCAL_MESSAGES_HELPER_TRANSFORM_KIND].includes(
                        messagesHelperTransform.kind
                    ) ||
                    messagesHelperTransform.sourceBinarySize !== MESSAGES_HELPER_SOURCE_SIZE ||
                    messagesHelperTransform.sourceBinarySha256 !== MESSAGES_HELPER_SOURCE_SHA256 ||
                    messagesHelperTransform.finalBinarySize !== entry.size ||
                    messagesHelperTransform.finalBinarySha256 !== entry.sha256
                ) {
                    throw new Error("Messages helper signing transform does not match the final payload");
                }
                assertMessagesHelperContentProof(messagesHelperTransform.contentProof);
                entry.packagingTransform = structuredClone(messagesHelperTransform);
            }
        } else {
            const stat = fs.lstatSync(payload);
            if (!stat.isFile() || stat.isSymbolicLink()) {
                throw new Error(`native payload is not a regular file: ${relative}`);
            }
            entry.size = stat.size;
            entry.sha256 = sha256(payload);
        }
    }
    if (messagesHelperTransform !== undefined && !seen.has(MESSAGES_HELPER_MANIFEST_PATH)) {
        throw new Error("package is missing the reviewed Messages helper manifest entry");
    }
    const contents = `${JSON.stringify(manifest, null, 2)}\n`;
    let temporary;
    let descriptor;
    try {
        for (let attempt = 0; attempt < 8; attempt += 1) {
            temporary = `${manifestPath}.tmp-${process.pid}-${randomBytes(16).toString("hex")}`;
            try {
                descriptor = fs.openSync(temporary, "wx", 0o644);
                break;
            } catch (error) {
                if (error?.code !== "EEXIST" || attempt === 7) throw error;
            }
        }
        if (descriptor === undefined || temporary === undefined) {
            throw new Error("could not create a private native manifest replacement");
        }
        fs.writeFileSync(descriptor, contents);
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;
        fs.renameSync(temporary, manifestPath);
        temporary = undefined;
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        if (temporary !== undefined) {
            try {
                fs.unlinkSync(temporary);
            } catch (error) {
                if (error?.code !== "ENOENT") throw error;
            }
        }
    }
    return manifest.files.length;
}

exports.refreshNativeBinaryManifest = refreshNativeBinaryManifest;

function codesign(args, { env = process.env, run = execFileSync } = {}) {
    run("codesign", args, { stdio: "inherit", env: minimalChildProcessEnv(env) });
}

exports.codesign = codesign;

function inspectCodeSignature(appPath, { env = process.env, inspect = spawnSync } = {}) {
    const certificateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gator-codesign-inspect-"));
    const certificatePrefix = path.join(certificateDir, "certificate-");
    try {
        const childEnv = minimalChildProcessEnv(env);
        const verification = inspect("codesign", ["--verify", "--deep", "--strict", appPath], {
            encoding: "utf8",
            env: childEnv
        });
        if (verification.error) throw verification.error;
        if (verification.status !== 0) {
            const output = `${verification.stdout ?? ""}\n${verification.stderr ?? ""}`;
            if (/code object is not signed at all/i.test(output)) return null;
            const reason =
                (verification.stderr ?? "").trim().split("\n").filter(Boolean).at(-1) || "unknown codesign error";
            throw new Error(`the existing app signature is invalid: ${reason}`);
        }

        const result = inspect(
            "codesign",
            [
                "--display",
                "--verbose=4",
                "--xml",
                "--entitlements",
                "-",
                `--extract-certificates=${certificatePrefix}`,
                appPath
            ],
            {
                encoding: "utf8",
                env: childEnv
            }
        );
        if (result.error) throw result.error;

        const stdout = result.stdout ?? "";
        const stderr = result.stderr ?? "";
        const details = `${stdout}\n${stderr}`;
        if (result.status !== 0) {
            if (/code object is not signed at all/i.test(details)) return null;
            const reason = stderr.trim().split("\n").filter(Boolean).at(-1) || "unknown codesign error";
            throw new Error(`could not inspect the existing app signature: ${reason}`);
        }

        let identity;
        if (/^Signature=adhoc$/m.test(details)) {
            if (/^Authority=/m.test(details) || fs.readdirSync(certificateDir).length !== 0) {
                throw new Error("ad-hoc signature unexpectedly contains certificate evidence");
            }
            identity = "-";
        } else {
            // Use the leaf certificate fingerprint, not its display name. Names are not unique,
            // while this selects exactly the identity Electron Builder used for the app.
            const certificate = readStableRegularFileSnapshot(certificateDir, "certificate-0", {
                description: "extracted signing certificate",
                maxBytes: MAX_SIGNING_CERTIFICATE_BYTES
            });
            identity = sha1(certificate.bytes);
        }

        const identifier = details.match(/^Identifier=(.+)$/m)?.[1]?.trim();
        const flags = details.match(/^CodeDirectory\b.*\bflags=([^\s]+).*$/m)?.[1]?.trim();
        if (!identifier || !flags) {
            throw new Error("the existing app signature metadata is incomplete");
        }
        if (/linker-signed/i.test(flags)) {
            // codesign explicitly ignores --preserve-metadata for linker-signed code. Accepting an
            // Electron placeholder here would silently discard the hardening and entitlements.
            throw new Error("Electron Builder left a linker-signed placeholder instead of a final app signature");
        }

        // Query requirements separately: combining `--requirements -` with `--entitlements -`
        // prepends requirement prose to stdout and would corrupt the entitlement fingerprint.
        const requirementResult = inspect("codesign", ["--display", "--requirements", "-", appPath], {
            encoding: "utf8",
            env: childEnv
        });
        if (requirementResult.error) throw requirementResult.error;
        if (requirementResult.status !== 0) {
            throw new Error("could not inspect the existing app designated requirement");
        }
        const requirementDetails = `${requirementResult.stdout ?? ""}\n${requirementResult.stderr ?? ""}`;
        const designatedRequirement = requirementDetails.match(/^#?\s*designated => (.+)$/m)?.[1]?.trim();
        const canonicalRequirements = (requirementResult.stdout ?? "").trim();

        // `codesign` omits the internal-requirement count whenever entitlement XML is requested,
        // so obtain the count with a metadata-only display call.
        const requirementCountResult = inspect("codesign", ["--display", "--verbose=5", appPath], {
            encoding: "utf8",
            env: childEnv
        });
        if (requirementCountResult.error) throw requirementCountResult.error;
        if (requirementCountResult.status !== 0) {
            throw new Error("could not inspect the existing app internal requirements");
        }
        const requirementCountDetails = `${requirementCountResult.stdout ?? ""}\n${requirementCountResult.stderr ?? ""}`;
        const internalRequirementsText = requirementCountDetails.match(/^Internal requirements count=(\d+)\b/m)?.[1];
        if (!designatedRequirement || !canonicalRequirements || internalRequirementsText === undefined) {
            throw new Error("the existing app signature requirements are incomplete");
        }

        const authority = details.match(/^Authority=(.+)$/m)?.[1]?.trim() ?? null;
        const signatureKind =
            identity === "-"
                ? "adhoc"
                : authority?.startsWith("Developer ID Application:")
                  ? "developer-id"
                  : authority?.startsWith("Apple Development:")
                    ? "apple-development"
                    : "certificate";
        const timestamp = details.match(/^Timestamp=(.*)$/m)?.[1]?.trim();
        const timestampSentinel = timestamp?.toLowerCase();

        return {
            identity,
            identifier,
            signatureKind,
            teamIdentifier: details.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim() ?? null,
            flags,
            hardenedRuntime: /(?:^|[,(])runtime(?:[,)]|$)/u.test(flags),
            runtimeVersion: details.match(/^Runtime Version=(.+)$/m)?.[1]?.trim() ?? null,
            entitlementsEmpty: entitlementsAreEmpty(stdout),
            entitlementsSha256: createHash("sha256").update(stdout).digest("hex"),
            requirementsSha256: createHash("sha256").update(canonicalRequirements).digest("hex"),
            internalRequirementsCount: Number(internalRequirementsText),
            verification: "valid",
            secureTimestamp: Boolean(timestamp && timestampSentinel !== "none" && timestampSentinel !== "not set")
        };
    } finally {
        fs.rmSync(certificateDir, { recursive: true, force: true });
    }
}

exports.inspectCodeSignature = inspectCodeSignature;

const PRESERVED_SIGNATURE_METADATA = ["identifier", "entitlements", "requirements", "flags", "runtime"].join(",");

function assertSignaturePreserved(before, after) {
    if (!after) throw new Error("the resealed app is no longer signed");
    for (const field of [
        "identity",
        "identifier",
        "signatureKind",
        "teamIdentifier",
        "flags",
        "hardenedRuntime",
        "runtimeVersion",
        "entitlementsEmpty",
        "entitlementsSha256",
        "verification",
        "internalRequirementsCount"
    ]) {
        if (after[field] !== before[field]) {
            throw new Error(`resealing changed protected signature metadata: ${field}`);
        }
    }
    // A certificate-derived designated requirement (and any explicit internal requirement) must
    // remain byte-for-byte equivalent. An ad-hoc signature with no internal requirements is the
    // one exception: its default requirement is the CodeDirectory hash, which necessarily changes
    // when this hook refreshes the outer resource seal.
    if (
        (before.identity !== "-" || before.internalRequirementsCount > 0) &&
        after.requirementsSha256 !== before.requirementsSha256
    ) {
        throw new Error("resealing changed protected signature metadata: requirementsSha256");
    }
    if (before.secureTimestamp && !after.secureTimestamp) {
        throw new Error("resealing removed the secure signing timestamp");
    }
}

function buildDeveloperIdMessagesHelperTransform(
    appPath,
    outerSignature,
    { env = process.env, inspectSignature = inspectCodeSignature, run = execFileSync } = {}
) {
    const expectedTeamIdentifier = env.APPLE_TEAM_ID?.trim();
    const expectedCertificateSha1 = env.GATOR_SIGN_ID?.trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(expectedTeamIdentifier ?? "")) {
        throw new Error("production helper sealing requires an exact Apple Developer Team ID");
    }
    if (!/^[0-9A-F]{40}$/.test(expectedCertificateSha1 ?? "")) {
        throw new Error("production helper sealing requires an exact signing certificate SHA-1");
    }
    if (
        outerSignature.signatureKind !== "developer-id" ||
        outerSignature.identifier !== "com.gator.server" ||
        outerSignature.teamIdentifier !== expectedTeamIdentifier ||
        outerSignature.identity !== expectedCertificateSha1 ||
        outerSignature.hardenedRuntime !== true ||
        outerSignature.verification !== "valid" ||
        outerSignature.secureTimestamp !== true
    ) {
        throw new Error("production helper sealing requires the approved Developer-ID outer signature");
    }

    const sourceHelper = readStableRegularFileSnapshot(path.resolve(__dirname, ".."), MESSAGES_HELPER_SOURCE_PATH, {
        description: "tracked source Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    if (sourceHelper.size !== MESSAGES_HELPER_SOURCE_SIZE || sourceHelper.sha256 !== MESSAGES_HELPER_SOURCE_SHA256) {
        throw new Error("production helper sealing requires the hash-pinned tracked source helper");
    }
    const finalHelper = readStableRegularFileSnapshot(path.resolve(appPath), MESSAGES_HELPER_PACKAGED_PATH, {
        description: "final packaged Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    const contentProof = proveMessagesHelperContentEquivalent(sourceHelper.bytes, finalHelper.bytes, { run, env });
    const helperSignature = withPrivateMessagesHelperCopy(finalHelper.bytes, stableHelperPath =>
        inspectSignature(stableHelperPath, { env })
    );
    if (
        !helperSignature ||
        helperSignature.signatureKind !== "developer-id" ||
        helperSignature.identifier !== "BlueBubblesHelper" ||
        helperSignature.teamIdentifier !== expectedTeamIdentifier ||
        helperSignature.identity !== expectedCertificateSha1 ||
        helperSignature.hardenedRuntime !== true ||
        helperSignature.entitlementsEmpty !== true ||
        helperSignature.verification !== "valid" ||
        helperSignature.secureTimestamp !== true
    ) {
        throw new Error("production Messages helper does not have the approved Developer-ID signature");
    }

    return {
        kind: MESSAGES_HELPER_TRANSFORM_KIND,
        sourceBinarySize: sourceHelper.size,
        sourceBinarySha256: sourceHelper.sha256,
        finalBinarySize: finalHelper.size,
        finalBinarySha256: finalHelper.sha256,
        contentProof,
        signature: {
            kind: "developer-id",
            identifier: helperSignature.identifier,
            teamIdentifier: helperSignature.teamIdentifier,
            certificateSha1: helperSignature.identity,
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: true
        },
        outerSignature: {
            kind: "developer-id",
            identifier: outerSignature.identifier,
            teamIdentifier: outerSignature.teamIdentifier,
            certificateSha1: outerSignature.identity,
            hardenedRuntime: true,
            verification: "valid",
            secureTimestamp: true
        }
    };
}

exports.buildDeveloperIdMessagesHelperTransform = buildDeveloperIdMessagesHelperTransform;

function isLocalAdhocSignature(signature, identifier) {
    return (
        signature?.identity === "-" &&
        signature.signatureKind === "adhoc" &&
        signature.identifier === identifier &&
        (signature.teamIdentifier === null || signature.teamIdentifier === "not set") &&
        /^0x0*10002\(adhoc,runtime\)$/u.test(signature.flags ?? "") &&
        signature.hardenedRuntime === true &&
        signature.verification === "valid" &&
        signature.secureTimestamp === false
    );
}

/** The outer app signature a local-apple-development build must have: exact certificate and team. */
function isLocalAppleDevelopmentSignature(signature, env) {
    return (
        signature?.signatureKind === "apple-development" &&
        signature.identifier === "com.gator.server" &&
        /^[0-9A-F]{40}$/u.test(signature.identity ?? "") &&
        signature.identity === env.GATOR_SIGN_ID &&
        signature.teamIdentifier === APPLE_DEVELOPMENT_TEAM_ID &&
        /^0x0*10000\(runtime\)$/u.test(signature.flags ?? "") &&
        signature.hardenedRuntime === true &&
        signature.verification === "valid" &&
        signature.secureTimestamp === true
    );
}

/**
 * Local packaging changes only the helper's signature, which is always ad-hoc; runtime still
 * receives the verified anonymous copy. The outer app is ad-hoc under local-compatible, or signed
 * with the exact Apple Development certificate under local-apple-development.
 */
function buildLocalAdhocMessagesHelperTransform(
    appPath,
    outerSignature,
    { env = process.env, inspectSignature = inspectCodeSignature, run = execFileSync } = {}
) {
    const profile = env.GATOR_SIGNING_PROFILE?.trim() || "local-compatible";
    if (profile === "local-compatible") {
        if (!isLocalAdhocSignature(outerSignature, "com.gator.server")) {
            throw new Error("local helper sealing requires the approved ad-hoc outer signature");
        }
    } else if (profile === "local-apple-development") {
        if (!isLocalAppleDevelopmentSignature(outerSignature, env)) {
            throw new Error("local helper sealing requires the approved Apple Development outer signature");
        }
    } else {
        throw new Error(
            "local helper sealing requires the local-compatible profile or the local-apple-development profile"
        );
    }
    const sourceHelper = readStableRegularFileSnapshot(path.resolve(__dirname, ".."), MESSAGES_HELPER_SOURCE_PATH, {
        description: "tracked source Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    if (sourceHelper.size !== MESSAGES_HELPER_SOURCE_SIZE || sourceHelper.sha256 !== MESSAGES_HELPER_SOURCE_SHA256) {
        throw new Error("local helper sealing requires the hash-pinned tracked source helper");
    }
    const finalHelper = readStableRegularFileSnapshot(path.resolve(appPath), MESSAGES_HELPER_PACKAGED_PATH, {
        description: "final packaged Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    const contentProof = proveMessagesHelperContentEquivalent(sourceHelper.bytes, finalHelper.bytes, { run, env });
    const helperSignature = withPrivateMessagesHelperCopy(finalHelper.bytes, stableHelperPath =>
        inspectSignature(stableHelperPath, { env })
    );
    if (!isLocalAdhocSignature(helperSignature, "BlueBubblesHelper") || helperSignature.entitlementsEmpty !== true) {
        throw new Error("local Messages helper does not have the approved ad-hoc signature");
    }
    return {
        kind: LOCAL_MESSAGES_HELPER_TRANSFORM_KIND,
        sourceBinarySize: sourceHelper.size,
        sourceBinarySha256: sourceHelper.sha256,
        finalBinarySize: finalHelper.size,
        finalBinarySha256: finalHelper.sha256,
        contentProof,
        signature: {
            kind: "adhoc",
            identifier: helperSignature.identifier,
            hardenedRuntime: true,
            entitlements: [],
            verification: "valid",
            secureTimestamp: false
        },
        outerSignature:
            profile === "local-apple-development"
                ? {
                      kind: "apple-development",
                      identifier: outerSignature.identifier,
                      teamIdentifier: outerSignature.teamIdentifier,
                      certificateSha1: outerSignature.identity,
                      hardenedRuntime: true,
                      verification: "valid",
                      secureTimestamp: true
                  }
                : {
                      kind: "adhoc",
                      identifier: outerSignature.identifier,
                      hardenedRuntime: true,
                      verification: "valid",
                      secureTimestamp: false
                  }
    };
}

exports.buildLocalAdhocMessagesHelperTransform = buildLocalAdhocMessagesHelperTransform;

function assertFinalMessagesHelperUnchanged(appPath, transform) {
    const helper = readStableRegularFileSnapshot(path.resolve(appPath), MESSAGES_HELPER_PACKAGED_PATH, {
        description: "post-seal Messages helper",
        maxBytes: MAX_MESSAGES_HELPER_BYTES
    });
    if (helper.size !== transform.finalBinarySize || helper.sha256 !== transform.finalBinarySha256) {
        throw new Error("Messages helper changed after its source-to-final proof");
    }
}

function assertSealedMessagesHelperTransform(appPath, transform) {
    const appResources = path.join(path.resolve(appPath), "Contents", "Resources", "appResources");
    const manifestSnapshot = readStableRegularFileSnapshot(appResources, "native-binary-manifest.json", {
        description: "post-seal native binary manifest",
        maxBytes: MAX_NATIVE_MANIFEST_BYTES
    });
    const manifest = JSON.parse(manifestSnapshot.bytes.toString("utf8"));
    const entries = Array.isArray(manifest?.files)
        ? manifest.files.filter(entry => entry?.path === MESSAGES_HELPER_MANIFEST_PATH)
        : [];
    if (
        manifest?.schemaVersion !== 1 ||
        entries.length !== 1 ||
        entries[0].size !== transform.finalBinarySize ||
        entries[0].sha256 !== transform.finalBinarySha256 ||
        !isDeepStrictEqual(entries[0].packagingTransform, transform)
    ) {
        throw new Error("sealed native manifest lost the Messages helper source-to-final proof");
    }
}

/**
 * Inspect a local-apple-development app. If codesign fails, its own reason stays on the first line
 * and the hint follows; an unsigned or ad-hoc app gets the hint alone.
 */
function inspectLocalAppleDevelopmentApp(appPath, { signature, env, inspectSignature }) {
    let existingSignature;
    try {
        existingSignature = signature ?? inspectSignature(appPath, { env });
    } catch (error) {
        throw new Error(`${error.message}\n${LOCAL_APPLE_DEVELOPMENT_SIGNING_HINT}`, { cause: error });
    }
    if (!existingSignature || existingSignature.identity === "-") {
        throw new Error(LOCAL_APPLE_DEVELOPMENT_SIGNING_HINT);
    }
    return existingSignature;
}

function signPackagedApp(
    appPath,
    { signature, env = process.env, run = execFileSync, inspectSignature = inspectCodeSignature } = {}
) {
    const profile = env.GATOR_SIGNING_PROFILE?.trim() || "local-compatible";
    if (!["local-compatible", "local-apple-development", "developer-id"].includes(profile)) {
        throw new Error(
            "manifest sealing requires a local-compatible, local-apple-development or developer-id profile"
        );
    }
    const existingSignature =
        profile === "local-apple-development"
            ? inspectLocalAppleDevelopmentApp(appPath, { signature, env, inspectSignature })
            : (signature ?? inspectSignature(appPath, { env }));
    if (!existingSignature) {
        throw new Error("the packaged app must be signed before its integrity manifest is sealed");
    }
    const productionSigning = profile === "developer-id";
    if (productionSigning) {
        if (existingSignature.identity === "-") {
            throw new Error("production manifest sealing requires a certificate signature");
        }
        if (!existingSignature.secureTimestamp) {
            throw new Error("production manifest sealing requires a secure signing timestamp");
        }
    }

    const how =
        existingSignature.identity === "-" ? "ad-hoc" : `certificate ${existingSignature.identity.slice(0, 10)}…`;
    const sign = args => codesign(args, { env, run });

    console.log(`  • [adhoc-sign] finalizing ${appPath} (${how})`);

    // Electron Builder has already finalized every nested signature. Hash those final bytes, then
    // replace only the outer resource seal. --preserve-metadata keeps the exact identity,
    // entitlements, hardened-runtime flags/version, identifier and requirements Electron Builder
    // selected. Deliberately omit --deep so nested code metadata is never overwritten.
    const messagesHelperTransform = productionSigning
        ? buildDeveloperIdMessagesHelperTransform(appPath, existingSignature, { env, inspectSignature, run })
        : buildLocalAdhocMessagesHelperTransform(appPath, existingSignature, { env, inspectSignature, run });
    const manifestEntries = refreshNativeBinaryManifest(path.join(appPath, "Contents", "Resources", "appResources"), {
        messagesHelperTransform
    });
    console.log(`  • [adhoc-sign] sealed integrity metadata for ${manifestEntries} native payloads`);

    sign([
        "--force",
        "--sign",
        existingSignature.identity,
        `--preserve-metadata=${PRESERVED_SIGNATURE_METADATA}`,
        existingSignature.secureTimestamp ? "--timestamp" : "--timestamp=none",
        appPath
    ]);

    // Inspect both structural validity and the security metadata that raw re-signing can silently
    // strip. A mismatch fails packaging instead of shipping a downgraded app.
    assertSignaturePreserved(existingSignature, inspectSignature(appPath, { env }));
    if (messagesHelperTransform !== undefined) {
        assertSealedMessagesHelperTransform(appPath, messagesHelperTransform);
        assertFinalMessagesHelperUnchanged(appPath, messagesHelperTransform);
    }
    // Finish with another structural verification after every stable post-seal reread. This closes
    // the window where a late helper or manifest replacement could otherwise follow the only check.
    sign(["--verify", "--deep", "--strict", "--verbose=2", appPath]);
    console.log(`  • [adhoc-sign] signature verified OK`);
}

exports.signPackagedApp = signPackagedApp;

async function notarizeProductionApp(
    appPath,
    { env = process.env, notarizeApp = notarize, validateStaple = execFileSync } = {}
) {
    if (env.GATOR_SIGNING_PROFILE?.trim() !== "developer-id") return;
    const appleApiKey = env.APPLE_API_KEY?.trim();
    const appleApiKeyId = env.APPLE_API_KEY_ID?.trim();
    const appleApiIssuer = env.APPLE_API_ISSUER?.trim();
    if (!appleApiKey || !appleApiKeyId || !appleApiIssuer) {
        throw new Error("production app notarization requires App Store Connect API credentials");
    }
    await notarizeApp({ appPath, appleApiKey, appleApiKeyId, appleApiIssuer });
    // @electron/notarize staples after an accepted submission. Validate that final state explicitly
    // so a future library behavior change cannot leave an unstapled release candidate.
    validateStaple("/usr/bin/xcrun", ["stapler", "validate", appPath], {
        stdio: "inherit",
        env: minimalChildProcessEnv(env)
    });
}

exports.notarizeProductionApp = notarizeProductionApp;

exports.default = async function adhocSign(context) {
    if (context.electronPlatformName !== "darwin") return;

    const appName = context.packager.appInfo.productFilename;
    const appPath = path.join(context.appOutDir, `${appName}.app`);
    signPackagedApp(appPath);
    // This must run after the manifest refresh and outer reseal above. Notarizing earlier would
    // bind Apple's ticket to a CodeDirectory that the integrity-finalization step then replaces.
    await notarizeProductionApp(appPath);
};

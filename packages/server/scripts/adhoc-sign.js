// electron-builder `afterSign` hook — finalizes and verifies the packaged .app.
//
// Electron Builder resolves the identity through this module and performs the full inside-out
// signature with the configured hardened runtime and entitlements. Local verification defaults to
// an explicit ad-hoc identity. A production workflow must supply GATOR_SIGN_ID from its protected,
// temporary keychain and select the developer-id signing profile; repository code never discovers,
// unlocks, or retains a machine-local signing identity.

const { execFileSync, spawnSync } = require("child_process");
const { createHash } = require("crypto");
const os = require("os");
const path = require("path");
const fs = require("fs");
const { notarize } = require("@electron/notarize");
const { minimalChildProcessEnv } = require("./child-process-env");

// No identity discovery is allowed here. This keeps local builds predictably ad-hoc and makes a
// production job fail unless it deliberately injects the exact imported certificate fingerprint.
function resolveSignId({ env = process.env } = {}) {
    const explicit = env.GATOR_SIGN_ID?.trim();
    if (!explicit) return "-";
    if (/[\0\r\n]/.test(explicit)) throw new Error("GATOR_SIGN_ID contains an invalid character");
    return explicit;
}

exports.resolveSignId = resolveSignId;

const MANIFEST_PREFIX = "packages/server/appResources/";

function sha256(file) {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sha1(file) {
    return createHash("sha1").update(fs.readFileSync(file)).digest("hex").toUpperCase();
}

/** Refresh the COPY inside the app after Electron Builder finalizes native signatures. */
function refreshNativeBinaryManifest(appResourcesDir) {
    const manifestPath = path.join(appResourcesDir, "native-binary-manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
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
            entry.provenance?.status === "same-commit-source" &&
            !/^[0-9a-f]{64}$/.test(entry.provenance.sourceBinarySha256 ?? "")
        ) {
            throw new Error("same-commit native provenance is missing its pre-sign binary hash");
        }
        seen.add(entry.path);
        const relative = entry.path.slice(MANIFEST_PREFIX.length);
        const payload = path.resolve(appResourcesDir, ...relative.split("/"));
        const root = `${path.resolve(appResourcesDir)}${path.sep}`;
        if (!payload.startsWith(root)) throw new Error("native binary manifest path escaped appResources");
        const stat = fs.lstatSync(payload);
        if (!stat.isFile() || stat.isSymbolicLink()) {
            throw new Error(`native payload is not a regular file: ${relative}`);
        }
        entry.size = stat.size;
        entry.sha256 = sha256(payload);
    }
    const temporary = `${manifestPath}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(temporary, manifestPath);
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

        const certificate = `${certificatePrefix}0`;
        let identity;
        if (fs.existsSync(certificate)) {
            // Use the leaf certificate fingerprint, not its display name. Names are not unique,
            // while this selects exactly the identity Electron Builder used for the app.
            identity = sha1(certificate);
        } else if (/^Signature=adhoc$/m.test(details)) {
            identity = "-";
        } else {
            throw new Error("the existing app signature did not expose a signing identity");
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

        return {
            identity,
            identifier,
            flags,
            runtimeVersion: details.match(/^Runtime Version=(.+)$/m)?.[1]?.trim() ?? null,
            entitlementsSha256: createHash("sha256").update(stdout).digest("hex"),
            requirementsSha256: createHash("sha256").update(canonicalRequirements).digest("hex"),
            internalRequirementsCount: Number(internalRequirementsText),
            secureTimestamp: /^Timestamp=/m.test(details)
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
        "flags",
        "runtimeVersion",
        "entitlementsSha256",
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

function signPackagedApp(
    appPath,
    { signature, env = process.env, run = execFileSync, inspectSignature = inspectCodeSignature } = {}
) {
    const existingSignature = signature ?? inspectSignature(appPath, { env });
    if (!existingSignature) {
        throw new Error("the packaged app must be signed before its integrity manifest is sealed");
    }
    if (env.GATOR_SIGNING_PROFILE?.trim() === "developer-id") {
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
    const manifestEntries = refreshNativeBinaryManifest(path.join(appPath, "Contents", "Resources", "appResources"));
    console.log(`  • [adhoc-sign] sealed integrity metadata for ${manifestEntries} native payloads`);

    sign([
        "--force",
        "--sign",
        existingSignature.identity,
        `--preserve-metadata=${PRESERVED_SIGNATURE_METADATA}`,
        existingSignature.secureTimestamp ? "--timestamp" : "--timestamp=none",
        appPath
    ]);

    // Verify both structural validity and the security metadata that raw re-signing can silently
    // strip. A mismatch fails packaging instead of shipping a downgraded app.
    sign(["--verify", "--deep", "--strict", "--verbose=2", appPath]);
    assertSignaturePreserved(existingSignature, inspectSignature(appPath, { env }));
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

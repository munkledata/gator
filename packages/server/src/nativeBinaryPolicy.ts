/**
 * Packaging-consistency check for the native payloads bundled under appResources.
 *
 * Before each daemon fork the shell confirms that every bundled executable it hands to the daemon
 * is the one the manifest describes: a regular file, reached through no symbolic link under
 * appResources, of the recorded size and with the recorded sha256. That catches a stale, truncated
 * or mis-copied payload after packaging. It is not the integrity control: the outer code signature
 * (`codesign` on the app bundle) seals the manifest together with every payload, and whoever can
 * rewrite a payload under this user can rewrite the manifest too. Each payload is therefore read
 * once per fork, opened with O_NOFOLLOW, and nothing re-checks inodes or timestamps around that read.
 */
import { createHash } from "crypto";
import fs from "fs";
import path from "path";

const MANIFEST_PATH_PREFIX = "packages/server/appResources/";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

interface NativeBinaryEntry {
    path: string;
    product: string;
    version: string;
    size: number;
    sha256: string;
    architectures?: string[];
    helperProtocolVersion?: number;
    helperRole?: string;
    minimumMacOS?: string;
    sdk?: string;
    installName?: string;
    machOUuid?: string;
    packagingPolicy?: {
        allowedTransforms?: string[];
    };
    packagingTransform?: {
        kind?: string;
        sourceBinarySize?: number;
        sourceBinarySha256?: string;
        finalBinarySize?: number;
        finalBinarySha256?: string;
        contentProof?: {
            algorithm?: string;
            sourceCanonicalSize?: number;
            sourceCanonicalSha256?: string;
            finalCanonicalSize?: number;
            finalCanonicalSha256?: string;
        };
        signature?: {
            kind?: string;
            identifier?: string;
            teamIdentifier?: string;
            certificateSha1?: string;
            hardenedRuntime?: boolean;
            entitlements?: unknown[];
            verification?: string;
            secureTimestamp?: boolean;
        };
        outerSignature?: {
            kind?: string;
            identifier?: string;
            teamIdentifier?: string;
            certificateSha1?: string;
            hardenedRuntime?: boolean;
            verification?: string;
            secureTimestamp?: boolean;
        };
    };
    sourceSignature?: {
        kind?: string;
        identifier?: string;
        teamIdentifier?: string;
        certificateSha1?: string;
        hardenedRuntime?: boolean;
        entitlements?: unknown[];
        verification?: string;
    };
    provenance?: {
        status?: string;
        sourceRepository?: string;
        sourceRevision?: string;
        sourceBundlePath?: string;
        sourceBundleSha256?: string;
        sourceBinarySize?: number;
        sourceBinarySha256?: string;
    };
    securityReview?: { status?: string };
}

interface NativeBinaryManifest {
    schemaVersion: number;
    files: NativeBinaryEntry[];
}

export interface NativeBinaryVerificationGeneration {
    readonly verifyNativeBinary: (binaryPath: string) => NativeBinaryEntry;
    readonly verifyPrivateApiHelper: (binaryPath: string) => NativeBinaryEntry;
}

export type NativeBinaryIntegrityCode =
    | "MANIFEST_INVALID"
    | "PATH_OUTSIDE_RESOURCES"
    | "PAYLOAD_UNDECLARED"
    | "PAYLOAD_MISSING"
    | "PAYLOAD_NOT_REGULAR"
    | "PAYLOAD_SIZE_MISMATCH"
    | "PAYLOAD_HASH_MISMATCH"
    | "PROVENANCE_UNTRUSTED"
    | "PROTOCOL_MISMATCH";

/** Must stay equal to packages/protocol's helper handshake version; a root guard enforces this. */
export const PRIVATE_API_HELPER_PROTOCOL_VERSION = 3;

const PRIVATE_API_HELPER_PATH = `${MANIFEST_PATH_PREFIX}private-api/macos11/BlueBubblesHelper.dylib`;
const PRIVATE_API_HELPER_PRODUCT = "BlueBubblesHelper";
const PRIVATE_API_HELPER_VERSION = "0.0.20";
const PRIVATE_API_HELPER_ROLE = "messages";
const PRIVATE_API_HELPER_ARCHITECTURES = ["arm64e"] as const;
const PRIVATE_API_HELPER_MINIMUM_MACOS = "26.0";
const PRIVATE_API_HELPER_SDK = "27.0";
const PRIVATE_API_HELPER_INSTALL_NAME = "@rpath/BlueBubblesHelper.dylib";
const PRIVATE_API_HELPER_MACH_O_UUID = "635982AB-88C1-30E6-8662-14A937F158A8";
const PRIVATE_API_HELPER_SOURCE_REPOSITORY = "https://github.com/BlueBubblesApp/bluebubbles-helper.git";
const PRIVATE_API_HELPER_SOURCE_REVISION = "beeb4ad26586a998ac510ee1bcb91693f1ed3ace";
const PRIVATE_API_HELPER_SOURCE_BUNDLE_PATH =
    "provenance/bluebubbles-helper/bluebubbles-helper-beeb4ad26586a998ac510ee1bcb91693f1ed3ace.bundle";
const PRIVATE_API_HELPER_SOURCE_BUNDLE_SHA256 = "afb2413cd1714780d13ed3ace34b2d1fb77765e27272daf948677c083f3037c5";
const PRIVATE_API_HELPER_SOURCE_BINARY_SHA256 = "0e1d86ee03d261dd76f325d6651833a3d468c4f1415a54d4ecabe65b84458518";
const PRIVATE_API_HELPER_SOURCE_BINARY_SIZE = 676_608;
const PRIVATE_API_HELPER_PACKAGING_TRANSFORM = "developer-id-resign-v1";
const PRIVATE_API_HELPER_LOCAL_PACKAGING_TRANSFORM = "local-adhoc-resign-v1";
const PRIVATE_API_HELPER_CONTENT_PROOF_ALGORITHM = "codesign-adhoc-resign-v1";
const PRIVATE_API_HELPER_PACKAGED_SIGNATURE = "developer-id";
const PRIVATE_API_HELPER_OUTER_IDENTIFIER = "com.gator.server";
const PRIVATE_API_HELPER_PROVENANCE = "pinned-repository-bundle";
const PRIVATE_API_HELPER_SOURCE_SIGNATURE = "apple-development";
const PRIVATE_API_HELPER_SOURCE_IDENTIFIER = "BlueBubblesHelper";
const PRIVATE_API_HELPER_SOURCE_TEAM_IDENTIFIER = "L7FS2LN3TW";
const PRIVATE_API_HELPER_SOURCE_CERTIFICATE_SHA1 = "250D123DD98D8292B2CB88D9224F9CF88496494D";
const PRIVATE_API_HELPER_SECURITY_REVIEW = "source-reviewed";

export class NativeBinaryIntegrityError extends Error {
    readonly code: NativeBinaryIntegrityCode;

    constructor(code: NativeBinaryIntegrityCode, detail: string) {
        super(`${code}: ${detail}`);
        this.name = "NativeBinaryIntegrityError";
        this.code = code;
    }
}

/**
 * Read-only, without following links (Darwin's O_NOFOLLOW_ANY refuses a link in any path component),
 * and O_NONBLOCK so that a non-regular file cannot stall the open.
 */
function boundedNoFollowReadFlags(): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number" || typeof fs.constants.O_NONBLOCK !== "number") {
        throw new Error("bounded no-follow reads are unavailable");
    }
    return (
        fs.constants.O_RDONLY |
        fs.constants.O_NONBLOCK |
        (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW)
    );
}

/**
 * Open a canonical path without following links, hand the descriptor to `read` and close it. The
 * caller passes a realpath because ancestors of appResources may legitimately be links (/var on
 * macOS), which O_NOFOLLOW_ANY would otherwise refuse.
 */
function withNoFollowDescriptor<T>(canonicalPath: string, read: (descriptor: number) => T): T {
    const descriptor = fs.openSync(canonicalPath, boundedNoFollowReadFlags());
    try {
        return read(descriptor);
    } finally {
        fs.closeSync(descriptor);
    }
}

/** True when `relative` (a path.relative result) leaves the directory it was computed against. */
function escapesRoot(relative: string): boolean {
    return relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/** Read the manifest once per generation: a regular file (lstat follows no link) of at most MAX_MANIFEST_BYTES. */
function readManifestBytes(manifestPath: string): Buffer {
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(manifestPath);
    } catch {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
    if (!stats.isFile() || stats.size > MAX_MANIFEST_BYTES) {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest is not a bounded regular file");
    }
    try {
        return withNoFollowDescriptor(fs.realpathSync(manifestPath), descriptor => fs.readFileSync(descriptor));
    } catch {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
}

function parseManifest(manifestPath: string): NativeBinaryManifest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readManifestBytes(manifestPath).toString("utf8"));
    } catch (error) {
        if (error instanceof NativeBinaryIntegrityError) throw error;
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
    if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as { schemaVersion?: unknown }).schemaVersion !== 1 ||
        !Array.isArray((parsed as { files?: unknown }).files)
    ) {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest shape is unsupported");
    }
    const manifest = parsed as NativeBinaryManifest;
    const paths = new Set<string>();
    for (const entry of manifest.files) {
        if (
            typeof entry?.path !== "string" ||
            !entry.path.startsWith(MANIFEST_PATH_PREFIX) ||
            path.posix.normalize(entry.path) !== entry.path ||
            typeof entry.product !== "string" ||
            entry.product.length === 0 ||
            typeof entry.version !== "string" ||
            entry.version.length === 0 ||
            !Number.isSafeInteger(entry.size) ||
            entry.size <= 0 ||
            !SHA256_PATTERN.test(entry.sha256) ||
            paths.has(entry.path)
        ) {
            throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest contains an invalid entry");
        }
        paths.add(entry.path);
    }
    return manifest;
}

/** One streaming pass: the sha256 of everything the descriptor yields, read in 1 MiB pieces. */
function sha256OfDescriptor(descriptor: number): string {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
    while (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead));
        bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
    }
    return hash.digest("hex");
}

function verifyNativeBinaryFromGeneration(
    resourcesRoot: string,
    entriesByPath: ReadonlyMap<string, Readonly<NativeBinaryEntry>>,
    binaryPath: string
): NativeBinaryEntry {
    const absoluteBinary = path.resolve(binaryPath);
    const relative = path.relative(resourcesRoot, absoluteBinary);
    if (escapesRoot(relative)) {
        throw new NativeBinaryIntegrityError("PATH_OUTSIDE_RESOURCES", "payload escaped appResources");
    }

    const manifestKey = `${MANIFEST_PATH_PREFIX}${relative.split(path.sep).join("/")}`;
    const entry = entriesByPath.get(manifestKey);
    if (!entry) {
        throw new NativeBinaryIntegrityError("PAYLOAD_UNDECLARED", manifestKey);
    }

    // One lstat: the payload exists, is a regular file (lstat follows no link) and has the recorded size.
    let stats: fs.Stats;
    try {
        stats = fs.lstatSync(absoluteBinary);
    } catch {
        throw new NativeBinaryIntegrityError("PAYLOAD_MISSING", manifestKey);
    }
    if (!stats.isFile()) {
        throw new NativeBinaryIntegrityError("PAYLOAD_NOT_REGULAR", manifestKey);
    }
    if (stats.size !== entry.size) {
        throw new NativeBinaryIntegrityError("PAYLOAD_SIZE_MISMATCH", manifestKey);
    }

    // No path component under appResources may be a link: the payload has to resolve to exactly the
    // manifest's place inside the real appResources directory. Ancestors above appResources may be
    // links (/var on macOS), so both sides are compared through realpath.
    let realResourcesRoot: string;
    let realBinary: string;
    try {
        realResourcesRoot = fs.realpathSync(resourcesRoot);
        realBinary = fs.realpathSync(absoluteBinary);
    } catch {
        throw new NativeBinaryIntegrityError("PAYLOAD_MISSING", manifestKey);
    }
    if (escapesRoot(path.relative(realResourcesRoot, realBinary))) {
        throw new NativeBinaryIntegrityError("PATH_OUTSIDE_RESOURCES", "payload resolved outside appResources");
    }
    if (realBinary !== path.join(realResourcesRoot, relative)) {
        throw new NativeBinaryIntegrityError("PAYLOAD_NOT_REGULAR", `${manifestKey} contains a linked path component`);
    }

    // One hash pass over the whole payload; a read failure fails closed like a wrong digest.
    let digest: string;
    try {
        digest = withNoFollowDescriptor(realBinary, sha256OfDescriptor);
    } catch {
        throw new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", manifestKey);
    }
    if (digest !== entry.sha256) {
        throw new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", manifestKey);
    }
    // The generation's entry set stays private: callers get their own copy.
    return structuredClone(entry);
}

function applyPrivateApiHelperPolicy(entry: NativeBinaryEntry): NativeBinaryEntry {
    const exactArchitecture =
        Array.isArray(entry.architectures) &&
        entry.architectures.length === PRIVATE_API_HELPER_ARCHITECTURES.length &&
        entry.architectures.every((architecture, index) => architecture === PRIVATE_API_HELPER_ARCHITECTURES[index]);
    const emptySourceEntitlements =
        Array.isArray(entry.sourceSignature?.entitlements) && entry.sourceSignature.entitlements.length === 0;
    const exactPackagingPolicy =
        Array.isArray(entry.packagingPolicy?.allowedTransforms) &&
        entry.packagingPolicy.allowedTransforms.length === 2 &&
        entry.packagingPolicy.allowedTransforms[0] === PRIVATE_API_HELPER_PACKAGING_TRANSFORM &&
        entry.packagingPolicy.allowedTransforms[1] === PRIVATE_API_HELPER_LOCAL_PACKAGING_TRANSFORM;
    if (
        entry.path !== PRIVATE_API_HELPER_PATH ||
        entry.product !== PRIVATE_API_HELPER_PRODUCT ||
        entry.version !== PRIVATE_API_HELPER_VERSION ||
        entry.helperRole !== PRIVATE_API_HELPER_ROLE ||
        !exactArchitecture ||
        entry.minimumMacOS !== PRIVATE_API_HELPER_MINIMUM_MACOS ||
        entry.sdk !== PRIVATE_API_HELPER_SDK ||
        entry.installName !== PRIVATE_API_HELPER_INSTALL_NAME ||
        entry.machOUuid !== PRIVATE_API_HELPER_MACH_O_UUID ||
        entry.provenance?.status !== PRIVATE_API_HELPER_PROVENANCE ||
        entry.provenance.sourceRepository !== PRIVATE_API_HELPER_SOURCE_REPOSITORY ||
        entry.provenance.sourceRevision !== PRIVATE_API_HELPER_SOURCE_REVISION ||
        entry.provenance.sourceBundlePath !== PRIVATE_API_HELPER_SOURCE_BUNDLE_PATH ||
        entry.provenance.sourceBundleSha256 !== PRIVATE_API_HELPER_SOURCE_BUNDLE_SHA256 ||
        entry.provenance.sourceBinarySize !== PRIVATE_API_HELPER_SOURCE_BINARY_SIZE ||
        entry.provenance.sourceBinarySha256 !== PRIVATE_API_HELPER_SOURCE_BINARY_SHA256 ||
        !exactPackagingPolicy ||
        entry.sourceSignature?.kind !== PRIVATE_API_HELPER_SOURCE_SIGNATURE ||
        entry.sourceSignature.identifier !== PRIVATE_API_HELPER_SOURCE_IDENTIFIER ||
        entry.sourceSignature.teamIdentifier !== PRIVATE_API_HELPER_SOURCE_TEAM_IDENTIFIER ||
        entry.sourceSignature.certificateSha1 !== PRIVATE_API_HELPER_SOURCE_CERTIFICATE_SHA1 ||
        entry.sourceSignature.hardenedRuntime !== true ||
        entry.sourceSignature.verification !== "valid" ||
        !emptySourceEntitlements ||
        entry.securityReview?.status !== PRIVATE_API_HELPER_SECURITY_REVIEW
    ) {
        throw new NativeBinaryIntegrityError(
            "PROVENANCE_UNTRUSTED",
            "Private API helper does not match the reviewed Messages helper admission profile"
        );
    }
    const transform = entry.packagingTransform;
    const sourcePreserved =
        transform === undefined &&
        entry.size === PRIVATE_API_HELPER_SOURCE_BINARY_SIZE &&
        entry.sha256 === PRIVATE_API_HELPER_SOURCE_BINARY_SHA256;
    const emptyPackagedEntitlements =
        Array.isArray(transform?.signature?.entitlements) && transform.signature.entitlements.length === 0;
    const packagedTeamIdentifier = transform?.signature?.teamIdentifier;
    const packagedCertificateSha1 = transform?.signature?.certificateSha1;
    const contentProof = transform?.contentProof;
    // Startup cannot safely invoke codesign on application bytes. The release verifier recomputes
    // this pairwise proof; runtime requires its complete, equal result inside the outer app seal.
    const exactContentProofShape =
        typeof contentProof === "object" &&
        contentProof !== null &&
        Object.keys(contentProof).sort().join(",") ===
            "algorithm,finalCanonicalSha256,finalCanonicalSize,sourceCanonicalSha256,sourceCanonicalSize";
    const completeMatchingContentProof =
        exactContentProofShape &&
        contentProof?.algorithm === PRIVATE_API_HELPER_CONTENT_PROOF_ALGORITHM &&
        Number.isSafeInteger(contentProof.sourceCanonicalSize) &&
        Number.isSafeInteger(contentProof.finalCanonicalSize) &&
        (contentProof.sourceCanonicalSize ?? 0) > 0 &&
        contentProof.sourceCanonicalSize === contentProof.finalCanonicalSize &&
        typeof contentProof.sourceCanonicalSha256 === "string" &&
        SHA256_PATTERN.test(contentProof.sourceCanonicalSha256) &&
        contentProof.sourceCanonicalSha256 === contentProof.finalCanonicalSha256;
    const developerIdResigned =
        transform?.kind === PRIVATE_API_HELPER_PACKAGING_TRANSFORM &&
        transform.sourceBinarySize === PRIVATE_API_HELPER_SOURCE_BINARY_SIZE &&
        transform.sourceBinarySha256 === PRIVATE_API_HELPER_SOURCE_BINARY_SHA256 &&
        transform.finalBinarySize === entry.size &&
        transform.finalBinarySha256 === entry.sha256 &&
        completeMatchingContentProof &&
        transform.signature?.kind === PRIVATE_API_HELPER_PACKAGED_SIGNATURE &&
        transform.signature.identifier === PRIVATE_API_HELPER_SOURCE_IDENTIFIER &&
        typeof packagedTeamIdentifier === "string" &&
        /^[A-Z0-9]{10}$/u.test(packagedTeamIdentifier) &&
        typeof packagedCertificateSha1 === "string" &&
        /^[0-9A-F]{40}$/u.test(packagedCertificateSha1) &&
        transform.signature.hardenedRuntime === true &&
        emptyPackagedEntitlements &&
        transform.signature.verification === "valid" &&
        transform.signature.secureTimestamp === true &&
        transform.outerSignature?.kind === PRIVATE_API_HELPER_PACKAGED_SIGNATURE &&
        transform.outerSignature.identifier === PRIVATE_API_HELPER_OUTER_IDENTIFIER &&
        transform.outerSignature.teamIdentifier === packagedTeamIdentifier &&
        transform.outerSignature.certificateSha1 === packagedCertificateSha1 &&
        transform.outerSignature.hardenedRuntime === true &&
        transform.outerSignature.verification === "valid" &&
        transform.outerSignature.secureTimestamp === true;
    // Local packaging changes only the Messages helper's signature, never its code, and that signature
    // is always ad-hoc so AMFI can validate an anonymous snapshot. The outer app is either ad-hoc (the
    // local-compatible profile) or signed with an Apple Development certificate (the
    // local-apple-development profile). Startup never inspects the real signatures, only this sealed
    // record of them: the signer and package verifier inspect the signatures and recompute content
    // parity, and the package verifier pins the exact certificate. This sealed record grants no
    // Developer-ID release admission.
    const localAdhocResigned =
        transform?.kind === PRIVATE_API_HELPER_LOCAL_PACKAGING_TRANSFORM &&
        Object.keys(transform).sort().join(",") ===
            "contentProof,finalBinarySha256,finalBinarySize,kind,outerSignature,signature,sourceBinarySha256,sourceBinarySize" &&
        transform.sourceBinarySize === PRIVATE_API_HELPER_SOURCE_BINARY_SIZE &&
        transform.sourceBinarySha256 === PRIVATE_API_HELPER_SOURCE_BINARY_SHA256 &&
        transform.finalBinarySize === entry.size &&
        transform.finalBinarySha256 === entry.sha256 &&
        completeMatchingContentProof &&
        (contentProof?.sourceCanonicalSize ?? 0) <= 8 * 1024 * 1024 &&
        Object.keys(transform.signature ?? {})
            .sort()
            .join(",") === "entitlements,hardenedRuntime,identifier,kind,secureTimestamp,verification" &&
        transform.signature?.kind === "adhoc" &&
        transform.signature.identifier === PRIVATE_API_HELPER_SOURCE_IDENTIFIER &&
        transform.signature.hardenedRuntime === true &&
        emptyPackagedEntitlements &&
        transform.signature.verification === "valid" &&
        transform.signature.secureTimestamp === false &&
        // Outer app, local-compatible profile: ad-hoc, so it has no Team ID, certificate or timestamp.
        ((Object.keys(transform.outerSignature ?? {})
            .sort()
            .join(",") === "hardenedRuntime,identifier,kind,secureTimestamp,verification" &&
            transform.outerSignature?.kind === "adhoc" &&
            transform.outerSignature.identifier === PRIVATE_API_HELPER_OUTER_IDENTIFIER &&
            transform.outerSignature.hardenedRuntime === true &&
            transform.outerSignature.verification === "valid" &&
            transform.outerSignature.secureTimestamp === false) ||
            // Outer app, local-apple-development profile: certificate-signed and timestamped. Only the
            // format of the Team ID and certificate SHA-1 is checked here, so renewing the certificate
            // needs no change to this code.
            (Object.keys(transform.outerSignature ?? {})
                .sort()
                .join(",") ===
                "certificateSha1,hardenedRuntime,identifier,kind,secureTimestamp,teamIdentifier,verification" &&
                transform.outerSignature?.kind === "apple-development" &&
                transform.outerSignature.identifier === PRIVATE_API_HELPER_OUTER_IDENTIFIER &&
                typeof transform.outerSignature.teamIdentifier === "string" &&
                /^[A-Z0-9]{10}$/u.test(transform.outerSignature.teamIdentifier) &&
                typeof transform.outerSignature.certificateSha1 === "string" &&
                /^[0-9A-F]{40}$/u.test(transform.outerSignature.certificateSha1) &&
                transform.outerSignature.hardenedRuntime === true &&
                transform.outerSignature.verification === "valid" &&
                transform.outerSignature.secureTimestamp === true));
    if (!sourcePreserved && !developerIdResigned && !localAdhocResigned) {
        throw new NativeBinaryIntegrityError(
            "PROVENANCE_UNTRUSTED",
            "Private API helper packaging does not preserve or prove the reviewed source payload"
        );
    }
    if (entry.helperProtocolVersion !== PRIVATE_API_HELPER_PROTOCOL_VERSION) {
        throw new NativeBinaryIntegrityError(
            "PROTOCOL_MISMATCH",
            "Private API helper protocol does not exactly match this server"
        );
    }
    return entry;
}

/**
 * Read and validate the manifest once for one daemon fork. Each method then checks one payload
 * against that fixed entry set: one lstat and one hash pass per call, nothing cached across calls.
 */
export function createNativeBinaryVerificationGeneration(manifestPath: string): NativeBinaryVerificationGeneration {
    const resourcesRoot = path.dirname(path.resolve(manifestPath));
    const manifest = parseManifest(manifestPath);
    const entriesByPath: ReadonlyMap<string, Readonly<NativeBinaryEntry>> = new Map(
        manifest.files.map(entry => [entry.path, entry])
    );
    const verifyFromGeneration = (binaryPath: string): NativeBinaryEntry =>
        verifyNativeBinaryFromGeneration(resourcesRoot, entriesByPath, binaryPath);

    return Object.freeze({
        verifyNativeBinary: verifyFromGeneration,
        verifyPrivateApiHelper: (binaryPath: string): NativeBinaryEntry =>
            applyPrivateApiHelperPolicy(verifyFromGeneration(binaryPath))
    });
}

/**
 * Check one bundled executable against the manifest packaged next to it. This is intentionally
 * synchronous: it runs only while the shell prepares a daemon fork, and no unchecked child or
 * helper path is handed to the daemon while a payload is still being read.
 */
export function verifyNativeBinary(manifestPath: string, binaryPath: string): NativeBinaryEntry {
    return createNativeBinaryVerificationGeneration(manifestPath).verifyNativeBinary(binaryPath);
}

/**
 * Apply the stricter admission policy for the helper injected into Messages. A matching digest
 * proves only that the bytes are the ones this bundle was packaged with; the manifest entry must
 * also carry the reviewed source provenance. Keep this separate from zrok/RCS, whose provenance
 * policies and protocols differ.
 */
export function verifyPrivateApiHelper(manifestPath: string, binaryPath: string): NativeBinaryEntry {
    return createNativeBinaryVerificationGeneration(manifestPath).verifyPrivateApiHelper(binaryPath);
}

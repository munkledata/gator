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
const PRIVATE_API_HELPER_MACH_O_UUID = "9FE4D0CE-0A7A-3343-AEC2-8A3E5EBF497C";
const PRIVATE_API_HELPER_SOURCE_REPOSITORY = "https://github.com/BlueBubblesApp/bluebubbles-helper.git";
const PRIVATE_API_HELPER_SOURCE_REVISION = "49514a1c4b4b1b273c0a3eab3bb329e8ed769465";
const PRIVATE_API_HELPER_SOURCE_BUNDLE_PATH =
    "provenance/bluebubbles-helper/bluebubbles-helper-49514a1c4b4b1b273c0a3eab3bb329e8ed769465.bundle";
const PRIVATE_API_HELPER_SOURCE_BUNDLE_SHA256 = "170472340e6e59f77cba24c3e137f33da1f4e18d6ce2ada818f7b6dbe95e325c";
const PRIVATE_API_HELPER_SOURCE_BINARY_SHA256 = "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3";
const PRIVATE_API_HELPER_SOURCE_BINARY_SIZE = 601_520;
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

function sameRegularFileSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return (
        right.isFile() &&
        !right.isSymbolicLink() &&
        left.nlink === BigInt(1) &&
        right.nlink === BigInt(1) &&
        right.dev === left.dev &&
        right.ino === left.ino &&
        right.size === left.size &&
        right.mtimeNs === left.mtimeNs &&
        right.ctimeNs === left.ctimeNs
    );
}

function readExactManifestBytes(descriptor: number, size: number): Buffer {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
        const count = fs.readSync(descriptor, bytes, offset, size - offset, offset);
        if (count <= 0) throw new Error("manifest ended before its captured size");
        offset += count;
    }
    return bytes;
}

function readManifestSnapshot(manifestPath: string): Buffer {
    let requestedBefore: fs.BigIntStats;
    try {
        requestedBefore = fs.lstatSync(manifestPath, { bigint: true });
    } catch {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
    if (
        !requestedBefore.isFile() ||
        requestedBefore.isSymbolicLink() ||
        requestedBefore.size > BigInt(MAX_MANIFEST_BYTES)
    ) {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest is not a bounded regular file");
    }

    let descriptor: number | null = null;
    let snapshot: Buffer | null = null;
    let integrityFailure: NativeBinaryIntegrityError | null = null;
    try {
        // Preserve compatible ancestor symlinks, then pin the canonical regular file. Darwin's
        // O_NOFOLLOW_ANY also rejects a path-component substitution between realpath and open.
        const canonicalPath = fs.realpathSync(manifestPath);
        const canonicalBefore = fs.lstatSync(canonicalPath, { bigint: true });
        if (!sameRegularFileSnapshot(requestedBefore, canonicalBefore)) {
            throw new Error("manifest changed while resolving its canonical path");
        }

        descriptor = fs.openSync(canonicalPath, boundedNoFollowReadFlags());
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (before.size > BigInt(MAX_MANIFEST_BYTES) || !sameRegularFileSnapshot(requestedBefore, before)) {
            throw new Error("manifest changed while opening");
        }

        const size = Number(before.size);
        const bytes = readExactManifestBytes(descriptor, size);
        if (fs.readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0) {
            throw new Error("manifest grew while reading");
        }
        const between = fs.fstatSync(descriptor, { bigint: true });
        if (!sameRegularFileSnapshot(before, between)) {
            throw new Error("manifest metadata changed while reading");
        }

        // A second exact read protects filesystems whose timestamps are too coarse to expose a
        // same-length rewrite. No bytes are decoded or parsed until both snapshots agree.
        const confirmation = readExactManifestBytes(descriptor, size);
        if (!confirmation.equals(bytes) || fs.readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0) {
            throw new Error("manifest bytes changed while reading");
        }
        const after = fs.fstatSync(descriptor, { bigint: true });
        const requestedAfter = fs.lstatSync(manifestPath, { bigint: true });
        const canonicalAfter = fs.lstatSync(canonicalPath, { bigint: true });
        if (
            !sameRegularFileSnapshot(before, after) ||
            !sameRegularFileSnapshot(before, requestedAfter) ||
            !sameRegularFileSnapshot(before, canonicalAfter)
        ) {
            throw new Error("manifest changed before snapshot completion");
        }
        snapshot = bytes;
    } catch (error) {
        integrityFailure =
            error instanceof NativeBinaryIntegrityError
                ? error
                : new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
    if (descriptor !== null) {
        try {
            fs.closeSync(descriptor);
        } catch {
            integrityFailure ??= new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
        }
    }
    if (integrityFailure) throw integrityFailure;
    if (snapshot === null) {
        throw new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
    return snapshot;
}

function parseManifest(manifestPath: string): NativeBinaryManifest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readManifestSnapshot(manifestPath).toString("utf8"));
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

function hashExactPayloadBytes(descriptor: number, size: number): string {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    while (offset < size) {
        const bytesRead = fs.readSync(descriptor, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (bytesRead <= 0) throw new Error("payload ended before its captured size");
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
    }
    if (fs.readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0) {
        throw new Error("payload grew while hashing");
    }
    return hash.digest("hex");
}

function verifyPayloadDigestSnapshot(
    requestedPath: string,
    canonicalPath: string,
    expectedSnapshot: fs.BigIntStats,
    entry: Readonly<NativeBinaryEntry>
): void {
    let descriptor: number | null = null;
    let integrityFailure: NativeBinaryIntegrityError | null = null;
    try {
        descriptor = fs.openSync(canonicalPath, boundedNoFollowReadFlags());
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!sameRegularFileSnapshot(expectedSnapshot, before)) {
            throw new NativeBinaryIntegrityError("PAYLOAD_NOT_REGULAR", entry.path);
        }
        if (before.size !== BigInt(entry.size)) {
            throw new NativeBinaryIntegrityError("PAYLOAD_SIZE_MISMATCH", entry.path);
        }

        const digest = hashExactPayloadBytes(descriptor, entry.size);
        const between = fs.fstatSync(descriptor, { bigint: true });
        if (!sameRegularFileSnapshot(before, between)) {
            throw new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", entry.path);
        }

        // Repeat the exact positional digest pass so a same-length rewrite cannot hide behind a
        // coarse filesystem timestamp. No verified entry is returned until both passes agree.
        const confirmation = hashExactPayloadBytes(descriptor, entry.size);
        const after = fs.fstatSync(descriptor, { bigint: true });
        const requestedAfter = fs.lstatSync(requestedPath, { bigint: true });
        const canonicalAfter = fs.lstatSync(canonicalPath, { bigint: true });
        if (
            !sameRegularFileSnapshot(before, after) ||
            !sameRegularFileSnapshot(before, requestedAfter) ||
            !sameRegularFileSnapshot(before, canonicalAfter) ||
            digest !== confirmation ||
            digest !== entry.sha256
        ) {
            throw new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", entry.path);
        }
    } catch (error) {
        integrityFailure =
            error instanceof NativeBinaryIntegrityError
                ? error
                : new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", entry.path);
    }
    if (descriptor !== null) {
        try {
            fs.closeSync(descriptor);
        } catch {
            integrityFailure ??= new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", entry.path);
        }
    }
    if (integrityFailure) throw integrityFailure;
}

function copyNativeBinaryEntry(entry: Readonly<NativeBinaryEntry>): NativeBinaryEntry {
    return {
        ...entry,
        ...(entry.architectures ? { architectures: [...entry.architectures] } : {}),
        ...(entry.sourceSignature
            ? {
                  sourceSignature: {
                      ...entry.sourceSignature,
                      ...(Array.isArray(entry.sourceSignature.entitlements)
                          ? { entitlements: [...entry.sourceSignature.entitlements] }
                          : {})
                  }
              }
            : {}),
        ...(entry.packagingPolicy
            ? {
                  packagingPolicy: {
                      ...entry.packagingPolicy,
                      ...(Array.isArray(entry.packagingPolicy.allowedTransforms)
                          ? { allowedTransforms: [...entry.packagingPolicy.allowedTransforms] }
                          : {})
                  }
              }
            : {}),
        ...(entry.packagingTransform
            ? {
                  packagingTransform: {
                      ...entry.packagingTransform,
                      ...(entry.packagingTransform.signature
                          ? {
                                signature: {
                                    ...entry.packagingTransform.signature,
                                    ...(Array.isArray(entry.packagingTransform.signature.entitlements)
                                        ? { entitlements: [...entry.packagingTransform.signature.entitlements] }
                                        : {})
                                }
                            }
                          : {}),
                      ...(entry.packagingTransform.contentProof
                          ? { contentProof: { ...entry.packagingTransform.contentProof } }
                          : {}),
                      ...(entry.packagingTransform.outerSignature
                          ? { outerSignature: { ...entry.packagingTransform.outerSignature } }
                          : {})
                  }
              }
            : {}),
        ...(entry.provenance ? { provenance: { ...entry.provenance } } : {}),
        ...(entry.securityReview ? { securityReview: { ...entry.securityReview } } : {})
    };
}

function verifyNativeBinaryFromGeneration(
    resourcesRoot: string,
    entriesByPath: ReadonlyMap<string, Readonly<NativeBinaryEntry>>,
    binaryPath: string
): NativeBinaryEntry {
    const absoluteBinary = path.resolve(binaryPath);
    const relative = path.relative(resourcesRoot, absoluteBinary);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new NativeBinaryIntegrityError("PATH_OUTSIDE_RESOURCES", "payload escaped appResources");
    }

    const manifestKey = `${MANIFEST_PATH_PREFIX}${relative.split(path.sep).join("/")}`;
    const entry = entriesByPath.get(manifestKey);
    if (!entry) {
        throw new NativeBinaryIntegrityError("PAYLOAD_UNDECLARED", manifestKey);
    }

    let requestedBefore: fs.BigIntStats;
    try {
        requestedBefore = fs.lstatSync(absoluteBinary, { bigint: true });
    } catch {
        throw new NativeBinaryIntegrityError("PAYLOAD_MISSING", manifestKey);
    }
    if (!requestedBefore.isFile() || requestedBefore.isSymbolicLink()) {
        throw new NativeBinaryIntegrityError("PAYLOAD_NOT_REGULAR", manifestKey);
    }

    let realResourcesRoot: string;
    let realBinary: string;
    let canonicalBefore: fs.BigIntStats;
    try {
        realResourcesRoot = fs.realpathSync(resourcesRoot);
        realBinary = fs.realpathSync(absoluteBinary);
        canonicalBefore = fs.lstatSync(realBinary, { bigint: true });
    } catch {
        throw new NativeBinaryIntegrityError("PAYLOAD_MISSING", manifestKey);
    }
    const realRelative = path.relative(realResourcesRoot, realBinary);
    if (
        realRelative === "" ||
        realRelative === ".." ||
        realRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRelative)
    ) {
        throw new NativeBinaryIntegrityError("PATH_OUTSIDE_RESOURCES", "payload resolved outside appResources");
    }
    if (realBinary !== path.join(realResourcesRoot, relative)) {
        throw new NativeBinaryIntegrityError("PAYLOAD_NOT_REGULAR", `${manifestKey} contains a linked path component`);
    }
    if (!sameRegularFileSnapshot(requestedBefore, canonicalBefore)) {
        throw new NativeBinaryIntegrityError("PAYLOAD_NOT_REGULAR", manifestKey);
    }
    if (requestedBefore.size !== BigInt(entry.size)) {
        throw new NativeBinaryIntegrityError("PAYLOAD_SIZE_MISMATCH", manifestKey);
    }
    verifyPayloadDigestSnapshot(absoluteBinary, realBinary, requestedBefore, entry);
    // The generation's entry set remains private and cannot be changed through a returned value.
    return copyNativeBinaryEntry(entry);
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
 * Pin one validated manifest entry set for a single caller-owned verification generation.
 * Payload bytes are still independently opened and hashed when each method is invoked.
 */
export function createNativeBinaryVerificationGeneration(manifestPath: string): NativeBinaryVerificationGeneration {
    const resourcesRoot = path.dirname(path.resolve(manifestPath));
    const manifest = parseManifest(manifestPath);
    const entriesByPath: ReadonlyMap<string, Readonly<NativeBinaryEntry>> = new Map(
        manifest.files.map(entry => [entry.path, Object.freeze(copyNativeBinaryEntry(entry))])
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
 * Verify one bundled executable against the manifest sealed into appResources.
 * This is intentionally synchronous: it runs only during shell startup and no
 * unverified child/helper path is handed to the backend while hashing is pending.
 */
export function verifyNativeBinary(manifestPath: string, binaryPath: string): NativeBinaryEntry {
    return createNativeBinaryVerificationGeneration(manifestPath).verifyNativeBinary(binaryPath);
}

/**
 * Apply the stricter execution policy for helpers injected into Apple applications. A matching
 * digest proves only that bytes match this bundle; it does not make an opaque historical binary
 * reviewable. Keep this separate from zrok/RCS, whose provenance policies and protocols differ.
 */
export function verifyPrivateApiHelper(manifestPath: string, binaryPath: string): NativeBinaryEntry {
    return createNativeBinaryVerificationGeneration(manifestPath).verifyPrivateApiHelper(binaryPath);
}

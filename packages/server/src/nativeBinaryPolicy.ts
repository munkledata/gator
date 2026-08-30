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
    helperProtocolVersion?: number;
    provenance?: { status?: string };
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
export const PRIVATE_API_HELPER_PROTOCOL_VERSION = 2;

const PRIVATE_API_PATH_PREFIX = `${MANIFEST_PATH_PREFIX}private-api/`;
const TRUSTED_HELPER_PROVENANCE = new Set(["same-commit-source", "verified-upstream-release"]);
const TRUSTED_HELPER_SECURITY_REVIEWS = new Set(["source-reviewed", "source-scanned-in-ci"]);

export class NativeBinaryIntegrityError extends Error {
    readonly code: NativeBinaryIntegrityCode;

    constructor(code: NativeBinaryIntegrityCode, detail: string) {
        super(`${code}: ${detail}`);
        this.name = "NativeBinaryIntegrityError";
        this.code = code;
    }
}

function boundedNoFollowReadFlags(): number {
    if (
        typeof fs.constants.O_NOFOLLOW !== "number" ||
        typeof fs.constants.O_NONBLOCK !== "number"
    ) {
        throw new Error("bounded no-follow reads are unavailable");
    }
    return fs.constants.O_RDONLY |
        fs.constants.O_NONBLOCK |
        (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function sameRegularFileSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return right.isFile() &&
        !right.isSymbolicLink() &&
        left.nlink === BigInt(1) &&
        right.nlink === BigInt(1) &&
        right.dev === left.dev &&
        right.ino === left.ino &&
        right.size === left.size &&
        right.mtimeNs === left.mtimeNs &&
        right.ctimeNs === left.ctimeNs;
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
        if (
            before.size > BigInt(MAX_MANIFEST_BYTES) ||
            !sameRegularFileSnapshot(requestedBefore, before)
        ) {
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
        if (
            !confirmation.equals(bytes) ||
            fs.readSync(descriptor, Buffer.alloc(1), 0, 1, size) !== 0
        ) {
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
        integrityFailure = error instanceof NativeBinaryIntegrityError
            ? error
            : new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
    }
    if (descriptor !== null) {
        try {
            fs.closeSync(descriptor);
        } catch {
            integrityFailure ??=
                new NativeBinaryIntegrityError("MANIFEST_INVALID", "manifest cannot be read");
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
        typeof parsed !== "object" || parsed === null ||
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
            typeof entry.product !== "string" || entry.product.length === 0 ||
            typeof entry.version !== "string" || entry.version.length === 0 ||
            !Number.isSafeInteger(entry.size) || entry.size <= 0 ||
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
        const bytesRead = fs.readSync(
            descriptor,
            buffer,
            0,
            Math.min(buffer.length, size - offset),
            offset
        );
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
        integrityFailure = error instanceof NativeBinaryIntegrityError
            ? error
            : new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", entry.path);
    }
    if (descriptor !== null) {
        try {
            fs.closeSync(descriptor);
        } catch {
            integrityFailure ??=
                new NativeBinaryIntegrityError("PAYLOAD_HASH_MISMATCH", entry.path);
        }
    }
    if (integrityFailure) throw integrityFailure;
}

function copyNativeBinaryEntry(entry: Readonly<NativeBinaryEntry>): NativeBinaryEntry {
    return {
        ...entry,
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
    if (
        !entry.path.startsWith(PRIVATE_API_PATH_PREFIX) ||
        !TRUSTED_HELPER_PROVENANCE.has(entry.provenance?.status ?? "") ||
        !TRUSTED_HELPER_SECURITY_REVIEWS.has(entry.securityReview?.status ?? "")
    ) {
        throw new NativeBinaryIntegrityError(
            "PROVENANCE_UNTRUSTED",
            "Private API helper is not backed by reviewed source provenance"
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
export function createNativeBinaryVerificationGeneration(
    manifestPath: string
): NativeBinaryVerificationGeneration {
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

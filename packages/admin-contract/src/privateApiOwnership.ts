/**
 * Durable, path-free evidence that one Gator daemon generation created the fixed Private API
 * artifacts for a Messages or FaceTime role. Paths and handshake secrets are deliberately absent:
 * the owning process maps each fixed role to its reviewed local paths.
 */
export const PRIVATE_API_OWNERSHIP_RECEIPT_VERSION = 2 as const;
export const PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES = 4 * 1024;

export const PRIVATE_API_OWNERSHIP_ROLES = ["messages", "facetime"] as const;
export type PrivateApiOwnershipRole = (typeof PRIVATE_API_OWNERSHIP_ROLES)[number];

/** BigInt filesystem metadata serialized as canonical, unsigned decimal strings. */
export interface PrivateApiArtifactIdentity {
    readonly dev: string;
    /** Persistent volume UUID for v2; v1 identities remain strictly device-bound. */
    readonly volumeUuid?: string;
    readonly ino: string;
    readonly uid: string;
    readonly mode: string;
    readonly nlink: string;
    readonly size: string;
    readonly birthtimeNs: string;
}

export interface PrivateApiHandshakeIdentity extends PrivateApiArtifactIdentity {
    /** SHA-256 of the exact canonical handshake JSON bytes; never the secret itself. */
    readonly sha256: string;
}

export interface PrivateApiOwnershipReceipt {
    readonly version: 1 | typeof PRIVATE_API_OWNERSHIP_RECEIPT_VERSION;
    readonly role: PrivateApiOwnershipRole;
    readonly socket: PrivateApiArtifactIdentity;
    /** Null during the bounded interval after the listener is owned but before rendezvous publish. */
    readonly handshake: PrivateApiHandshakeIdentity | null;
}

const UNSIGNED_DECIMAL_RE = /^(?:0|[1-9][0-9]{0,39})$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const VOLUME_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

export function isPrivateApiVolumeUuid(value: unknown): value is string {
    return (
        typeof value === "string" && VOLUME_UUID_RE.test(value) &&
        value !== "00000000-0000-0000-0000-000000000000"
    );
}

/** Device numbers may change at reboot; only a proven v2 volume UUID replaces that binding. */
export function matchesPrivateApiArtifactIdentity(
    expected: PrivateApiArtifactIdentity,
    actual: PrivateApiArtifactIdentity
): boolean {
    return (
        (expected.volumeUuid === undefined
            ? expected.dev === actual.dev
            : isPrivateApiVolumeUuid(expected.volumeUuid) && expected.volumeUuid === actual.volumeUuid) &&
        expected.ino === actual.ino && expected.uid === actual.uid &&
        expected.mode === actual.mode && expected.nlink === actual.nlink &&
        expected.size === actual.size && expected.birthtimeNs === actual.birthtimeNs
    );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === expected.length && actual.every(key => expected.includes(key));
}

function isRole(value: unknown): value is PrivateApiOwnershipRole {
    return value === "messages" || value === "facetime";
}

function isUnsignedDecimal(value: unknown): value is string {
    return typeof value === "string" && UNSIGNED_DECIMAL_RE.test(value);
}

function parseArtifactIdentity(value: unknown, version: 1 | 2): PrivateApiArtifactIdentity | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, [
            "dev", "ino", "uid", "mode", "nlink", "size", "birthtimeNs",
            ...(version === 2 ? ["volumeUuid"] : [])
        ]) ||
        (version === 2 && !isPrivateApiVolumeUuid(value.volumeUuid)) ||
        !isUnsignedDecimal(value.dev) ||
        !isUnsignedDecimal(value.ino) ||
        !isUnsignedDecimal(value.uid) ||
        !isUnsignedDecimal(value.mode) ||
        !isUnsignedDecimal(value.nlink) ||
        !isUnsignedDecimal(value.size) ||
        !isUnsignedDecimal(value.birthtimeNs)
    ) {
        return undefined;
    }
    return {
        dev: value.dev,
        ...(version === 2 ? { volumeUuid: value.volumeUuid as string } : {}),
        ino: value.ino,
        uid: value.uid,
        mode: value.mode,
        nlink: value.nlink,
        size: value.size,
        birthtimeNs: value.birthtimeNs
    };
}

function parseHandshakeIdentity(value: unknown, version: 1 | 2): PrivateApiHandshakeIdentity | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, [
            "dev",
            "ino",
            "uid",
            "mode",
            "nlink",
            "size",
            "birthtimeNs",
            ...(version === 2 ? ["volumeUuid"] : []),
            "sha256"
        ]) ||
        typeof value.sha256 !== "string" ||
        !SHA256_RE.test(value.sha256)
    ) {
        return undefined;
    }
    const identity = parseArtifactIdentity(
        {
            dev: value.dev,
            ...(version === 2 ? { volumeUuid: value.volumeUuid } : {}),
            ino: value.ino,
            uid: value.uid,
            mode: value.mode,
            nlink: value.nlink,
            size: value.size,
            birthtimeNs: value.birthtimeNs
        },
        version
    );
    return identity ? { ...identity, sha256: value.sha256 } : undefined;
}

export function parsePrivateApiOwnershipReceipt(
    value: unknown,
    expectedRole?: PrivateApiOwnershipRole
): PrivateApiOwnershipReceipt | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, ["version", "role", "socket", "handshake"]) ||
        (value.version !== 1 && value.version !== PRIVATE_API_OWNERSHIP_RECEIPT_VERSION) ||
        !isRole(value.role) ||
        (expectedRole !== undefined && value.role !== expectedRole)
    ) {
        return undefined;
    }
    const socket = parseArtifactIdentity(value.socket, value.version);
    const handshake = value.handshake === null
        ? null
        : parseHandshakeIdentity(value.handshake, value.version);
    if (!socket || handshake === undefined) return undefined;
    return {
        version: value.version,
        role: value.role,
        socket,
        handshake
    };
}

/** Serialize in one fixed key order so receipt bytes can themselves be verified exactly. */
export function serializePrivateApiOwnershipReceipt(
    value: PrivateApiOwnershipReceipt
): string {
    const parsed = parsePrivateApiOwnershipReceipt(value, value.role);
    if (!parsed) throw new Error("private API ownership receipt is invalid");
    const serialized = `${JSON.stringify(parsed)}\n`;
    if (new TextEncoder().encode(serialized).byteLength > PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES) {
        throw new Error("private API ownership receipt is too large");
    }
    return serialized;
}

export function parsePrivateApiOwnershipReceiptJson(
    contents: string,
    expectedRole: PrivateApiOwnershipRole
): PrivateApiOwnershipReceipt | undefined {
    if (new TextEncoder().encode(contents).byteLength > PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES) {
        return undefined;
    }
    try {
        const parsed = parsePrivateApiOwnershipReceipt(JSON.parse(contents), expectedRole);
        if (!parsed || serializePrivateApiOwnershipReceipt(parsed) !== contents) return undefined;
        return parsed;
    } catch {
        return undefined;
    }
}

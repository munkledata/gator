/**
 * Durable, path-free evidence that one Gator daemon generation created the fixed Private API
 * artifacts for a Messages or FaceTime role. Paths and handshake secrets are deliberately absent:
 * the owning process maps each fixed role to its reviewed local paths.
 */
export const PRIVATE_API_OWNERSHIP_RECEIPT_VERSION = 1 as const;
export const PRIVATE_API_OWNERSHIP_RECEIPT_MAX_BYTES = 4 * 1024;

export const PRIVATE_API_OWNERSHIP_ROLES = ["messages", "facetime"] as const;
export type PrivateApiOwnershipRole = (typeof PRIVATE_API_OWNERSHIP_ROLES)[number];

/** BigInt filesystem metadata serialized as canonical, unsigned decimal strings. */
export interface PrivateApiArtifactIdentity {
    readonly dev: string;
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
    readonly version: typeof PRIVATE_API_OWNERSHIP_RECEIPT_VERSION;
    readonly role: PrivateApiOwnershipRole;
    readonly socket: PrivateApiArtifactIdentity;
    /** Null during the bounded interval after the listener is owned but before rendezvous publish. */
    readonly handshake: PrivateApiHandshakeIdentity | null;
}

const UNSIGNED_DECIMAL_RE = /^(?:0|[1-9][0-9]{0,39})$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;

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

function parseArtifactIdentity(value: unknown): PrivateApiArtifactIdentity | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, ["dev", "ino", "uid", "mode", "nlink", "size", "birthtimeNs"]) ||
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
        ino: value.ino,
        uid: value.uid,
        mode: value.mode,
        nlink: value.nlink,
        size: value.size,
        birthtimeNs: value.birthtimeNs
    };
}

function parseHandshakeIdentity(value: unknown): PrivateApiHandshakeIdentity | undefined {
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
            "sha256"
        ]) ||
        typeof value.sha256 !== "string" ||
        !SHA256_RE.test(value.sha256)
    ) {
        return undefined;
    }
    const identity = parseArtifactIdentity({
        dev: value.dev,
        ino: value.ino,
        uid: value.uid,
        mode: value.mode,
        nlink: value.nlink,
        size: value.size,
        birthtimeNs: value.birthtimeNs
    });
    return identity ? { ...identity, sha256: value.sha256 } : undefined;
}

export function parsePrivateApiOwnershipReceipt(
    value: unknown,
    expectedRole?: PrivateApiOwnershipRole
): PrivateApiOwnershipReceipt | undefined {
    if (
        !isPlainRecord(value) ||
        !hasExactKeys(value, ["version", "role", "socket", "handshake"]) ||
        value.version !== PRIVATE_API_OWNERSHIP_RECEIPT_VERSION ||
        !isRole(value.role) ||
        (expectedRole !== undefined && value.role !== expectedRole)
    ) {
        return undefined;
    }
    const socket = parseArtifactIdentity(value.socket);
    const handshake = value.handshake === null
        ? null
        : parseHandshakeIdentity(value.handshake);
    if (!socket || handshake === undefined) return undefined;
    return {
        version: PRIVATE_API_OWNERSHIP_RECEIPT_VERSION,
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

/**
 * Canonical identity bytes for the final authenticated per-device push envelope.
 *
 * This module deliberately defines only the protocol contract. Runtime FCM delivery selects V3
 * only after capability negotiation and an exact registration acknowledgement; V2 remains an
 * explicit migration-compatibility scheme.
 *
 * Wire format (all integers unsigned, big-endian):
 *
 *   magic(8) | version(1) | fieldCount(1) |
 *   repeated fieldCount times: tag(1) | length(2) | value(length)
 *
 * Fields must appear once in the exact order below. UUID values are their 16 raw bytes. Text is
 * strict UTF-8. Timestamps are 8-byte Unix milliseconds. The separate message-presence field makes
 * absence different from an empty identifier. Exact field count, tags, lengths, and end-of-input
 * make duplicate, reordered, unknown, and trailing data non-canonical.
 */

export const FCM_PUSH_ENCRYPTION_TYPE_V3 = "AEAD_GCM_V3_IDENTITY" as const;
export const FCM_PUSH_ENVELOPE_IDENTITY_VERSION = 3 as const;
export const FCM_PUSH_KEY_ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1_000 + 5 * 60 * 1_000;
export const FCM_PUSH_EVENT_TYPE_MAX_UTF8_BYTES = 64;
export const FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES = 1_024;
export const FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS = 24 * 60 * 60 * 1_000;

const MAGIC = Uint8Array.of(0x47, 0x54, 0x52, 0x50, 0x55, 0x53, 0x48, 0x00); // "GTRPUSH\0"
const FIELD_COUNT = 9;
const UUID_BYTES = 16;
const TIMESTAMP_BYTES = 8;
const BIGINT_BYTE_MASK = BigInt(0xff);
const BIGINT_BYTE_SHIFT = BigInt(8);
const BIGINT_ZERO = BigInt(0);
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_EVENT_TYPE = /^[a-z][a-z0-9-]*$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const TAG = {
    eventType: 1,
    serverInstallationId: 2,
    principalId: 3,
    deviceId: 4,
    occurrenceId: 5,
    messagePresent: 6,
    messageId: 7,
    issuedAt: 8,
    expiresAt: 9
} as const;

/** Registration extension sent only after the server advertises the exact V3 capability. */
export interface FcmPushEncryptionRegistrationV3 {
    readonly type: typeof FCM_PUSH_ENCRYPTION_TYPE_V3;
    /** Canonical unpadded base64url encoding of exactly 32 random bytes. */
    readonly key: string;
    /** Present only when replacing an already-active V3 key. */
    readonly rotation?: {
        /** Stable UUID reused with the candidate key until its acknowledgement is durable. */
        readonly id: string;
        /** Last server-acknowledged key version; prevents stale retries from rolling a key back. */
        readonly previousKeyVersion: number;
    };
}

/** Stable scoped identities acknowledged when a V3 device key is durably enrolled. */
export interface FcmPushEncryptionRegistrationIdentityV3 {
    /** Stable random installation UUID persisted by the server; a URL origin is not this identity. */
    readonly serverInstallationId: string;
    /** UUID of the scoped credential that authenticated the receiving client. */
    readonly principalId: string;
    /** Exact push-row UUID, explicitly bound by the server to the scoped credential's device id. */
    readonly deviceId: string;
}

/**
 * Successful V3 result returned only after the key and all identity bindings commit.
 * `id` MUST equal `pushEncryptionIdentity.deviceId`; clients reject the whole acknowledgement when
 * they differ, when any identity is not a canonical lowercase UUIDv4, or when the type is not V3.
 */
export interface FcmPushEncryptionRegistrationResultV3 {
    readonly id: string;
    readonly pushEncryptionType: typeof FCM_PUSH_ENCRYPTION_TYPE_V3;
    readonly pushEncryptionIdentity: FcmPushEncryptionRegistrationIdentityV3;
    /** Monotonic version of the current key for this exact scoped device. */
    readonly pushEncryptionKeyVersion: number;
    /** Echoed for an accepted rotation and persisted so a lost response is idempotent. */
    readonly pushEncryptionRotationId?: string;
    /** Exclusive client-side deadline for accepting the immediately previous key. */
    readonly pushEncryptionPreviousKeyExpiresAt?: number;
}

/** One shared runtime rule for registration acknowledgements and authenticated envelope identity. */
export function isCanonicalFcmPushUuidV4(value: unknown): value is string {
    return typeof value === "string" && CANONICAL_UUID_V4.test(value);
}

export interface FcmPushEnvelopeIdentityV3 extends FcmPushEncryptionRegistrationIdentityV3 {
    readonly version: typeof FCM_PUSH_ENVELOPE_IDENTITY_VERSION;
    /** Closed server event name; canonical lowercase ASCII is used on the wire. */
    readonly eventType: string;
    /** Cryptographically random UUID created once for the logical server event. */
    readonly occurrenceId: string;
    /** Canonical application message id when the event owns one; absent for non-message events. */
    readonly messageId?: string;
    /** Server issue time as a non-negative safe Unix-millisecond integer. */
    readonly issuedAt: number;
    /** Exclusive expiry, after issue time and no more than 24 hours later. */
    readonly expiresAt: number;
}

function protocolError(reason: string): Error {
    return new Error(`invalid FCM push envelope identity: ${reason}`);
}

function strictUtf8(value: string, label: string, maximumBytes: number): Uint8Array {
    if (typeof value !== "string" || value.includes("\0")) throw protocolError(label);
    const bytes = textEncoder.encode(value);
    if (bytes.length === 0 || bytes.length > maximumBytes) throw protocolError(label);
    // TextEncoder replaces unpaired UTF-16 surrogates. A round-trip is the portable way to reject
    // those non-scalar strings instead of silently assigning them another canonical spelling.
    if (textDecoder.decode(bytes) !== value) throw protocolError(label);
    return bytes;
}

function eventTypeBytes(value: string): Uint8Array {
    const bytes = strictUtf8(value, "event type", FCM_PUSH_EVENT_TYPE_MAX_UTF8_BYTES);
    if (!CANONICAL_EVENT_TYPE.test(value)) throw protocolError("event type");
    return bytes;
}

function uuidBytes(value: string, label: string): Uint8Array {
    if (!isCanonicalFcmPushUuidV4(value)) throw protocolError(label);
    const hex = value.replaceAll("-", "");
    const bytes = new Uint8Array(UUID_BYTES);
    for (let index = 0; index < UUID_BYTES; index += 1) {
        bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
}

function canonicalUuid(bytes: Uint8Array, label: string): string {
    if (bytes.length !== UUID_BYTES) throw protocolError(label);
    const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
    const value = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (!isCanonicalFcmPushUuidV4(value)) throw protocolError(label);
    return value;
}

function timestampBytes(value: number, label: string): Uint8Array {
    if (!Number.isSafeInteger(value) || value < 0) throw protocolError(label);
    let remaining = BigInt(value);
    const bytes = new Uint8Array(TIMESTAMP_BYTES);
    for (let index = TIMESTAMP_BYTES - 1; index >= 0; index -= 1) {
        bytes[index] = Number(remaining & BIGINT_BYTE_MASK);
        remaining >>= BIGINT_BYTE_SHIFT;
    }
    return bytes;
}

function timestampFromBytes(bytes: Uint8Array, label: string): number {
    if (bytes.length !== TIMESTAMP_BYTES) throw protocolError(label);
    let value = BIGINT_ZERO;
    for (const byte of bytes) value = (value << BIGINT_BYTE_SHIFT) | BigInt(byte);
    if (value > MAX_SAFE_INTEGER_BIGINT) throw protocolError(label);
    return Number(value);
}

function assertLifetime(issuedAt: number, expiresAt: number): void {
    if (expiresAt <= issuedAt || expiresAt - issuedAt > FCM_PUSH_ENVELOPE_MAX_LIFETIME_MS) {
        throw protocolError("expiry");
    }
}

function field(tag: number, value: Uint8Array): Uint8Array {
    if (value.length > 0xffff) throw protocolError("field length");
    const encoded = new Uint8Array(3 + value.length);
    encoded[0] = tag;
    encoded[1] = value.length >>> 8;
    encoded[2] = value.length & 0xff;
    encoded.set(value, 3);
    return encoded;
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const output = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        output.set(part, offset);
        offset += part.length;
    }
    return output;
}

/** Encode the exact bytes that the final AES-GCM envelope will authenticate as additional data. */
export function encodeFcmPushEnvelopeIdentityV3(identity: FcmPushEnvelopeIdentityV3): Uint8Array {
    if (identity.version !== FCM_PUSH_ENVELOPE_IDENTITY_VERSION) throw protocolError("version");
    const hasMessageId = identity.messageId !== undefined;
    const message = hasMessageId
        ? strictUtf8(identity.messageId, "message id", FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES)
        : new Uint8Array();
    const issuedAt = timestampBytes(identity.issuedAt, "issue time");
    const expiresAt = timestampBytes(identity.expiresAt, "expiry");
    assertLifetime(identity.issuedAt, identity.expiresAt);

    return concatenate([
        MAGIC,
        Uint8Array.of(FCM_PUSH_ENVELOPE_IDENTITY_VERSION, FIELD_COUNT),
        field(TAG.eventType, eventTypeBytes(identity.eventType)),
        field(TAG.serverInstallationId, uuidBytes(identity.serverInstallationId, "server installation id")),
        field(TAG.principalId, uuidBytes(identity.principalId, "principal id")),
        field(TAG.deviceId, uuidBytes(identity.deviceId, "device id")),
        field(TAG.occurrenceId, uuidBytes(identity.occurrenceId, "occurrence id")),
        field(TAG.messagePresent, Uint8Array.of(hasMessageId ? 1 : 0)),
        field(TAG.messageId, message),
        field(TAG.issuedAt, issuedAt),
        field(TAG.expiresAt, expiresAt)
    ]);
}

class IdentityReader {
    #offset = 0;

    constructor(private readonly bytes: Uint8Array) {}

    take(length: number, label: string): Uint8Array {
        if (!Number.isSafeInteger(length) || length < 0 || this.#offset + length > this.bytes.length) {
            throw protocolError(label);
        }
        const value = this.bytes.subarray(this.#offset, this.#offset + length);
        this.#offset += length;
        return value;
    }

    byte(label: string): number {
        return this.take(1, label)[0]!;
    }

    tagged(expectedTag: number, label: string): Uint8Array {
        if (this.byte(`${label} tag`) !== expectedTag) throw protocolError(`${label} tag`);
        const length = (this.byte(`${label} length`) << 8) | this.byte(`${label} length`);
        return this.take(length, label);
    }

    done(): boolean {
        return this.#offset === this.bytes.length;
    }
}

function strictDecodedText(bytes: Uint8Array, label: string, maximumBytes: number): string {
    if (bytes.length === 0 || bytes.length > maximumBytes) throw protocolError(label);
    let value: string;
    try {
        value = textDecoder.decode(bytes);
    } catch {
        throw protocolError(label);
    }
    if (value.includes("\0") || !equalBytes(textEncoder.encode(value), bytes)) throw protocolError(label);
    return value;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Decode only the one canonical field order and reject all extra, missing, or malformed bytes. */
export function decodeFcmPushEnvelopeIdentityV3(bytes: Uint8Array): FcmPushEnvelopeIdentityV3 {
    if (!(bytes instanceof Uint8Array)) throw protocolError("input");
    const reader = new IdentityReader(bytes);
    if (!equalBytes(reader.take(MAGIC.length, "magic"), MAGIC)) throw protocolError("magic");
    if (reader.byte("version") !== FCM_PUSH_ENVELOPE_IDENTITY_VERSION) throw protocolError("version");
    if (reader.byte("field count") !== FIELD_COUNT) throw protocolError("field count");

    const eventType = strictDecodedText(
        reader.tagged(TAG.eventType, "event type"),
        "event type",
        FCM_PUSH_EVENT_TYPE_MAX_UTF8_BYTES
    );
    if (!CANONICAL_EVENT_TYPE.test(eventType)) throw protocolError("event type");
    const serverInstallationId = canonicalUuid(
        reader.tagged(TAG.serverInstallationId, "server installation id"),
        "server installation id"
    );
    const principalId = canonicalUuid(reader.tagged(TAG.principalId, "principal id"), "principal id");
    const deviceId = canonicalUuid(reader.tagged(TAG.deviceId, "device id"), "device id");
    const occurrenceId = canonicalUuid(reader.tagged(TAG.occurrenceId, "occurrence id"), "occurrence id");
    const messagePresence = reader.tagged(TAG.messagePresent, "message presence");
    if (messagePresence.length !== 1 || (messagePresence[0] !== 0 && messagePresence[0] !== 1)) {
        throw protocolError("message presence");
    }
    const messageBytes = reader.tagged(TAG.messageId, "message id");
    let messageId: string | undefined;
    if (messagePresence[0] === 0) {
        if (messageBytes.length !== 0) throw protocolError("message id");
    } else {
        messageId = strictDecodedText(messageBytes, "message id", FCM_PUSH_MESSAGE_ID_MAX_UTF8_BYTES);
    }
    const issuedAt = timestampFromBytes(reader.tagged(TAG.issuedAt, "issue time"), "issue time");
    const expiresAt = timestampFromBytes(reader.tagged(TAG.expiresAt, "expiry"), "expiry");
    if (!reader.done()) throw protocolError("trailing data");
    assertLifetime(issuedAt, expiresAt);

    return {
        version: FCM_PUSH_ENVELOPE_IDENTITY_VERSION,
        eventType,
        serverInstallationId,
        principalId,
        deviceId,
        occurrenceId,
        ...(messageId === undefined ? {} : { messageId }),
        issuedAt,
        expiresAt
    };
}

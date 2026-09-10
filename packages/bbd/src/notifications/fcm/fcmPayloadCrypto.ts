import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
    encodeFcmPushEnvelopeIdentityV3,
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3,
    FCM_PUSH_ENVELOPE_IDENTITY_VERSION,
    type FcmPushEnvelopeIdentityV3
} from "@bluebubbles/protocol";

/**
 * Encrypt an FCM data-payload body with the random 256-bit key owned by that device. The
 * server receives this key during versioned device registration and keeps its persisted copy
 * inside the existing Keychain-backed envelope vault.
 *
 * Scheme `AEAD_GCM_V2_DEVICE` (AES-256-GCM):
 *   - key    = the exact registered 32 random bytes (no password KDF)
 *   - frame  = version(2) ‖ iv(12) ‖ tag(16) ‖ ciphertext, then standard base64
 *   - AAD    = the plaintext FCM event `type`, binding routing metadata to the ciphertext
 *
 * Scheme `AEAD_GCM_V3_IDENTITY` keeps the same per-device AES key but authenticates the strict
 * protocol identity bytes (installation/principal/device/occurrence/lifetime/message binding) and
 * carries those bytes in the length-prefixed V3 frame.
 *
 * Devices that have not enrolled this version receive routing metadata only. The server never
 * falls back to the retired fast password-derived format.
 */

export const FCM_ENCRYPTION_TYPE = FCM_PUSH_ENCRYPTION_TYPE;
export const FCM_ENCRYPTION_TYPE_V3 = FCM_PUSH_ENCRYPTION_TYPE_V3;
export type FcmPushEncryptionType = typeof FCM_PUSH_ENCRYPTION_TYPE | typeof FCM_PUSH_ENCRYPTION_TYPE_V3;
export interface FcmPushEncryptionKeyMaterial {
    type: FcmPushEncryptionType;
    key: string;
}
export const FCM_PUSH_ENCRYPTION_KEY_BYTES = 32;
export const FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH = 43;
const FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX = "gator:fcm-push-key:";
const FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V2 = `${FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX}${FCM_ENCRYPTION_TYPE}:`;
const FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V3 = `${FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX}${FCM_ENCRYPTION_TYPE_V3}:`;
export const FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES =
    FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V3.length + FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH;

const VERSION_V2 = 0x02;
const VERSION_V3 = FCM_PUSH_ENVELOPE_IDENTITY_VERSION;
const IV_LEN = 12;
const TAG_LEN = 16;
const AAD_LENGTH_BYTES = 2;

/** True only for canonical unpadded base64url encoding of exactly 32 bytes. */
export function isCanonicalFcmPushEncryptionKey(value: unknown): value is string {
    if (typeof value !== "string" || value.length !== FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH) return false;
    const decoded = Buffer.from(value, "base64url");
    return decoded.length === FCM_PUSH_ENCRYPTION_KEY_BYTES && decoded.toString("base64url") === value;
}

/** Add a fixed purpose/version label before the shared vault encrypts this key. */
export function serializeFcmPushEncryptionKey(
    keyBase64url: string,
    type: FcmPushEncryptionType = FCM_ENCRYPTION_TYPE
): string {
    if (!isCanonicalFcmPushEncryptionKey(keyBase64url)) {
        throw new Error("invalid FCM device push-encryption key");
    }
    const prefix =
        type === FCM_ENCRYPTION_TYPE
            ? FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V2
            : type === FCM_ENCRYPTION_TYPE_V3
              ? FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V3
              : null;
    if (prefix === null) throw new Error("invalid FCM push-encryption type");
    return prefix + keyBase64url;
}

/** Admit only a vault plaintext created for this exact purpose and one supported wire version. */
export function parseSerializedFcmPushEncryptionKeyMaterial(value: unknown): FcmPushEncryptionKeyMaterial | null {
    if (typeof value !== "string") return null;
    for (const [type, prefix] of [
        [FCM_ENCRYPTION_TYPE, FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V2],
        [FCM_ENCRYPTION_TYPE_V3, FCM_PUSH_ENCRYPTION_KEY_STORAGE_PREFIX_V3]
    ] as const) {
        if (value.length !== prefix.length + FCM_PUSH_ENCRYPTION_KEY_ENCODED_LENGTH) continue;
        if (!value.startsWith(prefix)) continue;
        const key = value.slice(prefix.length);
        return isCanonicalFcmPushEncryptionKey(key) ? { type, key } : null;
    }
    return null;
}

/** Historical V2-only helper; it deliberately refuses to erase a V3 key's scheme. */
export function parseSerializedFcmPushEncryptionKey(value: unknown): string | null {
    const material = parseSerializedFcmPushEncryptionKeyMaterial(value);
    return material?.type === FCM_ENCRYPTION_TYPE ? material.key : null;
}

function decodePushKey(keyBase64url: string): Buffer {
    if (!isCanonicalFcmPushEncryptionKey(keyBase64url)) {
        throw new Error("invalid FCM device push-encryption key");
    }
    return Buffer.from(keyBase64url, "base64url");
}

/** Encrypt a JSON string into the V2 frame a key-aware client decrypts. */
export function encryptFcmPayload(plaintextJson: string, keyBase64url: string, eventType: string): string {
    const iv = randomBytes(IV_LEN);
    const key = decodePushKey(keyBase64url);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
    cipher.setAAD(Buffer.from(eventType, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([VERSION_V2]), iv, tag, ciphertext]).toString("base64");
}

export type FcmPushEnvelopeContextV3 = Omit<FcmPushEnvelopeIdentityV3, "version" | "eventType">;

/**
 * Encrypt a JSON string into the identity-bound V3 frame. The event type is accepted separately
 * from the remaining context so the exact plaintext outer routing value is necessarily the one
 * authenticated by the protocol codec.
 */
export function encryptFcmPayloadV3(
    plaintextJson: string,
    keyBase64url: string,
    eventType: string,
    context: FcmPushEnvelopeContextV3
): string {
    const aad = Buffer.from(
        encodeFcmPushEnvelopeIdentityV3({
            version: FCM_PUSH_ENVELOPE_IDENTITY_VERSION,
            eventType,
            ...context
        })
    );
    if (aad.length > 0xffff) throw new Error("FCM V3 identity is too large");

    const iv = randomBytes(IV_LEN);
    const cipher = createCipheriv("aes-256-gcm", decodePushKey(keyBase64url), iv, {
        authTagLength: TAG_LEN
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
    const aadLength = Buffer.allocUnsafe(AAD_LENGTH_BYTES);
    aadLength.writeUInt16BE(aad.length);
    return Buffer.concat([Buffer.from([VERSION_V3]), aadLength, aad, iv, cipher.getAuthTag(), ciphertext]).toString(
        "base64"
    );
}

/**
 * Decrypt a V2 frame. Production only encrypts; this narrow inverse also documents the client
 * contract and supports final conformance verification without retaining the V1 password KDF.
 */
export function decryptFcmPayload(b64: string, keyBase64url: string, eventType: string): string {
    const buf = Buffer.from(b64, "base64");
    if (buf.length < 1 + IV_LEN + TAG_LEN) throw new Error("frame too short");
    if (buf[0] !== VERSION_V2) throw new Error(`unsupported frame version ${buf[0]}`);
    let o = 1;
    const iv = buf.subarray(o, (o += IV_LEN));
    const tag = buf.subarray(o, (o += TAG_LEN));
    const ciphertext = buf.subarray(o);
    const decipher = createDecipheriv("aes-256-gcm", decodePushKey(keyBase64url), iv, {
        authTagLength: TAG_LEN
    });
    decipher.setAAD(Buffer.from(eventType, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Authenticated encryption for secrets too large for the macOS Keychain.
 *
 * WHY THIS EXISTS. `MacKeychainSecretStore` cannot hold more than 96 bytes — `security` reads the
 * value with `getpass(3)`, which caps at 128 characters, discards the rest, and still exits 0 (see
 * that class's doc comment). The FCM service-account key is ~1.7 KB, so it could never be vaulted
 * and fell back to plaintext in `config.db`.
 *
 * THE SHAPE OF THE FIX. The Keychain holds one small thing it CAN hold — a 32-byte data key, 44
 * characters once base64'd — and the large secret is stored beside the config as ciphertext. In one
 * sentence: **the keychain holds the key, the database holds the locked box.** An attacker who
 * reads `config.db` (a file backup, a stray copy, another local account) gets ciphertext; without
 * the Keychain item it is useless.
 *
 * AES-256-GCM, from `node:crypto` — no new dependency, and the same "hand-roll it on node:crypto"
 * approach the ACME client already takes. GCM is authenticated: tampering with the ciphertext makes
 * `unwrap` throw rather than silently returning corrupted bytes, which matters because the caller
 * uses a failed unwrap as "this secret is unavailable" and must never mistake garbage for a key.
 */

/** AES-256 key length. Base64 = 44 chars, comfortably inside the Keychain's 96-byte ceiling. */
export const DATA_KEY_BYTES = 32;

/**
 * Narrow process-local capability for consumers that need the same Keychain-backed data key as
 * the configuration vault without ever receiving that key. Implementations must fail closed when
 * the key is unavailable and must authenticate envelopes before returning plaintext.
 */
export interface SecretEnvelopeVault {
    seal(plaintext: string): string;
    open(envelope: string): string;
}

/** GCM's standard nonce length. Never reused — a fresh random IV per wrap. */
const IV_BYTES = 12;

/** GCM authentication tag length. */
const TAG_BYTES = 16;

/** Envelope format marker. Present so a future format can be introduced without ambiguity. */
const V1 = "v1";

function base64Length(byteLength: number): number {
    return 4 * Math.ceil(byteLength / 3);
}

/** Maximum ASCII byte length produced by the current envelope format for a plaintext byte cap. */
export function maximumSecretEnvelopeStorageBytes(maxPlaintextBytes: number): number {
    return (
        V1.length +
        3 +
        base64Length(IV_BYTES) +
        base64Length(maxPlaintextBytes) +
        base64Length(TAG_BYTES)
    );
}

/** Generate a fresh data key. */
export function generateDataKey(): string {
    return randomBytes(DATA_KEY_BYTES).toString("base64");
}

function decodeKey(keyB64: string): Buffer {
    const key = Buffer.from(keyB64, "base64");
    if (key.length !== DATA_KEY_BYTES) {
        throw new Error(`invalid data key: expected ${DATA_KEY_BYTES} bytes, got ${key.length}`);
    }
    return key;
}

/**
 * Encrypt `plaintext` under `keyB64`, returning `v1.<iv>.<ciphertext>.<tag>` (all base64url-free
 * standard base64, dot-delimited — base64 never contains a dot, so the split is unambiguous).
 */
export function wrap(plaintext: string, keyB64: string): string {
    const key = decodeKey(keyB64);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [V1, iv.toString("base64"), ct.toString("base64"), tag.toString("base64")].join(".");
}

/**
 * Decrypt an envelope produced by {@link wrap}. Throws on any tampering, truncation, wrong key, or
 * malformed input — callers MUST treat a throw as "unavailable" and leave the stored value alone,
 * never overwrite it. Silently returning a wrong value here would corrupt a credential.
 */
export function unwrap(envelope: string, keyB64: string): string {
    const parts = envelope.split(".");
    if (parts.length !== 4 || parts[0] !== V1) {
        throw new Error("malformed secret envelope (expected v1.<iv>.<ct>.<tag>)");
    }
    const key = decodeKey(keyB64);
    const iv = Buffer.from(parts[1]!, "base64");
    const ct = Buffer.from(parts[2]!, "base64");
    const tag = Buffer.from(parts[3]!, "base64");
    if (iv.length !== IV_BYTES) throw new Error("malformed secret envelope (bad iv length)");
    if (tag.length !== TAG_BYTES) throw new Error("malformed secret envelope (bad tag length)");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    // `final()` throws if the tag doesn't verify — that IS the tamper check.
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/** Whether a stored string looks like one of our envelopes (vs. a legacy plaintext value). */
export function isEnvelope(v: unknown): v is string {
    return typeof v === "string" && v.startsWith(`${V1}.`) && v.split(".").length === 4;
}

/**
 * Constant-time equality for verifying a round-trip without leaking timing on the plaintext.
 * Length differences short-circuit (they are not secret).
 */
export function secretsEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ab.length !== bb.length) return false;
    return timingSafeEqual(ab, bb);
}

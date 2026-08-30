import { maximumSecretEnvelopeStorageBytes } from "../data/config-db/secretEnvelope";

/** Must remain aligned with WebhookSecretSchema's 4,096 UTF-16-code-unit limit. */
export const WEBHOOK_SECRET_MAX_CODE_UNITS = 4_096;

/** A JavaScript UTF-16 code unit expands to at most three UTF-8 bytes. */
export const WEBHOOK_SECRET_MAX_STORAGE_BYTES = WEBHOOK_SECRET_MAX_CODE_UNITS * 3;

/**
 * Maximum byte length of `v1.<12-byte iv>.<ciphertext>.<16-byte tag>` for an admitted webhook
 * secret. Every component is standard base64 and therefore ASCII; ciphertext has the same byte
 * length as the UTF-8 plaintext.
 */
export const WEBHOOK_SECRET_ENVELOPE_MAX_STORAGE_BYTES =
    maximumSecretEnvelopeStorageBytes(WEBHOOK_SECRET_MAX_STORAGE_BYTES);

/**
 * Lazy SQLite projection shared by both boot-time readers. Rejected non-NULL cells become numeric
 * zero, an impossible admitted secret/envelope value, so callers fail closed without materializing
 * an attacker-sized TEXT or BLOB in JavaScript.
 */
export const BOUNDED_WEBHOOK_SECRET_PROJECTION_SQL =
    "CASE " +
    "WHEN secret IS NULL THEN NULL " +
    "WHEN typeof(secret) = 'text' THEN " +
    "CASE WHEN length(CAST(secret AS BLOB)) <= ? THEN secret ELSE 0 END " +
    "ELSE 0 END AS secret, " +
    "CASE " +
    "WHEN secret_envelope IS NULL THEN NULL " +
    "WHEN typeof(secret_envelope) = 'text' THEN " +
    "CASE WHEN length(CAST(secret_envelope AS BLOB)) <= ? " +
    "THEN secret_envelope ELSE 0 END " +
    "ELSE 0 END AS secretEnvelope";

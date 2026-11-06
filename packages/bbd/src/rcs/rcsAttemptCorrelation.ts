import { createHash, randomInt, randomUUID } from "node:crypto";
import {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "@bluebubbles/protocol";

export {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
};

const RCS_ATTEMPT_RESERVED_PREFIX = "gator-rcs-attempt-v";
const RCS_ATTEMPT_V1_PREFIX = `${RCS_ATTEMPT_RESERVED_PREFIX}1:`;
const RCS_ATTEMPT_V2_PREFIX = `${RCS_ATTEMPT_RESERVED_PREFIX}2:`;
const MAX_ENCODED_TEMP_GUID_CHARS = Math.ceil((RCS_TEMP_GUID_MAX_BYTES * 4) / 3);
const MAX_V1_WIRE_TMP_ID_CHARS = RCS_ATTEMPT_V1_PREFIX.length + 36 + 1 + MAX_ENCODED_TEMP_GUID_CHARS;
const MAX_CLIENT_ATTEMPT_GENERATION_DIGITS = 10;
const MAX_V2_WIRE_TMP_ID_CHARS =
    RCS_ATTEMPT_V2_PREFIX.length +
    36 +
    1 +
    MAX_CLIENT_ATTEMPT_GENERATION_DIGITS +
    1 +
    MAX_ENCODED_TEMP_GUID_CHARS;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Google Messages' own temporary-id shape for an outbound send (libgm: `tmp_%012d`). */
const RCS_SHORT_TMP_ID_PATTERN = /^tmp_[0-9]{12}$/;
const RCS_SHORT_TMP_ID_SPACE = 1_000_000_000_000;

/** Confirmed RCS sends remain replayable for the same 90-day horizon as cached correlation rows. */
export const RCS_SEND_ATTEMPT_REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function isRcsAttemptGuid(value: unknown): value is string {
    return typeof value === "string" && UUID_PATTERN.test(value);
}

export interface RcsAttemptCorrelation {
    tempGuid: string;
    attemptGuid?: string;
    clientAttemptGeneration?: number;
}

export interface CreatedRcsAttemptCorrelation {
    tempGuid: string;
    attemptGuid: string;
    clientAttemptGeneration?: number;
    wireTmpId: string;
}

/** Correlation strong enough for compare-and-set ownership of one optimistic RCS send. */
export interface ExactRcsAttemptCorrelation {
    tempGuid: string;
    attemptGuid: string;
    clientAttemptGeneration: number;
}

function validTempGuid(value: string): boolean {
    if (value.length === 0 || Buffer.byteLength(value, "utf8") > RCS_TEMP_GUID_MAX_BYTES) {
        return false;
    }
    // Reject lone UTF-16 surrogates: UTF-8 encoding would replace them and change the identity.
    return Buffer.from(value, "utf8").toString("utf8") === value;
}

function decodeCanonicalBase64Url(value: string): string | undefined {
    if (value.length === 0 || value.length > MAX_ENCODED_TEMP_GUID_CHARS || /[^A-Za-z0-9_-]/.test(value)) {
        return undefined;
    }
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) return undefined;
    const decoded = bytes.toString("utf8");
    if (!Buffer.from(decoded, "utf8").equals(bytes) || !validTempGuid(decoded)) return undefined;
    return decoded;
}

/**
 * Encode the app's logical send id plus one server-owned physical-attempt id into one attempt
 * envelope, which the RCS cache keeps for the send (see RcsCacheStore.mintOutboundTmpId), so the
 * exact attempt survives beyond the originating HTTP request without changing the sidecar protocol.
 * The envelope itself is the sidecar's opaque tmpID only when no short one can be kept.
 */
export function createRcsAttemptCorrelation(
    requestedTempGuid: string | undefined,
    ownedAttemptGuid?: string,
    clientAttemptGeneration?: number
): CreatedRcsAttemptCorrelation {
    if (requestedTempGuid) {
        if (Buffer.byteLength(requestedTempGuid, "utf8") > RCS_TEMP_GUID_MAX_BYTES) {
            throw new RangeError(`RCS tempGuid exceeds the ${RCS_TEMP_GUID_MAX_BYTES}-byte limit`);
        }
        if (!validTempGuid(requestedTempGuid)) {
            throw new TypeError("RCS tempGuid must be a well-formed Unicode identity");
        }
    }
    if (ownedAttemptGuid !== undefined && !isRcsAttemptGuid(ownedAttemptGuid)) {
        throw new TypeError("RCS attempt owner supplied an invalid attemptGuid");
    }
    if (
        clientAttemptGeneration !== undefined &&
        (!Number.isSafeInteger(clientAttemptGeneration) ||
            clientAttemptGeneration < 1 ||
            clientAttemptGeneration > RCS_CLIENT_ATTEMPT_GENERATION_MAX)
    ) {
        throw new RangeError(
            `RCS clientAttemptGeneration must be an integer from 1 to ${RCS_CLIENT_ATTEMPT_GENERATION_MAX}`
        );
    }
    const tempGuid = requestedTempGuid || randomUUID();
    const attemptGuid = ownedAttemptGuid ?? randomUUID();
    const encodedTempGuid = Buffer.from(tempGuid, "utf8").toString("base64url");
    return {
        tempGuid,
        attemptGuid,
        ...(clientAttemptGeneration !== undefined ? { clientAttemptGeneration } : {}),
        wireTmpId:
            clientAttemptGeneration === undefined
                ? `${RCS_ATTEMPT_V1_PREFIX}${attemptGuid}:${encodedTempGuid}`
                : `${RCS_ATTEMPT_V2_PREFIX}${attemptGuid}:${clientAttemptGeneration}:${encodedTempGuid}`
    };
}

/** The UUID shape libgm (since v0.2608) and the native app use for an outbound send's temporary id. */
const RCS_UUID_TMP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Whether a tmpID has Google's own short shape (`tmp_` and 12 digits). */
export function isRcsShortTmpId(value: unknown): value is `tmp_${string}` {
    return typeof value === "string" && RCS_SHORT_TMP_ID_PATTERN.test(value);
}

/** The shapes of tmpID Gator mints for its own sends. */
export type RcsTmpIdShape = "short" | "uuid";

/** Which shape a tmpID has, or undefined for one Gator never mints (an attempt envelope, say). */
export function rcsTmpIdShape(value: unknown): RcsTmpIdShape | undefined {
    if (typeof value !== "string") return undefined;
    if (RCS_SHORT_TMP_ID_PATTERN.test(value)) return "short";
    if (RCS_UUID_TMP_ID_PATTERN.test(value)) return "uuid";
    return undefined;
}

/** Whether a tmpID is one of Gator's own: the short shape or the UUID shape, never an envelope. */
export function isRcsOwnTmpId(value: unknown): value is string {
    return rcsTmpIdShape(value) !== undefined;
}

/**
 * The shape new sends mint. Since 2.0.51 (the round 3 experiment of the Nov 2026 architecture
 * review) that is the UUID shape the native app uses, which Google may echo back; setting
 * BBD_RCS_SHORT_TMP_ID=1 in the daemon's environment restores the short shape.
 */
export function defaultRcsTmpIdShape(env: NodeJS.ProcessEnv = process.env): RcsTmpIdShape {
    return env.BBD_RCS_SHORT_TMP_ID === "1" ? "short" : "uuid";
}

/**
 * A fresh short Google-shaped tmpID for one outbound send. Google does not echo this shape on the
 * frames bbd sees (Gator 2.0.36, 2026-10-28), so the cache links Google's copy of the message to the
 * send by content instead; a frame that does carry one still resolves to its exact attempt.
 */
export function mintRcsShortTmpId(): string {
    return `tmp_${randomInt(0, RCS_SHORT_TMP_ID_SPACE).toString().padStart(12, "0")}`;
}

/**
 * A fresh tmpID of the configured shape for one outbound send. The server sends it and keeps the
 * envelope it stands for in the RCS cache (see RcsCacheStore.mintOutboundTmpId).
 */
export function mintRcsOwnTmpId(shape: RcsTmpIdShape = defaultRcsTmpIdShape()): string {
    return shape === "short" ? mintRcsShortTmpId() : randomUUID();
}

/** The broad kind of file an RCS send carries. */
export type RcsMediaKind = "image" | "video" | "audio" | "other";

/**
 * What one RCS send hands to gator-rcs: its text (a file's caption, possibly empty) and, for a file,
 * its MIME type. The RCS cache keeps only a fingerprint of the text and the file's broad kind.
 */
export interface RcsSendContent {
    text: string;
    mimeType?: string;
}

/**
 * The fingerprint the RCS cache keeps of a send's text, so Google's copy of the message can be
 * matched to the send without keeping the text: SHA-256 (hex) of the text in Unicode NFC form, with
 * every run of white space (spaces, tabs, line breaks) made one space and none left at either end.
 */
export function rcsContentKey(text: string): string {
    const tidied = text.normalize("NFC").replace(/\s+/g, " ").trim();
    return createHash("sha256").update(tidied, "utf8").digest("hex");
}

/**
 * The broad kind of a file by its MIME type. Google re-encodes pictures, so a send and its copy are
 * compared only by this kind, never by exact type or size.
 */
export function rcsMediaKind(mimeType: string): RcsMediaKind {
    const type = mimeType.trim().toLowerCase();
    if (type.startsWith("image/")) return "image";
    if (type.startsWith("video/")) return "video";
    if (type.startsWith("audio/")) return "audio";
    return "other";
}

/**
 * Decode a sidecar tmpID. Plain bounded values remain compatible legacy temp ids; malformed values
 * in the reserved namespace fail closed so they are never mistaken for an exact attempt identity.
 * A short Google-shaped id is never a legacy temp id: only the RCS cache can resolve it.
 */
export function parseRcsAttemptCorrelation(value: unknown): RcsAttemptCorrelation | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    if (isRcsShortTmpId(value)) return undefined;
    if (!value.startsWith(RCS_ATTEMPT_RESERVED_PREFIX)) {
        return validTempGuid(value) ? { tempGuid: value } : undefined;
    }

    if (value.startsWith(RCS_ATTEMPT_V1_PREFIX)) {
        if (value.length > MAX_V1_WIRE_TMP_ID_CHARS) return undefined;
        const encoded = value.slice(RCS_ATTEMPT_V1_PREFIX.length);
        const separator = encoded.indexOf(":");
        if (separator < 0 || separator !== encoded.lastIndexOf(":")) return undefined;
        const attemptGuid = encoded.slice(0, separator);
        if (!isRcsAttemptGuid(attemptGuid)) return undefined;
        const tempGuid = decodeCanonicalBase64Url(encoded.slice(separator + 1));
        return tempGuid ? { tempGuid, attemptGuid } : undefined;
    }

    if (!value.startsWith(RCS_ATTEMPT_V2_PREFIX) || value.length > MAX_V2_WIRE_TMP_ID_CHARS) {
        return undefined;
    }
    const encoded = value.slice(RCS_ATTEMPT_V2_PREFIX.length);
    const firstSeparator = encoded.indexOf(":");
    const secondSeparator = encoded.indexOf(":", firstSeparator + 1);
    if (
        firstSeparator < 0 ||
        secondSeparator < 0 ||
        secondSeparator !== encoded.lastIndexOf(":")
    ) {
        return undefined;
    }
    const attemptGuid = encoded.slice(0, firstSeparator);
    if (!isRcsAttemptGuid(attemptGuid)) return undefined;
    const generationText = encoded.slice(firstSeparator + 1, secondSeparator);
    if (!/^[1-9][0-9]{0,9}$/.test(generationText)) return undefined;
    const clientAttemptGeneration = Number(generationText);
    if (clientAttemptGeneration > RCS_CLIENT_ATTEMPT_GENERATION_MAX) return undefined;
    const tempGuid = decodeCanonicalBase64Url(encoded.slice(secondSeparator + 1));
    return tempGuid ? { tempGuid, attemptGuid, clientAttemptGeneration } : undefined;
}

/** Project only v2 correlations that can safely drive app-side ownership compare-and-set. */
export function exactRcsAttemptCorrelation(
    value: RcsAttemptCorrelation | undefined
): ExactRcsAttemptCorrelation | undefined {
    return value?.attemptGuid && value.clientAttemptGeneration !== undefined
        ? {
              tempGuid: value.tempGuid,
              attemptGuid: value.attemptGuid,
              clientAttemptGeneration: value.clientAttemptGeneration
          }
        : undefined;
}

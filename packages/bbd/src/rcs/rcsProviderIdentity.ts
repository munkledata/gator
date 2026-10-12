/**
 * Versioned app-facing identity for Google Messages data.
 *
 * Google may reuse its raw conversation, message, and media ids after a new pairing.  Every
 * identifier that can outlive that pairing therefore carries the sidecar's opaque provider epoch.
 * The source ids are canonical base64url so no provider-controlled delimiter can change parsing.
 */
export const RCS_PROVIDER_EPOCH_PATTERN = /^gpe1_[A-Za-z0-9_-]{43}$/;
export const RCS_PROVIDER_EPOCH_HEADER = "X-Gator-Provider-Epoch";

export const RCS_CHAT_GUID_PREFIX = "RCS;-;";
export const RCS_MESSAGE_GUID_PREFIX = "rcs-";
export const RCS_ATTACHMENT_GUID_PREFIX = "rcs-media-";

const RCS_SCOPED_ID_VERSION = "g1";
/** Source IDs stay generous but finite, including when encoded twice in an attachment path. */
export const RCS_SOURCE_ID_MAX_BYTES = 1_024;
const RCS_ENCODED_SOURCE_ID_MAX_LENGTH = Math.ceil((RCS_SOURCE_ID_MAX_BYTES * 4) / 3);
const RCS_SCOPED_TOKEN_OVERHEAD = RCS_SCOPED_ID_VERSION.length + 1 + 48 + 1;
export const RCS_CHAT_GUID_MAX_LENGTH =
    RCS_CHAT_GUID_PREFIX.length + RCS_SCOPED_TOKEN_OVERHEAD + RCS_ENCODED_SOURCE_ID_MAX_LENGTH;
export const RCS_MESSAGE_GUID_MAX_LENGTH =
    RCS_MESSAGE_GUID_PREFIX.length + RCS_SCOPED_TOKEN_OVERHEAD + RCS_ENCODED_SOURCE_ID_MAX_LENGTH;
export const RCS_ATTACHMENT_GUID_MAX_LENGTH =
    RCS_ATTACHMENT_GUID_PREFIX.length + RCS_SCOPED_TOKEN_OVERHEAD + 2 * RCS_ENCODED_SOURCE_ID_MAX_LENGTH + 1;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface RcsProviderSourceIdentity {
    providerEpoch: string;
    sourceId: string;
}

export interface RcsProviderAttachmentIdentity {
    providerEpoch: string;
    messageId: string;
    mediaId: string;
}

export function isRcsProviderEpoch(value: unknown): value is string {
    if (typeof value !== "string" || !RCS_PROVIDER_EPOCH_PATTERN.test(value)) return false;
    const encodedDigest = value.slice("gpe1_".length);
    try {
        const digest = Buffer.from(encodedDigest, "base64url");
        return digest.length === 32 && digest.toString("base64url") === encodedDigest;
    } catch {
        return false;
    }
}

export function isRcsSourceId(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= RCS_SOURCE_ID_MAX_BYTES &&
        Buffer.byteLength(value, "utf8") <= RCS_SOURCE_ID_MAX_BYTES &&
        !/\p{Cc}/u.test(value) &&
        Buffer.from(value, "utf8").toString("utf8") === value
    );
}

function encodeSourceId(value: string): string {
    if (value.length === 0) throw new Error("RCS source identity must not be empty");
    if (!isRcsSourceId(value)) throw new Error("invalid RCS source identity");
    return Buffer.from(value, "utf8").toString("base64url");
}

function decodeSourceId(value: string): string | undefined {
    if (value.length > RCS_ENCODED_SOURCE_ID_MAX_LENGTH || !BASE64URL_PATTERN.test(value)) return undefined;
    try {
        const bytes = Buffer.from(value, "base64url");
        if (bytes.length === 0 || bytes.toString("base64url") !== value) return undefined;
        const decoded = bytes.toString("utf8");
        if (!isRcsSourceId(decoded) || !Buffer.from(decoded, "utf8").equals(bytes)) return undefined;
        return decoded;
    } catch {
        return undefined;
    }
}

function scopedSourceToken(providerEpoch: string, sourceId: string): string {
    if (!isRcsProviderEpoch(providerEpoch)) throw new Error("invalid RCS provider epoch");
    return `${RCS_SCOPED_ID_VERSION}.${providerEpoch}.${encodeSourceId(sourceId)}`;
}

function parseScopedSourceToken(value: string): RcsProviderSourceIdentity | undefined {
    const parts = value.split(".");
    if (parts.length !== 3 || parts[0] !== RCS_SCOPED_ID_VERSION || !isRcsProviderEpoch(parts[1])) {
        return undefined;
    }
    const sourceId = decodeSourceId(parts[2]!);
    return sourceId === undefined ? undefined : { providerEpoch: parts[1], sourceId };
}

/** Prefix-only transport classification. Legacy rows remain recognizable but are not authoritative. */
export function isRcsChatGuid(guid: string): boolean {
    if (guid.length < RCS_CHAT_GUID_PREFIX.length) return false;
    for (let index = 0; index < RCS_CHAT_GUID_PREFIX.length; index += 1) {
        const actual = guid.charCodeAt(index);
        const expected = RCS_CHAT_GUID_PREFIX.charCodeAt(index);
        if (actual === expected) continue;
        if (expected >= 0x41 && expected <= 0x5a && actual === expected + 0x20) continue;
        return false;
    }
    return true;
}

/** Prefix-only message classification: true when the guid starts with "rcs-" in any letter case. */
export function isRcsMessageTargetGuid(guid: string): boolean {
    return guid.slice(0, RCS_MESSAGE_GUID_PREFIX.length).toLowerCase() === RCS_MESSAGE_GUID_PREFIX;
}

export function rcsChatGuid(conversationId: string, providerEpoch: string): string {
    return `${RCS_CHAT_GUID_PREFIX}${scopedSourceToken(providerEpoch, conversationId)}`;
}

export function parseRcsChatGuid(guid: string): RcsProviderSourceIdentity | undefined {
    if (guid.length > RCS_CHAT_GUID_MAX_LENGTH || !guid.startsWith(RCS_CHAT_GUID_PREFIX)) return undefined;
    return parseScopedSourceToken(guid.slice(RCS_CHAT_GUID_PREFIX.length));
}

export function rcsMessageGuid(messageId: string, providerEpoch: string): string {
    return `${RCS_MESSAGE_GUID_PREFIX}${scopedSourceToken(providerEpoch, messageId)}`;
}

export function parseRcsMessageGuid(guid: string): RcsProviderSourceIdentity | undefined {
    if (guid.length > RCS_MESSAGE_GUID_MAX_LENGTH || !guid.startsWith(RCS_MESSAGE_GUID_PREFIX)) return undefined;
    return parseScopedSourceToken(guid.slice(RCS_MESSAGE_GUID_PREFIX.length));
}

export function rcsAttachmentGuid(messageId: string, mediaId: string, providerEpoch: string): string {
    if (!isRcsProviderEpoch(providerEpoch)) throw new Error("invalid RCS provider epoch");
    return (
        `${RCS_ATTACHMENT_GUID_PREFIX}${RCS_SCOPED_ID_VERSION}.${providerEpoch}.` +
        `${encodeSourceId(messageId)}.${encodeSourceId(mediaId)}`
    );
}

export function parseRcsAttachmentGuid(guid: string): RcsProviderAttachmentIdentity | undefined {
    if (guid.length > RCS_ATTACHMENT_GUID_MAX_LENGTH || !guid.startsWith(RCS_ATTACHMENT_GUID_PREFIX)) return undefined;
    const parts = guid.slice(RCS_ATTACHMENT_GUID_PREFIX.length).split(".");
    if (parts.length !== 4 || parts[0] !== RCS_SCOPED_ID_VERSION || !isRcsProviderEpoch(parts[1])) {
        return undefined;
    }
    const messageId = decodeSourceId(parts[2]!);
    const mediaId = decodeSourceId(parts[3]!);
    if (messageId === undefined || mediaId === undefined) return undefined;
    return { providerEpoch: parts[1], messageId, mediaId };
}

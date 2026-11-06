import { NSAttributedString, TypedStreamReader, Unarchiver } from "@parseaple/typedstream";
import {
    MESSAGE_ATTRIBUTED_BODY_MAX_RUNS,
    MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES,
    MESSAGE_ATTRIBUTED_BODY_MENTION_KEY,
    MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS,
    MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES,
    MESSAGE_PART_INDEX_MAX,
    MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP,
    MESSAGE_PART_TOPOLOGY_MAX_PARTS,
    type MessagePartKindV1,
    type MessageAttributedBodyV1
} from "@bluebubbles/protocol";

/** Hard input bound before invoking the synchronous NSArchiver decoder. */
export const MESSAGE_METADATA_BLOB_MAX_BYTES = 1024 * 1024;
/** Apple's typedstream header: stream version 4, then the 11-byte little-endian signature. */
const TYPEDSTREAM_MAGIC = Buffer.concat([Buffer.from([0x04, 0x0b]), Buffer.from("streamtyped", "latin1")]);
/** Decoder steps allowed per blob byte, with a floor for tiny blobs. Real archives measure about 0.3. */
const TYPEDSTREAM_DECODE_STEPS_PER_BYTE = 8;
const TYPEDSTREAM_DECODE_MIN_STEPS = 1024;
const MESSAGE_PART_TOPOLOGY_MAX_RUNS = MESSAGE_PART_TOPOLOGY_MAX_PARTS * 4;
const MESSAGE_PART_ATTRIBUTE = "__kIMMessagePartAttributeName";
const FILE_TRANSFER_GUID_ATTRIBUTE = "__kIMFileTransferGUIDAttributeName";

export interface DecodedAttributedBodyPart {
    index: number;
    kind: MessagePartKindV1;
    attachmentGuids?: string[];
    /** Exact UTF-16 range covered by this contiguous Apple part. */
    location: number;
    length: number;
    /** Internal only: the exact attributed-body text covered by this Apple part. */
    text: string;
}

export interface DecodedAttributedBodyTopology {
    complete: boolean;
    parts: DecodedAttributedBodyPart[];
    attachmentOwnership: { attachmentGuid: string; partIndex: number }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

/** True when the blob starts with Apple's `streamtyped` header; nothing else reaches the decoder. */
export function hasTypedstreamMagic(blob: Buffer): boolean {
    return (
        blob.length > TYPEDSTREAM_MAGIC.length && blob.subarray(0, TYPEDSTREAM_MAGIC.length).equals(TYPEDSTREAM_MAGIC)
    );
}

/**
 * The decoder's loops run as many times as the lengths declared inside the blob say, and some
 * elements cost no bytes at all (an array of unknown-typed values, an empty struct), so a few crafted
 * or damaged bytes can declare billions of iterations while every read stays "in bounds", and the
 * daemon would freeze on one row. Rather than re-implementing the parser to check every declared
 * length first, this reader gives the decoder a step budget proportional to the blob size. A real
 * archive never comes close; a blob that declares more work than its bytes can carry fails fast, and
 * the callers' catch turns that into "no decoded body".
 */
class BoundedTypedStreamReader extends TypedStreamReader {
    #steps = 0;
    readonly #budget: number;

    constructor(blob: Buffer) {
        super(blob);
        this.#budget = Math.max(TYPEDSTREAM_DECODE_MIN_STEPS, blob.length * TYPEDSTREAM_DECODE_STEPS_PER_BYTE);
    }

    override next(): ReturnType<TypedStreamReader["next"]> {
        if (++this.#steps > this.#budget) {
            throw new RangeError("typedstream declares more work than its bytes can carry");
        }
        return super.next();
    }
}

/** Decode every root value of a blob that already passed the size and magic checks. */
function decodeTypedstream(blob: Buffer): unknown {
    return new Unarchiver(new BoundedTypedStreamReader(blob), Unarchiver.BinaryDecoding.none).decodeAll();
}

function isBoundedAttachmentGuid(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        Buffer.byteLength(value, "utf8") <= MESSAGE_PART_ATTACHMENT_GUID_MAX_UTF8_BYTES &&
        Buffer.from(value, "utf8").toString("utf8") === value
    );
}

function attributedStrings(decoded: unknown): NSAttributedString[] {
    if (!Array.isArray(decoded)) return [];
    const strings: NSAttributedString[] = [];
    for (const root of decoded) {
        if (root instanceof NSAttributedString) {
            strings.push(root);
            continue;
        }
        if (!isRecord(root) || !Array.isArray(root["values"])) continue;
        for (const value of root["values"]) {
            if (value instanceof NSAttributedString) strings.push(value);
        }
    }
    return strings;
}

/** A range may not bisect one Unicode character represented by a UTF-16 surrogate pair. */
function isUtf16Boundary(text: string, index: number): boolean {
    if (index === 0 || index === text.length) return true;
    const before = text.charCodeAt(index - 1);
    const after = text.charCodeAt(index);
    return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

/**
 * Project only four reviewed visual styles, and whether a run is a confirmed @mention, into the RN
 * client's existing `{ string, runs }` format. A mention crosses the wire as presence only (1):
 * Apple stores the mentioned handle as its value, and that address never leaves the server. Plain
 * bodies take a cheap attribute-name check; nothing from an unknown Apple attribute crosses the
 * wire. Invalid/partial ranges fall back to the ordinary plain-text serializer.
 */
export function decodeAttributedBodyFormatting(blob: unknown): MessageAttributedBodyV1 | null {
    if (
        !Buffer.isBuffer(blob) ||
        blob.length > MESSAGE_METADATA_BLOB_MAX_BYTES ||
        !hasTypedstreamMagic(blob) ||
        (!MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS.some(key => blob.includes(key)) &&
            !blob.includes(MESSAGE_ATTRIBUTED_BODY_MENTION_KEY))
    ) {
        return null;
    }
    try {
        const strings = attributedStrings(decodeTypedstream(blob));
        if (strings.length !== 1) return null;
        const body = strings[0]!;
        if (
            typeof body.string !== "string" ||
            body.string.length === 0 ||
            Buffer.byteLength(body.string, "utf8") > MESSAGE_ATTRIBUTED_BODY_MAX_UTF8_BYTES ||
            Buffer.from(body.string, "utf8").toString("utf8") !== body.string ||
            !Array.isArray(body.runs) ||
            body.runs.length === 0 ||
            body.runs.length > MESSAGE_ATTRIBUTED_BODY_MAX_RUNS
        ) {
            return null;
        }
        let cursor = 0;
        let text = "";
        let hasFormatting = false;
        const runs: MessageAttributedBodyV1[0]["runs"] = [];
        for (const candidate of body.runs as unknown[]) {
            if (!isRecord(candidate) || !Array.isArray(candidate["range"]) || !isRecord(candidate["attributes"])) {
                return null;
            }
            const [location, length] = candidate["range"];
            if (
                candidate["range"].length !== 2 ||
                !Number.isSafeInteger(location) ||
                !Number.isSafeInteger(length) ||
                location !== cursor ||
                (length as number) <= 0 ||
                cursor + (length as number) > body.string.length ||
                !isUtf16Boundary(body.string, cursor + (length as number))
            ) {
                return null;
            }
            const end = cursor + (length as number);
            const rangeText = body.string.slice(cursor, end).replace(/\uFFFC/g, "");
            cursor = end;
            if (rangeText.length === 0) continue;
            const attributes: MessageAttributedBodyV1[0]["runs"][number]["attributes"] = {};
            for (const key of MESSAGE_ATTRIBUTED_BODY_STYLE_KEYS) {
                const value = candidate["attributes"][key];
                if (value === 1 || value === true) {
                    attributes[key] = 1;
                    hasFormatting = true;
                }
            }
            // Apple's value is the mentioned handle; only the fact of a mention is projected.
            const mention = candidate["attributes"][MESSAGE_ATTRIBUTED_BODY_MENTION_KEY];
            if (typeof mention === "string" && mention.length > 0) {
                attributes[MESSAGE_ATTRIBUTED_BODY_MENTION_KEY] = 1;
                hasFormatting = true;
            }
            runs.push({ range: [text.length, rangeText.length], attributes });
            text += rangeText;
        }
        if (cursor !== body.string.length || !hasFormatting || text.length === 0) return null;
        return [{ string: text, runs }];
    } catch {
        return null;
    }
}

/**
 * Decode only the stable Apple attributes needed for aggregate part identity. This topology
 * projection exposes no raw attributed text or unknown attributes. The result is bounded and total; any
 * structural ambiguity keeps the useful subset but clears `complete` so consumers cannot classify
 * a partial retraction from guessed ownership.
 */
export function decodeAttributedBodyTopology(blob: unknown): DecodedAttributedBodyTopology | null {
    if (!Buffer.isBuffer(blob) || blob.length > MESSAGE_METADATA_BLOB_MAX_BYTES || !hasTypedstreamMagic(blob)) {
        return null;
    }

    try {
        const strings = attributedStrings(decodeTypedstream(blob));
        if (strings.length !== 1) return null;
        const body = strings[0]!;
        if (
            typeof body.string !== "string" ||
            Buffer.byteLength(body.string, "utf8") > MESSAGE_METADATA_BLOB_MAX_BYTES ||
            Buffer.from(body.string, "utf8").toString("utf8") !== body.string ||
            !Array.isArray(body.runs) ||
            body.runs.length > MESSAGE_PART_TOPOLOGY_MAX_RUNS
        ) {
            return null;
        }

        let complete = true;
        let cursor = 0;
        const order: number[] = [];
        const parts = new Map<
            number,
            { kind: MessagePartKindV1; attachmentGuids: string[]; location: number; length: number; text: string }
        >();
        const owners = new Map<string, number>();
        const ambiguousOwners = new Set<string>();
        let lastPartIndex: number | null = null;

        for (const candidate of body.runs as unknown[]) {
            if (!isRecord(candidate) || !Array.isArray(candidate["range"]) || !isRecord(candidate["attributes"])) {
                complete = false;
                continue;
            }
            const range = candidate["range"];
            const location = range[0];
            const length = range[1];
            if (
                range.length !== 2 ||
                !Number.isSafeInteger(location) ||
                !Number.isSafeInteger(length) ||
                (location as number) !== cursor ||
                (length as number) <= 0 ||
                cursor + (length as number) > body.string.length
            ) {
                complete = false;
                continue;
            }
            cursor += length as number;

            const attributes = candidate["attributes"];
            const index = attributes[MESSAGE_PART_ATTRIBUTE];
            if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) > MESSAGE_PART_INDEX_MAX) {
                complete = false;
                continue;
            }
            const partIndex = index as number;
            const hasAttachmentAttribute = Object.prototype.hasOwnProperty.call(
                attributes,
                FILE_TRANSFER_GUID_ATTRIBUTE
            );
            const rawAttachmentGuid = attributes[FILE_TRANSFER_GUID_ATTRIBUTE];
            const attachmentGuid = isBoundedAttachmentGuid(rawAttachmentGuid) ? rawAttachmentGuid : undefined;
            const rangeText = body.string.slice(location as number, cursor);
            let kind: MessagePartKindV1;
            if (hasAttachmentAttribute && !attachmentGuid) {
                kind = "unknown";
                complete = false;
            } else if (attachmentGuid) {
                kind = "attachment";
            } else if (rangeText.includes("\uFFFC")) {
                kind = "unknown";
                complete = false;
            } else {
                kind = "text";
            }

            let part = parts.get(partIndex);
            if (!part) {
                if (parts.size >= MESSAGE_PART_TOPOLOGY_MAX_PARTS) return null;
                part = {
                    kind,
                    attachmentGuids: [],
                    location: location as number,
                    length: length as number,
                    text: ""
                };
                parts.set(partIndex, part);
                order.push(partIndex);
            } else {
                // Formatting may split one logical part into adjacent runs. If an Apple part id
                // reappears after another part, merging it would reorder the visible projection.
                if (lastPartIndex !== partIndex || part.location + part.length !== (location as number)) {
                    complete = false;
                }
                part.length += length as number;
                if (part.kind !== kind) {
                    part.kind = "unknown";
                    complete = false;
                }
            }
            part.text += rangeText.replace(/\uFFFC/g, "");
            lastPartIndex = partIndex;

            if (attachmentGuid && !part.attachmentGuids.includes(attachmentGuid)) {
                const alreadyKnown = owners.has(attachmentGuid) || ambiguousOwners.has(attachmentGuid);
                if (!alreadyKnown && owners.size + ambiguousOwners.size >= MESSAGE_PART_TOPOLOGY_MAX_OWNERSHIP) {
                    return null;
                }
                part.attachmentGuids.push(attachmentGuid);
                const priorOwner = owners.get(attachmentGuid);
                if (priorOwner === undefined) {
                    if (!ambiguousOwners.has(attachmentGuid)) owners.set(attachmentGuid, partIndex);
                } else if (priorOwner !== partIndex) {
                    owners.delete(attachmentGuid);
                    ambiguousOwners.add(attachmentGuid);
                    complete = false;
                }
            }
        }

        if (cursor !== body.string.length || ambiguousOwners.size > 0) complete = false;
        const currentParts = order.map(index => {
            const part = parts.get(index)!;
            return {
                index,
                kind: part.kind,
                ...(part.attachmentGuids.length > 0 ? { attachmentGuids: part.attachmentGuids } : {}),
                location: part.location,
                length: part.length,
                text: part.text
            };
        });
        const partOrder = new Map(order.map((index, position) => [index, position]));
        const attachmentOwnership = [...owners]
            .map(([attachmentGuid, partIndex]) => ({ attachmentGuid, partIndex }))
            .sort((left, right) => {
                const byPart =
                    (partOrder.get(left.partIndex) ?? Number.MAX_SAFE_INTEGER) -
                    (partOrder.get(right.partIndex) ?? Number.MAX_SAFE_INTEGER);
                if (byPart !== 0) return byPart;
                return left.attachmentGuid < right.attachmentGuid
                    ? -1
                    : left.attachmentGuid > right.attachmentGuid
                      ? 1
                      : 0;
            });
        return { complete, parts: currentParts, attachmentOwnership };
    } catch {
        return null;
    }
}

/**
 * Recover plain text from an Apple `typedstream`-encoded NSAttributedString blob
 * (chat.db `message.attributedBody`).
 *
 * Why this exists: an EDITED iMessage stores its latest text ONLY in `attributedBody` — the
 * plain `text` column goes empty. Without decoding it, edited messages serialize with no body and
 * render blank on clients. (Verified against this Mac's chat.db: 486/486 edited messages decode.)
 *
 * Format: after the `NSString` class name comes a `+` (0x2B) type marker, a typedstream
 * variable-length count, then the UTF-8 bytes. The count is a single byte when < 0x80, else
 * 0x81 → uint16-LE, 0x82 → uint32-LE. Best-effort and total — returns null on anything that
 * doesn't look like a streamtyped string rather than throwing.
 */
export function attributedBodyText(blob: unknown): string | null {
    if (!Buffer.isBuffer(blob) || blob.length > MESSAGE_METADATA_BLOB_MAX_BYTES || !hasTypedstreamMagic(blob)) {
        return null;
    }

    const marker = blob.indexOf("NSString", 0, "latin1");
    if (marker < 0) return null;

    // The text's '+' type marker sits a few bytes past the class name.
    let plus = -1;
    for (let i = marker + 8; i < Math.min(marker + 8 + 16, blob.length); i++) {
        if (blob[i] === 0x2b) {
            plus = i;
            break;
        }
    }
    if (plus < 0) return null;

    let p = plus + 1;
    if (p >= blob.length) return null;
    const lead = blob.readInt8(p);
    p += 1;
    let len: number;
    if (lead === -127) {
        // 0x81 → uint16-LE count
        if (p + 2 > blob.length) return null;
        len = blob.readUInt16LE(p);
        p += 2;
    } else if (lead === -126) {
        // 0x82 → uint32-LE count
        if (p + 4 > blob.length) return null;
        len = blob.readUInt32LE(p);
        p += 4;
    } else if (lead >= 0) {
        len = lead;
    } else {
        return null;
    }
    if (len <= 0 || p + len > blob.length) return null;

    // U+FFFC is the inline-attachment placeholder, not real text — strip it so an attachment-only
    // message doesn't decode to a lone glyph.
    const text = blob
        .subarray(p, p + len)
        .toString("utf8")
        .replace(/￼/g, "");
    return text.length > 0 ? text : null;
}

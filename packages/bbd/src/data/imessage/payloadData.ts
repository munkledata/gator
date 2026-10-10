import { MESSAGE_METADATA_BLOB_MAX_BYTES } from "./attributedBody";
import { parseBoundedBplist } from "./boundedBplist";

/**
 * Parse the chat.db `message.payload_data` BLOB of a URL balloon
 * (`balloon_bundle_id === "com.apple.messages.URLBalloonProvider"`) into a small,
 * client-ready wire shape.
 *
 * The BLOB is an NSKeyedArchiver binary plist archiving a RichLink object:
 * `$top.root` → `{richLinkMetadata: <LPLinkMetadata>}` whose fields (title, summary,
 * siteName, URL/originalURL as NSURL `{NS.relative}`, image/icon/video metadata with a
 * nested NSURL) are the preview the SENDER's device already fetched — so a client can
 * render the link card without ever re-fetching the URL (which fails for bot-hostile
 * sites). Object references are archived as UID pointers into the flat `$objects` table;
 * {@link resolveUids} walks them back into plain values (the same walk the Flutter
 * client's `extractUIDs` does, plus cycle, depth and total-work guards).
 *
 * Apple-Music-style balloons keep their fields under `specialization` (name/album/artwork)
 * — mapped here as title/summary/image fallbacks, mirroring the Flutter reference.
 * `iMessageAppData` (non-URL app balloons) is intentionally out of scope; the serializer
 * only calls this for the URL balloon bundle id.
 *
 * Total, never throws (invariant 5): any non-Buffer / non-bplist / malformed input — or an
 * archive carrying no usable link field — returns `null`, so the caller emits the wire key
 * only when there is real data (presence-driven, invariant 1). A payload over 1 MiB (the same
 * cap as message_summary_info) also returns `null` before parsing: that message shows no preview.
 */
export interface UrlPreviewV1 {
    /** The resolved page URL (`URL`), usually post-redirect. */
    url: string | null;
    /** The URL as originally typed/sent (`originalURL`). */
    originalUrl: string | null;
    title: string | null;
    summary: string | null;
    siteName: string | null;
    /** LPLinkMetadata itemType (e.g. "article", "song"). */
    itemType: string | null;
    /** Preview image URL the sender's device recorded (public https, typically a CDN). */
    imageUrl: string | null;
    iconUrl: string | null;
    videoUrl: string | null;
}

export interface PayloadDataV1 {
    urlData: UrlPreviewV1[];
}

const MAX_DEPTH = 32;
/**
 * Most values one payload may resolve, across all its walks. resolveUids follows a UID again for
 * every reference to it, so a few hundred bytes whose `$objects` entries each point at the next one
 * four times would otherwise cost 4^16 steps within MAX_DEPTH. Real link previews need a few hundred.
 */
const MAX_RESOLVE_STEPS = 100_000;

const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);

/** bplist-parser represents archive references as a `UID` class instance `{UID: n}`. */
const uidOf = (v: unknown): number | null =>
    isRecord(v) && typeof v["UID"] === "number" ? (v["UID"] as number) : null;

/**
 * Resolve UID pointers against the archive's `$objects` table, recursively, turning the
 * flat NSKeyedArchiver graph back into a plain object tree. `path` guards against cyclic
 * back-references (a graph can point at an ancestor); a revisited or out-of-range UID —
 * and anything deeper than {@link MAX_DEPTH} — resolves to null instead of recursing forever.
 * Every step counts against `budget`; past {@link MAX_RESOLVE_STEPS} it throws, and
 * parsePayloadData turns that into null (no preview).
 */
function resolveUids(
    value: unknown,
    objects: unknown[],
    depth: number,
    path: Set<number>,
    budget: { steps: number }
): unknown {
    budget.steps += 1;
    if (budget.steps > MAX_RESOLVE_STEPS) throw new Error("payload archive is too costly to resolve");
    if (depth > MAX_DEPTH) return null;
    const uid = uidOf(value);
    if (uid !== null) {
        if (uid < 0 || uid >= objects.length || path.has(uid)) return null;
        path.add(uid);
        const resolved = resolveUids(objects[uid], objects, depth + 1, path, budget);
        path.delete(uid);
        return resolved;
    }
    if (Array.isArray(value)) {
        return value.map(item => resolveUids(item, objects, depth + 1, path, budget));
    }
    if (isRecord(value)) {
        // An archived NSDictionary: parallel NS.keys/NS.objects arrays of UID pointers.
        if (Array.isArray(value["NS.keys"]) && Array.isArray(value["NS.objects"])) {
            const keys = value["NS.keys"] as unknown[];
            const vals = value["NS.objects"] as unknown[];
            const dict: Record<string, unknown> = {};
            for (let i = 0; i < keys.length && i < vals.length; i++) {
                const k = resolveUids(keys[i], objects, depth + 1, path, budget);
                if (typeof k !== "string") continue;
                dict[k] = resolveUids(vals[i], objects, depth + 1, path, budget);
            }
            return dict;
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            if (k === "$class") continue; // class descriptor — noise for the wire
            out[k] = resolveUids(v, objects, depth + 1, path, budget);
        }
        return out;
    }
    return value; // string / number / boolean / Buffer / null
}

const strOf = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** An archived NSURL resolves to `{"NS.relative": "<url>", "NS.base": …}`. */
const nsRelative = (v: unknown): string | null => (isRecord(v) ? strOf(v["NS.relative"]) : null);

/** LPMediaMetadata (image/icon/video): the URL is a nested NSURL under `URL`. */
const mediaUrl = (v: unknown): string | null => (isRecord(v) ? nsRelative(v["URL"]) : null);

function mapLinkMetadata(m: Record<string, unknown>): UrlPreviewV1 | null {
    const spec = isRecord(m["specialization"]) ? m["specialization"] : undefined;
    const item: UrlPreviewV1 = {
        url: nsRelative(m["URL"]),
        originalUrl: nsRelative(m["originalURL"]),
        // Apple-Music (and similar) balloons carry their fields under `specialization`.
        title: strOf(m["title"]) ?? (spec ? strOf(spec["name"]) : null),
        summary: strOf(m["summary"]) ?? (spec ? strOf(spec["album"]) : null),
        siteName: strOf(m["siteName"]),
        itemType: strOf(m["itemType"]),
        imageUrl: mediaUrl(m["imageMetadata"]) ?? (spec ? nsRelative(spec["artwork"]) : null),
        iconUrl: mediaUrl(m["iconMetadata"]),
        videoUrl: mediaUrl(m["videoMetadata"])
    };
    // Usable = something a client can render a card from; a bare shell is treated as absent.
    if (!item.url && !item.originalUrl && !item.title && !item.imageUrl) return null;
    return item;
}

/** True when a resolved object looks like LPLinkMetadata (vs. the RichLink wrapper/other). */
const looksLikeLinkMetadata = (v: unknown): v is Record<string, unknown> =>
    isRecord(v) &&
    ("URL" in v || "originalURL" in v || "title" in v || "imageMetadata" in v || isRecord(v["specialization"]));

export function parsePayloadData(blob: unknown): PayloadDataV1 | null {
    if (!Buffer.isBuffer(blob) || blob.length < 8 || blob.length > MESSAGE_METADATA_BLOB_MAX_BYTES) return null;
    if (blob.toString("utf8", 0, 6) !== "bplist") return null;
    try {
        const archives = parseBoundedBplist(blob);
        if (!Array.isArray(archives)) return null;
        const urlData: UrlPreviewV1[] = [];
        // One work budget shared by every resolveUids walk of this payload.
        const budget = { steps: 0 };
        for (const archive of archives) {
            if (!isRecord(archive)) continue;
            const objects = archive["$objects"];
            if (!Array.isArray(objects)) continue;
            const top = archive["$top"];
            // Principled entry: $top.root → RichLink{richLinkMetadata} or LPLinkMetadata directly.
            let root = resolveUids(isRecord(top) ? top["root"] : undefined, objects, 0, new Set(), budget);
            if (isRecord(root) && isRecord(root["richLinkMetadata"])) root = root["richLinkMetadata"];
            if (!looksLikeLinkMetadata(root)) {
                // Fallback: objects[2] is where the metadata empirically lives (the Flutter
                // client's field-proven path) when the root indirection is something else.
                root = resolveUids(objects[2], objects, 0, new Set(), budget);
            }
            if (!looksLikeLinkMetadata(root)) continue;
            const item = mapLinkMetadata(root);
            if (item) urlData.push(item);
        }
        return urlData.length > 0 ? { urlData } : null;
    } catch {
        return null;
    }
}

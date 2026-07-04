import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as bplist from "bplist-parser";

const execFileAsync = promisify(execFile);

/**
 * iOS/macOS 26 "transcript backgrounds" (chat wallpapers that sync to all iMessage
 * participants). RECEIVE side: the change lands in chat.db as an `item_type=3,
 * group_action_type=4` message row, and the active background is recorded in the
 * `chat.properties` BLOB under `backgroundChannelGUID` + `backgroundProperties` (the
 * `traba*` fields). The rendered asset is cached locally as a plain AppleArchive at
 * `~/Library/Messages/TranscriptBackgroundCache/<channelGuid>`; extracting it (system
 * `aa`) yields `…/output.layerStack/portrait-layer_background.HEIC`, which we transcode
 * (system `sips`) to a JPEG the app can render. No key/network/injection needed — the
 * local cache is unencrypted (the over-the-wire MMCS asset is separate). See
 * `bluebubbles-rn/docs/TRANSCRIPT_BACKGROUND_RE.md`.
 */

/** A GUID that's safe to use as a path segment (defends the fs paths below; the value
 *  comes from chat.properties, not the client, but validate anyway). */
const GUID_RE = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Pull the active background's channel GUID out of a chat's `properties` BLOB. The blob
 * is a plain binary plist (a flat dict, NOT an NSKeyedArchiver) whose `backgroundChannelGUID`
 * key is present iff the chat currently has a synced background. Returns null otherwise.
 * Sync (bplist-parser parseBuffer is synchronous) so it can run inside serializeChat.
 */
export function extractBackgroundChannelGuid(propertiesBlob: unknown): string | null {
    if (!Buffer.isBuffer(propertiesBlob) || propertiesBlob.length < 8) return null;
    if (propertiesBlob.toString("utf8", 0, 6) !== "bplist") return null;
    try {
        const res = (bplist as unknown as { parseBuffer: (b: Buffer) => unknown[] }).parseBuffer(propertiesBlob);
        const root = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
        const g = root?.["backgroundChannelGUID"];
        return typeof g === "string" && GUID_RE.test(g) ? g : null;
    } catch {
        return null;
    }
}

/** Recursively find the poster's backdrop HEIC in an extracted AppleArchive tree. */
function findBackdropHeic(dir: string): string | null {
    let fallback: string | null = null;
    const walk = (d: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) {
                walk(p);
            } else if (e.name === "portrait-layer_background.HEIC") {
                throw { hit: p }; // exact match — bail out fast
            } else if (e.name.toLowerCase().endsWith(".heic") && !fallback) {
                fallback = p;
            }
        }
    };
    try {
        walk(dir);
    } catch (hit) {
        if (hit && typeof hit === "object" && "hit" in hit) return (hit as { hit: string }).hit;
    }
    return fallback;
}

export interface ResolveBackgroundOpts {
    messagesDir: string;
    cacheDir: string;
    channelGuid: string;
}

/**
 * Resolve a chat's synced background to a served JPEG path (extracting + transcoding on
 * first use, cached by channelGuid — which IS the version, so a new background is a new
 * file). Returns null when the local asset isn't present yet (Messages downloads it on
 * receipt; an MMCS+AES `trabak` fallback can be added later) or extraction fails.
 */
export async function resolveBackgroundJpeg(opts: ResolveBackgroundOpts): Promise<string | null> {
    const { messagesDir, cacheDir, channelGuid } = opts;
    if (!GUID_RE.test(channelGuid)) return null;

    const jpg = path.join(cacheDir, `${channelGuid}.jpg`);
    if (fs.existsSync(jpg)) return jpg;

    const src = path.join(messagesDir, "TranscriptBackgroundCache", channelGuid);
    if (!fs.existsSync(src)) return null;

    await fs.promises.mkdir(cacheDir, { recursive: true });
    const tmp = path.join(cacheDir, `${channelGuid}.extract`);
    await fs.promises.rm(tmp, { recursive: true, force: true });
    await fs.promises.mkdir(tmp, { recursive: true });
    try {
        // AppleArchive extract (no key — the local cache copy is unencrypted).
        await execFileAsync("/usr/bin/aa", ["extract", "-i", src, "-d", tmp]);
        const heic = findBackdropHeic(tmp);
        if (!heic) return null;
        await execFileAsync("/usr/bin/sips", ["-s", "format", "jpeg", heic, "--out", jpg]);
        return fs.existsSync(jpg) ? jpg : null;
    } catch {
        return null;
    } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
}

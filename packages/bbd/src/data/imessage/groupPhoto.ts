import fs from "node:fs";
import path from "node:path";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    readOwnerOnlyFileBuffer,
    removeOwnerOnlyFile,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";
import { runAppleToolInSandbox } from "./appleToolSandbox";
import { parseBoundedBplist } from "./boundedBplist";

/** A group photo larger than this is refused before sips sees it. */
export const GROUP_PHOTO_MAX_SOURCE_BYTES = 16 * 1024 * 1024;
/** The served JPEG: at most 512 px on its long edge, so well under this cap. */
export const GROUP_PHOTO_MAX_JPEG_BYTES = 1024 * 1024;
const GROUP_PHOTO_MAX_EDGE_PX = 512;
/** The same limits the group-photo upload route applies (`GROUP_ICON_MAX_*` in groupIconImageValidator). */
export const GROUP_PHOTO_MAX_SOURCE_DIMENSION = 8_192;
export const GROUP_PHOTO_MAX_SOURCE_PIXELS = 16_000_000;
const GROUP_PHOTO_COMMAND_TIMEOUT_MS = 30_000;
const GROUP_PHOTO_COMMAND_MAX_BUFFER_BYTES = 1024 * 1024;
/** A photo that failed to render is not retried for this long, so a bad file can't run sips per request. */
export const GROUP_PHOTO_FAILURE_RETRY_MS = 10 * 60_000;
const GROUP_PHOTO_FAILURE_MEMO_MAX = 256;
const SOURCE_SNAPSHOT_NAME = "source.img";
const RENDERED_NAME = "photo.jpg";

/** Injectable seam for the one macOS system tool used to shrink a group photo. */
export type GroupPhotoCommandRunner = (
    args: readonly string[],
    options: { timeoutMs: number; inputPath: string; outputDirectory?: string }
) => Promise<string>;

/** The real runner: sips parses a picture another person chose, so it runs in the sandbox. */
const runGroupPhotoCommand: GroupPhotoCommandRunner = (args, options) =>
    runAppleToolInSandbox({
        tool: "/usr/bin/sips",
        args,
        inputPath: options.inputPath,
        outputDirectory: options.outputDirectory,
        timeoutMs: options.timeoutMs,
        maxBuffer: GROUP_PHOTO_COMMAND_MAX_BUFFER_BYTES
    });

/** Safe as a file name: the value comes from chat.properties, not the client, but check anyway. */
const PHOTO_GUID_RE = /^[A-Za-z0-9._-]{8,128}$/;
/** An exact group chat: `iMessage;+;…` or, on newer macOS, `any;+;…`. */
const GROUP_CHAT_GUID_RE = /^(?:iMessage|any);\+;[A-Za-z0-9._-]{1,128}$/;

export function isExactGroupChatGuid(guid: string): boolean {
    return GROUP_CHAT_GUID_RE.test(guid);
}

/**
 * Pull a group's photo id out of its `properties` BLOB. Messages records the current group
 * photo under `groupPhotoGuid` (an `attachment.guid`, e.g. `at_0_<UUID>`) and drops the key when
 * the photo is removed. Returns null otherwise, including for a blob too costly to parse. Sync,
 * like {@link extractBackgroundChannelGuid}, so it can run inside serializeChat.
 */
export function extractGroupPhotoGuid(propertiesBlob: unknown): string | null {
    if (!Buffer.isBuffer(propertiesBlob) || propertiesBlob.length < 8) return null;
    if (propertiesBlob.toString("utf8", 0, 6) !== "bplist") return null;
    try {
        const res = parseBoundedBplist(propertiesBlob);
        const root = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
        const g = root?.["groupPhotoGuid"];
        return typeof g === "string" && PHOTO_GUID_RE.test(g) ? g : null;
    } catch {
        return null;
    }
}

/** JPEG, PNG, GIF, or an ISO-media HEIC/HEIF/AVIF picture, judged by its first bytes. */
export function looksLikeGroupPhotoImage(head: Buffer): boolean {
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
    if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return true;
    }
    if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString("latin1", 0, 6))) return true;
    if (head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp") {
        return /^(?:heic|heix|hevc|heim|heis|mif1|msf1|avif)$/.test(head.toString("latin1", 8, 12));
    }
    return false;
}

function preScreenRendered(directory: OwnerOnlyDirectory, fileName: string): boolean {
    try {
        assertOwnerOnlyDirectory(directory);
        const stats = fs.lstatSync(path.join(directory.path, fileName), { bigint: true });
        const euid = process.geteuid?.();
        return (
            euid !== undefined &&
            stats.isFile() &&
            !stats.isSymbolicLink() &&
            stats.nlink === 1n &&
            stats.uid === BigInt(euid) &&
            stats.size <= BigInt(GROUP_PHOTO_MAX_JPEG_BYTES)
        );
    } catch {
        return false;
    }
}

export interface ResolveGroupPhotoOpts {
    cacheDir: string;
    photoGuid: string;
    /**
     * Read the photo's bytes, bounded to {@link GROUP_PHOTO_MAX_SOURCE_BYTES}, or null when it isn't
     * available. Production reads through AttachmentStreamer.openForRead, so the Attachments-root
     * containment and descriptor checks apply.
     */
    readSource: () => Buffer | null;
}

export interface ResolvedGroupPhotoJpeg {
    directory: OwnerOnlyDirectory;
    fileName: string;
}

/** Parse `sips -g pixelWidth -g pixelHeight` output; null unless both are present. */
function parsePixelSize(output: string): { width: number; height: number } | null {
    const width = /pixelWidth: (\d+)/.exec(output)?.[1];
    const height = /pixelHeight: (\d+)/.exec(output)?.[1];
    if (width === undefined || height === undefined) return null;
    return { width: Number(width), height: Number(height) };
}

/** The group-photo upload route's own limits: 8,192 px on an axis and 16 million pixels. */
function withinPixelLimits(size: { width: number; height: number }): boolean {
    return (
        size.width > 0 &&
        size.height > 0 &&
        size.width <= GROUP_PHOTO_MAX_SOURCE_DIMENSION &&
        size.height <= GROUP_PHOTO_MAX_SOURCE_DIMENSION &&
        size.width * size.height <= GROUP_PHOTO_MAX_SOURCE_PIXELS
    );
}

const inFlight = new Map<string, Promise<ResolvedGroupPhotoJpeg | null>>();
const recentFailures = new Map<string, number>();
/** At most this many photos render at once, across all chats. */
export const GROUP_PHOTO_MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const renderWaiters: (() => void)[] = [];

async function withRenderSlot<T>(task: () => Promise<T>): Promise<T> {
    if (activeRenders < GROUP_PHOTO_MAX_CONCURRENT_RENDERS) {
        activeRenders += 1;
    } else {
        // A finishing render hands its slot straight to the next waiter.
        await new Promise<void>(resolve => renderWaiters.push(resolve));
    }
    try {
        return await task();
    } finally {
        const next = renderWaiters.shift();
        if (next) next();
        else activeRenders -= 1;
    }
}

/** A render outcome: `remember` is false when the photo's file simply isn't available yet. */
interface RenderOutcome {
    result: ResolvedGroupPhotoJpeg | null;
    remember: boolean;
}

/** Test seam: forget remembered failures between cases. */
export function resetGroupPhotoFailureMemo(): void {
    recentFailures.clear();
}

/**
 * Resolve a group photo to a small owner-only JPEG, shrinking it on first use and caching it by
 * photo id (a changed photo gets a new id, so a new file). Returns null when the file is missing,
 * isn't a picture, is too large in bytes or pixels, or sips fails. Concurrent requests for one
 * photo share a single render, at most {@link GROUP_PHOTO_MAX_CONCURRENT_RENDERS} photos render at
 * once, and a photo that failed to render is not retried for {@link GROUP_PHOTO_FAILURE_RETRY_MS}.
 * A file that isn't there yet (a just-set photo Messages hasn't stored) is not remembered.
 */
export function resolveGroupPhotoJpeg(
    opts: ResolveGroupPhotoOpts,
    runCommand: GroupPhotoCommandRunner = runGroupPhotoCommand,
    now: () => number = Date.now
): Promise<ResolvedGroupPhotoJpeg | null> {
    const key = `${opts.cacheDir}\u0000${opts.photoGuid}`;
    const failedAt = recentFailures.get(key);
    if (failedAt !== undefined && now() - failedAt < GROUP_PHOTO_FAILURE_RETRY_MS) return Promise.resolve(null);
    const pending = inFlight.get(key);
    if (pending) return pending;
    const work = renderGroupPhotoJpeg(opts, runCommand)
        .then(({ result, remember }) => {
            if (result === null && remember) {
                if (recentFailures.size >= GROUP_PHOTO_FAILURE_MEMO_MAX) {
                    const oldest = recentFailures.keys().next().value;
                    if (oldest !== undefined) recentFailures.delete(oldest);
                }
                recentFailures.set(key, now());
            } else if (result !== null) {
                recentFailures.delete(key);
            }
            return result;
        })
        .finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
}

async function renderGroupPhotoJpeg(
    opts: ResolveGroupPhotoOpts,
    runCommand: GroupPhotoCommandRunner
): Promise<RenderOutcome> {
    const { cacheDir, photoGuid } = opts;
    if (!PHOTO_GUID_RE.test(photoGuid)) return { result: null, remember: false };

    const fileName = `${photoGuid}.jpg`;
    let cacheDirectory: OwnerOnlyDirectory;
    try {
        cacheDirectory = ensureOwnerOnlyDirectory(cacheDir);
        const cachedStats = ownerOnlyFileStats(cacheDirectory, fileName);
        if (cachedStats !== null && cachedStats.size <= BigInt(GROUP_PHOTO_MAX_JPEG_BYTES)) {
            return { result: { directory: cacheDirectory, fileName }, remember: false };
        }
    } catch {
        return { result: null, remember: false };
    }

    let source: Buffer | null;
    try {
        source = opts.readSource();
    } catch {
        return { result: null, remember: false };
    }
    // Not there (yet): a just-set photo may still be on its way into Attachments, so don't remember it.
    // (A refused open, e.g. an over-cap file, also lands here: each request repeats only that cheap open.)
    if (source === null || source.length === 0) return { result: null, remember: false };
    if (source.length > GROUP_PHOTO_MAX_SOURCE_BYTES || !looksLikeGroupPhotoImage(source.subarray(0, 16))) {
        return { result: null, remember: true };
    }
    const picture = source;
    const result = await withRenderSlot(() => shrinkGroupPhoto(cacheDirectory, fileName, picture, runCommand));
    return { result, remember: true };
}

/** Shrink one verified picture to the cached JPEG through the sandboxed sips; null on any failure. */
async function shrinkGroupPhoto(
    cacheDirectory: OwnerOnlyDirectory,
    fileName: string,
    source: Buffer,
    runCommand: GroupPhotoCommandRunner
): Promise<ResolvedGroupPhotoJpeg | null> {
    let renderPath: string | undefined;
    try {
        renderPath = fs.mkdtempSync(path.join(cacheDirectory.path, ".render-"));
        const renderDirectory = ensureOwnerOnlyDirectory(renderPath);

        // sips reads a private snapshot, never the Messages-owned path.
        writeOwnerOnlyFileAtomic(renderDirectory, SOURCE_SNAPSHOT_NAME, source);
        const sourcePath = path.join(renderDirectory.path, SOURCE_SNAPSHOT_NAME);
        const renderedPath = path.join(renderDirectory.path, RENDERED_NAME);
        // Read only the header first: an oversized picture never reaches the decode-and-resize run.
        const sourceSize = parsePixelSize(
            await runCommand(["-g", "pixelWidth", "-g", "pixelHeight", sourcePath], {
                timeoutMs: GROUP_PHOTO_COMMAND_TIMEOUT_MS,
                inputPath: sourcePath
            })
        );
        if (sourceSize === null || !withinPixelLimits(sourceSize)) return null;
        await runCommand(
            ["-s", "format", "jpeg", "-Z", String(GROUP_PHOTO_MAX_EDGE_PX), sourcePath, "--out", renderedPath],
            { timeoutMs: GROUP_PHOTO_COMMAND_TIMEOUT_MS, inputPath: sourcePath, outputDirectory: renderDirectory.path }
        );
        if (!preScreenRendered(renderDirectory, RENDERED_NAME)) return null;
        // sips can exit 0 yet write an empty picture, so cache it only when sips reads its size back.
        const renderedSize = await runCommand(["-g", "pixelWidth", "-g", "pixelHeight", renderedPath], {
            timeoutMs: GROUP_PHOTO_COMMAND_TIMEOUT_MS,
            inputPath: renderedPath
        });
        if (parsePixelSize(renderedSize) === null) return null;
        const rendered = readOwnerOnlyFileBuffer(renderDirectory, RENDERED_NAME, GROUP_PHOTO_MAX_JPEG_BYTES);
        if (rendered === null) return null;

        if (
            !removeOwnerOnlyFile(renderDirectory, SOURCE_SNAPSHOT_NAME) ||
            !removeOwnerOnlyFile(renderDirectory, RENDERED_NAME)
        ) {
            throw new Error("group photo temporary file disappeared before cleanup");
        }
        assertOwnerOnlyDirectory(renderDirectory);
        fs.rmdirSync(renderDirectory.path);
        renderPath = undefined;

        writeOwnerOnlyFileAtomic(cacheDirectory, fileName, rendered);
        return { directory: cacheDirectory, fileName };
    } catch {
        return null;
    } finally {
        if (renderPath) await fs.promises.rm(renderPath, { recursive: true, force: true }).catch(() => {});
    }
}

import fs from "node:fs";
import path from "node:path";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    readFileDescriptorBufferBounded,
    readOwnerOnlyFileBuffer,
    removeOwnerOnlyFile,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";
import { runAppleToolInSandbox } from "./appleToolSandbox";
import { parseBoundedBplist } from "./boundedBplist";

export const TRANSCRIPT_BACKGROUND_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
export const TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_BACKGROUND_COMMAND_TIMEOUT_MS = 30_000;
const TRANSCRIPT_BACKGROUND_COMMAND_MAX_BUFFER_BYTES = 1024 * 1024;
const ARCHIVE_BACKGROUND_PATH = "output.layerStack/portrait-layer_background.HEIC";
const ARCHIVE_BACKGROUND_REGEX = "^output[.]layerStack/portrait-layer_background[.]HEIC$";
const ARCHIVE_SNAPSHOT_NAME = "background.aar";
const EXTRACTED_HEIC_NAME = "source.heic";

export interface TranscriptBackgroundCommandOptions {
    timeoutMs: number;
    /** The one file the tool may read inside its sandbox. */
    inputPath: string;
    /** The one folder the tool may write inside its sandbox, for runs that create files. */
    outputDirectory?: string;
}

/** Injectable seam for the two fixed macOS system tools used by transcript-background rendering. */
export type TranscriptBackgroundCommandRunner = (
    executable: "/usr/bin/aa" | "/usr/bin/sips",
    args: readonly string[],
    options: TranscriptBackgroundCommandOptions
) => Promise<string>;

/** The real runner: aa and sips parse the sender's archive and image, so they run in a sandbox. */
const runTranscriptBackgroundCommand: TranscriptBackgroundCommandRunner = (executable, args, options) =>
    runAppleToolInSandbox({
        tool: executable,
        args,
        inputPath: options.inputPath,
        outputDirectory: options.outputDirectory,
        timeoutMs: options.timeoutMs,
        maxBuffer: TRANSCRIPT_BACKGROUND_COMMAND_MAX_BUFFER_BYTES
    });

/**
 * iOS/macOS 26 "transcript backgrounds" (chat wallpapers that sync to all iMessage
 * participants). RECEIVE side: the change lands in chat.db as an `item_type=3,
 * group_action_type=4` message row, and the active background is recorded in the
 * `chat.properties` BLOB under `backgroundChannelGUID` + `backgroundProperties` (the
 * `traba*` fields). The rendered asset is cached locally as a plain AppleArchive at
 * `~/Library/Messages/TranscriptBackgroundCache/<channelGuid>`; extracting it (system
 * `aa`) yields `…/output.layerStack/portrait-layer_background.HEIC`, which we transcode
 * (system `sips`) to a JPEG the app can render. Both tools run in a sandbox that sees only
 * their one input file and one private output folder. No key/network/injection needed — the
 * local cache is unencrypted (the over-the-wire MMCS asset is separate). See
 * `bluebubbles-rn/docs/TRANSCRIPT_BACKGROUND_RE.md`.
 */

/** A GUID that's safe to use as a path segment (defends the fs paths below; the value
 *  comes from chat.properties, not the client, but validate anyway). */
const GUID_RE = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Pull the active background's channel GUID out of a chat's `properties` BLOB. The blob
 * is a plain binary plist (a flat dict, NOT an NSKeyedArchiver) whose `backgroundChannelGUID`
 * key is present iff the chat currently has a synced background. Returns null otherwise,
 * including for a blob that would be too costly to parse. Sync (the bounded plist parse is
 * synchronous) so it can run inside serializeChat.
 */
export function extractBackgroundChannelGuid(propertiesBlob: unknown): string | null {
    if (!Buffer.isBuffer(propertiesBlob) || propertiesBlob.length < 8) return null;
    if (propertiesBlob.toString("utf8", 0, 6) !== "bplist") return null;
    try {
        const res = parseBoundedBplist(propertiesBlob);
        const root = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
        const g = root?.["backgroundChannelGUID"];
        return typeof g === "string" && GUID_RE.test(g) ? g : null;
    } catch {
        return null;
    }
}

function isCurrentUserRegularSingleLink(stats: fs.BigIntStats): boolean {
    const euid = process.geteuid?.();
    return (
        euid !== undefined &&
        stats.isFile() &&
        !stats.isSymbolicLink() &&
        stats.nlink === 1n &&
        stats.uid === BigInt(euid)
    );
}

/** Reject special entries before ownerOnlyFileStats can open them (opening a FIFO would block). */
function preScreenExtractedFile(
    directory: OwnerOnlyDirectory,
    fileName: string,
    maxBytes: number
): fs.BigIntStats | null {
    try {
        assertOwnerOnlyDirectory(directory);
        const stats = fs.lstatSync(path.join(directory.path, fileName), { bigint: true });
        if (!isCurrentUserRegularSingleLink(stats) || stats.size > BigInt(maxBytes)) return null;
        return stats;
    } catch {
        return null;
    }
}

/** Snapshot the Messages-owned archive through one no-follow descriptor without mutating its mode. */
function readVerifiedArchive(sourcePath: string): Buffer | null {
    let fd: number | undefined;
    let result: Buffer | null;
    try {
        const before = fs.lstatSync(sourcePath, { bigint: true });
        if (
            !isCurrentUserRegularSingleLink(before) ||
            before.size > BigInt(TRANSCRIPT_BACKGROUND_MAX_ARCHIVE_BYTES)
        ) {
            return null;
        }
        if (
            typeof fs.constants.O_NOFOLLOW !== "number" ||
            typeof fs.constants.O_NONBLOCK !== "number"
        ) {
            return null;
        }
        fd = fs.openSync(
            sourcePath,
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
        );
        const opened = fs.fstatSync(fd, { bigint: true });
        const after = fs.lstatSync(sourcePath, { bigint: true });
        if (
            !isCurrentUserRegularSingleLink(opened) ||
            !isCurrentUserRegularSingleLink(after) ||
            opened.dev !== before.dev ||
            opened.ino !== before.ino ||
            opened.dev !== after.dev ||
            opened.ino !== after.ino ||
            opened.size > BigInt(TRANSCRIPT_BACKGROUND_MAX_ARCHIVE_BYTES)
        ) {
            return null;
        }
        result = readFileDescriptorBufferBounded(fd, TRANSCRIPT_BACKGROUND_MAX_ARCHIVE_BYTES);
    } catch {
        result = null;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                result = null;
            }
        }
    }
    return result;
}

function isSafeArchivePath(candidate: string): boolean {
    if (candidate === "") return true;
    // eslint-disable-next-line no-control-regex -- Intentional C0/DEL deny-list prevents unsafe archive entry names.
    if (candidate.startsWith("/") || candidate.includes("\\") || /[\u0000-\u001f\u007f]/.test(candidate)) {
        return false;
    }
    return candidate.split("/").every(segment => segment !== "" && segment !== "." && segment !== "..");
}

/** Accept one exact, bounded regular-file entry and reject ambiguous or unsafe manifests. */
function archiveManifestHasExpectedBackground(rawManifest: string): boolean {
    let manifest: unknown;
    try {
        manifest = JSON.parse(rawManifest);
    } catch {
        return false;
    }
    if (!Array.isArray(manifest)) return false;

    let matched = 0;
    for (const rawEntry of manifest) {
        if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return false;
        const entry = rawEntry as Record<string, unknown>;
        if ("PAT" in entry) {
            if (typeof entry.PAT !== "string" || !isSafeArchivePath(entry.PAT)) return false;
            if (entry.PAT !== ARCHIVE_BACKGROUND_PATH) continue;
            matched += 1;
            if (
                entry.TYP !== "F" ||
                typeof entry.DAT !== "number" ||
                !Number.isSafeInteger(entry.DAT) ||
                entry.DAT < 0 ||
                entry.DAT > TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES
            ) {
                return false;
            }
        }
    }
    return matched === 1;
}

export interface ResolveBackgroundOpts {
    messagesDir: string;
    cacheDir: string;
    channelGuid: string;
}

export interface ResolvedBackgroundJpeg {
    directory: OwnerOnlyDirectory;
    fileName: string;
}

/**
 * Resolve a chat's synced background to a verified owner-only JPEG reference (extracting + transcoding on
 * first use, cached by channelGuid — which IS the version, so a new background is a new
 * file). Returns null when the local asset isn't present yet (Messages downloads it on
 * receipt; an MMCS+AES `trabak` fallback can be added later) or extraction fails.
 */
export async function resolveBackgroundJpeg(
    opts: ResolveBackgroundOpts,
    runCommand: TranscriptBackgroundCommandRunner = runTranscriptBackgroundCommand
): Promise<ResolvedBackgroundJpeg | null> {
    const { messagesDir, cacheDir, channelGuid } = opts;
    if (!GUID_RE.test(channelGuid)) return null;

    const fileName = `${channelGuid}.jpg`;
    let cacheDirectory: OwnerOnlyDirectory;
    try {
        cacheDirectory = ensureOwnerOnlyDirectory(cacheDir);
        const cachedStats = ownerOnlyFileStats(cacheDirectory, fileName);
        if (
            cachedStats !== null &&
            cachedStats.size <= BigInt(TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES)
        ) {
            return { directory: cacheDirectory, fileName };
        }
    } catch {
        // A replaced directory, symlink, hardlink, or ownership failure is not a usable cache hit.
        return null;
    }

    const src = path.join(messagesDir, "TranscriptBackgroundCache", channelGuid);
    const archive = readVerifiedArchive(src);
    if (archive === null) return null;

    let extractPath: string | undefined;
    let renderPath: string | undefined;
    let extractDirectory: OwnerOnlyDirectory | undefined;
    let renderDirectory: OwnerOnlyDirectory | undefined;
    const renderedName = "background.jpg";
    try {
        extractPath = fs.mkdtempSync(path.join(cacheDirectory.path, ".extract-"));
        extractDirectory = ensureOwnerOnlyDirectory(extractPath);
        renderPath = fs.mkdtempSync(path.join(cacheDirectory.path, ".render-"));
        renderDirectory = ensureOwnerOnlyDirectory(renderPath);

        // List and extract the same private snapshot. The bounded JSON manifest proves that one
        // exact regular-file entry has a finite uncompressed size before aa can materialize data.
        writeOwnerOnlyFileAtomic(renderDirectory, ARCHIVE_SNAPSHOT_NAME, archive);
        const archivePath = path.join(renderDirectory.path, ARCHIVE_SNAPSHOT_NAME);
        const manifest = await runCommand(
            "/usr/bin/aa",
            ["list", "-list-format", "json", "-i", archivePath],
            { timeoutMs: TRANSCRIPT_BACKGROUND_COMMAND_TIMEOUT_MS, inputPath: archivePath }
        );
        if (!archiveManifestHasExpectedBackground(manifest)) return null;

        // A full-path anchored selection plus fixed direct-child rename means no archive path is
        // reused as a filesystem path. Metadata capable of changing ownership, permissions,
        // flags, ACLs, or extended attributes is ignored. The post-extraction descriptor checks
        // remain mandatory because AppleArchive can recreate hard links from regular-file entries.
        await runCommand(
            "/usr/bin/aa",
            [
                "extract",
                "-include-type",
                "f",
                "-include-regex",
                ARCHIVE_BACKGROUND_REGEX,
                "-rename",
                ARCHIVE_BACKGROUND_PATH,
                EXTRACTED_HEIC_NAME,
                "-ignore-cpio-hlc",
                "-exclude-field",
                "uid,gid,mod,flg,xat,acl",
                "-i",
                archivePath,
                "-d",
                extractDirectory.path
            ],
            {
                timeoutMs: TRANSCRIPT_BACKGROUND_COMMAND_TIMEOUT_MS,
                inputPath: archivePath,
                outputDirectory: extractDirectory.path
            }
        );

        // Re-open through the owner-only boundary before retaining any bytes. This rejects a
        // symlink, hardlink, special file, foreign owner, or path swap; the bounded descriptor
        // read also catches a candidate that grows after its metadata check.
        if (
            preScreenExtractedFile(
                extractDirectory,
                EXTRACTED_HEIC_NAME,
                TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES
            ) === null
        ) {
            return null;
        }
        const heicStats = ownerOnlyFileStats(extractDirectory, EXTRACTED_HEIC_NAME);
        if (heicStats === null || heicStats.size > BigInt(TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES)) return null;
        const source = readOwnerOnlyFileBuffer(
            extractDirectory,
            EXTRACTED_HEIC_NAME,
            TRANSCRIPT_BACKGROUND_MAX_SOURCE_BYTES
        );
        if (source === null) return null;

        // Transcode a private snapshot rather than handing the archive-created pathname to sips.
        // The snapshot severs any relationship with the remote archive before another parser sees it.
        writeOwnerOnlyFileAtomic(renderDirectory, EXTRACTED_HEIC_NAME, source);
        const heicSnapshotPath = path.join(renderDirectory.path, EXTRACTED_HEIC_NAME);
        const renderedPath = path.join(renderDirectory.path, renderedName);
        await runCommand("/usr/bin/sips", ["-s", "format", "jpeg", heicSnapshotPath, "--out", renderedPath], {
            timeoutMs: TRANSCRIPT_BACKGROUND_COMMAND_TIMEOUT_MS,
            inputPath: heicSnapshotPath,
            outputDirectory: renderDirectory.path
        });
        if (
            preScreenExtractedFile(renderDirectory, renderedName, TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES) === null
        ) {
            return null;
        }
        const renderedStats = ownerOnlyFileStats(renderDirectory, renderedName);
        if (renderedStats === null || renderedStats.size > BigInt(TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES)) return null;
        // sips can exit 0 yet write a JPEG with no picture in it (it did when its sandbox blocked HEIC
        // decoding), and a cached background is never rendered again, so cache it only when sips can
        // read its size back.
        const renderedSize = await runCommand("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", renderedPath], {
            timeoutMs: TRANSCRIPT_BACKGROUND_COMMAND_TIMEOUT_MS,
            inputPath: renderedPath
        });
        if (!/pixelWidth: \d+/.test(renderedSize) || !/pixelHeight: \d+/.test(renderedSize)) return null;
        const rendered = readOwnerOnlyFileBuffer(
            renderDirectory,
            renderedName,
            TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES
        );
        if (rendered === null) return null;

        // Remove only verified known files, then require both prepared directories to be empty.
        // Any unexpected entry or cleanup denial fails the operation before the cache is committed.
        if (
            !removeOwnerOnlyFile(extractDirectory, EXTRACTED_HEIC_NAME) ||
            !removeOwnerOnlyFile(renderDirectory, ARCHIVE_SNAPSHOT_NAME) ||
            !removeOwnerOnlyFile(renderDirectory, EXTRACTED_HEIC_NAME) ||
            !removeOwnerOnlyFile(renderDirectory, renderedName)
        ) {
            throw new Error("transcript background temporary file disappeared before cleanup");
        }
        assertOwnerOnlyDirectory(extractDirectory);
        assertOwnerOnlyDirectory(renderDirectory);
        fs.rmdirSync(extractDirectory.path);
        extractPath = undefined;
        fs.rmdirSync(renderDirectory.path);
        renderPath = undefined;

        writeOwnerOnlyFileAtomic(cacheDirectory, fileName, rendered);
        return { directory: cacheDirectory, fileName };
    } catch {
        return null;
    } finally {
        if (extractPath) await fs.promises.rm(extractPath, { recursive: true, force: true }).catch(() => {});
        if (renderPath) await fs.promises.rm(renderPath, { recursive: true, force: true }).catch(() => {});
    }
}

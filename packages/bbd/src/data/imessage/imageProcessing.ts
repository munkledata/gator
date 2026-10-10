import path from "node:path";
import type { ReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { Logger } from "../../core/logger";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    openOwnerOnlyFileReadStream,
    removeOwnerOnlyFile,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../../core/safeError";
import { runAppleToolInSandbox } from "./appleToolSandbox";

/**
 * Injected seam over macOS's built-in `sips` (scriptable image processing system). This is how the
 * server does resize/thumbnail/transcode WITHOUT a native npm dependency — the repo already shells
 * out to `sips` elsewhere (transcript backgrounds), and it's always present on macOS. The real
 * runner starts sips inside a sandbox that may read only `inputPath` and write only
 * `outputDirectory` (see appleToolSandbox.ts). Returns stdout.
 */
export interface SipsExecutionOptions {
    readonly timeout: number;
    readonly killSignal: NodeJS.Signals;
    readonly shell: false;
    readonly maxBuffer: number;
    /** The one file sips may read inside its sandbox. */
    readonly inputPath?: string;
    /** The one folder sips may write inside its sandbox (conversions only). */
    readonly outputDirectory?: string;
}

export type SipsRunner = (args: string[], options?: Readonly<SipsExecutionOptions>) => Promise<string>;

/** Narrow filesystem seam for deterministic best-effort failure tests. */
export interface ImageProcessingFs {
    mkdtemp(prefix: string): Promise<string>;
    rm(target: string, options: { recursive: boolean; force: boolean }): Promise<void>;
    rmdir(target: string): Promise<void>;
}

const SIPS_EXECUTION_OPTIONS: Readonly<SipsExecutionOptions> = Object.freeze({
    timeout: 30_000,
    killSignal: "SIGKILL",
    shell: false,
    maxBuffer: 8 * 1024 * 1024
});
const MAX_CONCURRENT_SIPS_OPERATIONS = 6;

const realSips: SipsRunner = async (args, options = SIPS_EXECUTION_OPTIONS) => {
    // There is no unsandboxed path: without its input file the sandbox cannot be set up.
    if (!options.inputPath) throw new Error("sips needs its input path for the sandbox");
    return runAppleToolInSandbox({
        tool: "/usr/bin/sips",
        args,
        inputPath: options.inputPath,
        outputDirectory: options.outputDirectory,
        timeoutMs: options.timeout,
        maxBuffer: options.maxBuffer
    });
};

const realFileSystem: ImageProcessingFs = {
    mkdtemp: prefix => fs.mkdtemp(prefix),
    rm: (target, options) => fs.rm(target, options),
    rmdir: target => fs.rmdir(target)
};

export interface TransformOptions {
    /** Max width/height in px (aspect preserved) — a thumbnail/resize. */
    width?: number;
    /** Output format for transcode, e.g. "jpeg" (HEIC -> JPEG for clients that can't render HEIC). */
    format?: "jpeg" | "png" | "gif";
    /** JPEG quality 1-100. */
    quality?: number;
}

/** A verified transformed image whose on-disk name has already been removed. */
export interface TransformResult {
    /** Stream backed by the same descriptor that passed the owner/mode/link checks. */
    stream: ReadStream;
    /** Open descriptor used for signature checking; the stream owns and closes it. */
    fd: number;
    mimeType: string;
}

const FORMAT_MIME: Record<string, string> = { jpeg: "image/jpeg", png: "image/png", gif: "image/gif" };

/**
 * Image operations backed by `sips`, which runs in a sandbox. Dimensions work for every format sips
 * reads (incl. HEIC); {@link transform} resizes/transcodes to a private temp file, verifies it
 * (including that sips can read its size back), unlinks it, and returns the still-open verified
 * stream.
 */
export class ImageProcessor {
    readonly #sips: SipsRunner;
    readonly #fileSystem: ImageProcessingFs;
    readonly #logger: Logger;
    readonly #privateTemporaryDirectory: string;
    #activeOperations = 0;
    /** True while sips cannot start in its sandbox, so the warning is logged once, not per image. */
    #sandboxUnavailable = false;

    constructor(
        logger: Logger,
        privateTemporaryDirectory: string,
        sips: SipsRunner = realSips,
        fileSystem: ImageProcessingFs = realFileSystem
    ) {
        this.#sips = sips;
        this.#fileSystem = fileSystem;
        this.#logger = logger.child({ component: "ImageProcessor" });
        this.#privateTemporaryDirectory = privateTemporaryDirectory;
    }

    /** Read pixel dimensions via `sips -g`. Returns null if sips can't read the file. */
    async dimensions(filePath: string): Promise<{ width: number; height: number } | null> {
        const release = this.#acquire("dimensions");
        if (release === null) return null;
        try {
            const out = await this.#runSips(["-g", "pixelWidth", "-g", "pixelHeight", filePath], {
                ...SIPS_EXECUTION_OPTIONS,
                inputPath: filePath
            });
            const width = matchInt(out, "pixelWidth");
            const height = matchInt(out, "pixelHeight");
            return width != null && height != null ? { width, height } : null;
        } catch (error) {
            this.#logger.debug(
                `image processing unavailable; operation=dimensions result=fallback; ${formatSafeErrorMetadata(error)}`
            );
            return null;
        } finally {
            release();
        }
    }

    /**
     * Produce a resized/transcoded copy. Returns null when there's nothing to do (no opts), sips
     * fails, or the private output cannot be safely opened and unlinked. The returned stream owns
     * its descriptor; no output pathname or temp directory remains by the time bytes can be read.
     */
    async transform(
        filePath: string,
        opts: TransformOptions,
        sourceMime?: string | null
    ): Promise<TransformResult | null> {
        const width =
            opts.width && Number.isFinite(opts.width)
                ? Math.max(1, Math.min(10_000, Math.floor(opts.width)))
                : undefined;
        const format = opts.format && FORMAT_MIME[opts.format] ? opts.format : undefined;
        const quality =
            opts.quality != null && Number.isFinite(opts.quality)
                ? Math.max(1, Math.min(100, Math.floor(opts.quality)))
                : undefined;
        if (width === undefined && format === undefined && quality === undefined) return null;

        const release = this.#acquire("transform");
        if (release === null) return null;
        try {
            return await this.#transformAdmitted(filePath, width, format, quality, sourceMime);
        } finally {
            release();
        }
    }

    async #transformAdmitted(
        filePath: string,
        width: number | undefined,
        format: TransformOptions["format"],
        quality: number | undefined,
        sourceMime?: string | null
    ): Promise<TransformResult | null> {

        // The output mime: an explicit transcode changes it; otherwise the bytes stay in their
        // original format, so keep the ORIGINAL mime (never re-guess "jpg" -> octet-stream).
        const outMime = format
            ? FORMAT_MIME[format]!
            : sourceMime ||
              FORMAT_MIME[path.extname(filePath).replace(".", "").toLowerCase()] ||
              "application/octet-stream";
        const ext = format ?? (path.extname(filePath).replace(".", "").toLowerCase() || "jpg");

        // mkdtemp stays beneath the injected owner-only userData scratch root and inside the try so
        // any failure (temp, sips) degrades to null (serve the original).
        let dir: string | undefined;
        let preparedDir: OwnerOnlyDirectory;
        try {
            const privateTemporaryDirectory = ensureOwnerOnlyDirectory(this.#privateTemporaryDirectory);
            dir = await this.#fileSystem.mkdtemp(path.join(privateTemporaryDirectory.path, "gator-img-"));
            preparedDir = ensureOwnerOnlyDirectory(dir);
        } catch (error) {
            if (dir) {
                await this.#removeUnverifiedDirectory(dir);
            }
            this.#logger.debug(
                `image processing unavailable; operation=temp-directory result=fallback; ${formatSafeErrorMetadata(
                    error
                )}`
            );
            return null;
        }
        const outFileName = `out.${ext}`;
        const outPath = path.join(preparedDir.path, outFileName);
        const args: string[] = [];
        if (format) args.push("-s", "format", format);
        if (quality !== undefined) args.push("-s", "formatOptions", String(quality));
        if (width !== undefined) args.push("-Z", String(width));
        args.push(filePath, "--out", outPath);

        let opened: ReturnType<typeof openOwnerOnlyFileReadStream> = null;
        try {
            await this.#runSips(args, {
                ...SIPS_EXECUTION_OPTIONS,
                inputPath: filePath,
                outputDirectory: preparedDir.path
            });
            opened = openOwnerOnlyFileReadStream(preparedDir, outFileName);
            if (opened === null) {
                throw Object.assign(new Error("image transform did not create an output file"), { code: "ENOENT" });
            }
            // sips can exit 0 yet write a file with no picture in it (it did when its sandbox blocked
            // HEIC decoding), so serve the output only when sips can read its size back.
            const outputSize = await this.#runSips(["-g", "pixelWidth", "-g", "pixelHeight", outPath], {
                ...SIPS_EXECUTION_OPTIONS,
                inputPath: outPath
            });
            if (matchInt(outputSize, "pixelWidth") === null || matchInt(outputSize, "pixelHeight") === null) {
                throw Object.assign(new Error("image transform output is not a readable picture"), { code: "EINVAL" });
            }

            // Keep the verified descriptor open, but remove every pathname before returning it.
            // rmdir is deliberately empty-only: an unexpected extra entry makes the transform fail
            // instead of recursively deleting an unreviewed tree.
            removeOwnerOnlyFile(preparedDir, outFileName);
            assertOwnerOnlyDirectory(preparedDir);
            await this.#fileSystem.rmdir(preparedDir.path);
            return { stream: opened.stream, fd: opened.fd, mimeType: outMime };
        } catch (error) {
            if (opened !== null) await closeReadStream(opened.stream);
            this.#logger.debug(
                `image processing unavailable; operation=transform result=fallback; ${formatSafeErrorMetadata(error)}`
            );
            await this.#removePreparedDirectory(preparedDir);
            return null;
        }
    }

    /**
     * Run sips. When its sandbox cannot start, image sizes and conversions are off: log one fixed
     * warning, and one line when sips works again. Callers still fall back as for any sips failure.
     */
    async #runSips(args: string[], options: SipsExecutionOptions): Promise<string> {
        try {
            const out = await this.#sips(args, options);
            if (this.#sandboxUnavailable) {
                this.#sandboxUnavailable = false;
                this.#logger.info("image tools are running in their sandbox again");
            }
            return out;
        } catch (error) {
            const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
            if (code === "ESANDBOX" && !this.#sandboxUnavailable) {
                this.#sandboxUnavailable = true;
                this.#logger.warn("image tools could not start in their sandbox; image sizes and conversions are off");
            }
            throw error;
        }
    }

    #acquire(operation: "dimensions" | "transform"): (() => void) | null {
        if (this.#activeOperations >= MAX_CONCURRENT_SIPS_OPERATIONS) {
            this.#logger.debug(
                `image processing unavailable; operation=${operation} result=fallback; code=EBUSY`
            );
            return null;
        }
        this.#activeOperations++;
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            this.#activeOperations--;
        };
    }

    async #removeUnverifiedDirectory(directoryPath: string): Promise<void> {
        try {
            await this.#fileSystem.rm(directoryPath, { recursive: true, force: true });
        } catch (error) {
            this.#logger.debug(
                `image processing cleanup incomplete; operation=cleanup result=retained; ${formatSafeErrorMetadata(error)}`
            );
        }
    }

    async #removePreparedDirectory(directory: OwnerOnlyDirectory): Promise<void> {
        try {
            assertOwnerOnlyDirectory(directory);
            await this.#fileSystem.rm(directory.path, { recursive: true, force: true });
        } catch (error) {
            this.#logger.debug(
                `image processing cleanup incomplete; operation=cleanup result=retained; ${formatSafeErrorMetadata(error)}`
            );
        }
    }
}

/** Close a verified stream before falling back, so failed cleanup can never leak transformed bytes. */
async function closeReadStream(stream: ReadStream): Promise<void> {
    if (stream.closed) return;
    await new Promise<void>(resolve => {
        stream.once("close", resolve);
        stream.destroy();
    });
}

/** Parse `  pixelWidth: 1234` out of sips -g output. */
function matchInt(out: string, key: string): number | null {
    const m = new RegExp(`${key}:\\s*(\\d+)`).exec(out);
    return m ? Number(m[1]) : null;
}

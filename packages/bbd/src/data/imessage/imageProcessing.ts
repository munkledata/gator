import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Logger } from "../../core/logger";

const execFileAsync = promisify(execFile);

/**
 * Injected seam over macOS's built-in `sips` (scriptable image processing system). This is how the
 * server does resize/thumbnail/transcode WITHOUT a native npm dependency — the repo already shells
 * out to `sips` elsewhere (transcript backgrounds), and it's always present on macOS. Returns
 * stdout.
 */
export type SipsRunner = (args: string[]) => Promise<string>;

const realSips: SipsRunner = async args => {
    const { stdout } = await execFileAsync("/usr/bin/sips", args, { maxBuffer: 8 * 1024 * 1024 });
    return stdout;
};

export interface TransformOptions {
    /** Max width/height in px (aspect preserved) — a thumbnail/resize. */
    width?: number;
    /** Output format for transcode, e.g. "jpeg" (HEIC -> JPEG for clients that can't render HEIC). */
    format?: "jpeg" | "png" | "gif";
    /** JPEG quality 1-100. */
    quality?: number;
}

/** A produced, on-disk transformed image the caller must stream then delete. */
export interface TransformResult {
    path: string;
    /** The temp DIRECTORY holding {@link path} — the caller removes it (recursively) after streaming. */
    dir: string;
    mimeType: string;
}

const FORMAT_MIME: Record<string, string> = { jpeg: "image/jpeg", png: "image/png", gif: "image/gif" };

/**
 * Image operations backed by `sips`. Dimensions work for every format sips reads (incl. HEIC);
 * {@link transform} resizes/transcodes to a temp file the caller streams and removes.
 */
export class ImageProcessor {
    readonly #sips: SipsRunner;
    readonly #logger: Logger;

    constructor(logger: Logger, sips: SipsRunner = realSips) {
        this.#sips = sips;
        this.#logger = logger.child({ component: "ImageProcessor" });
    }

    /** Read pixel dimensions via `sips -g`. Returns null if sips can't read the file. */
    async dimensions(filePath: string): Promise<{ width: number; height: number } | null> {
        try {
            const out = await this.#sips(["-g", "pixelWidth", "-g", "pixelHeight", filePath]);
            const width = matchInt(out, "pixelWidth");
            const height = matchInt(out, "pixelHeight");
            return width != null && height != null ? { width, height } : null;
        } catch (e) {
            this.#logger.debug(`sips dimensions failed for ${filePath}`, e);
            return null;
        }
    }

    /**
     * Produce a resized/transcoded copy at a temp path. Returns null when there's nothing to do
     * (no opts) or sips fails — the caller then falls back to streaming the original. The caller
     * OWNS the returned temp file and must delete it after streaming.
     */
    async transform(filePath: string, opts: TransformOptions, sourceMime?: string | null): Promise<TransformResult | null> {
        const width = opts.width && Number.isFinite(opts.width) ? Math.max(1, Math.min(10_000, Math.floor(opts.width))) : undefined;
        const format = opts.format && FORMAT_MIME[opts.format] ? opts.format : undefined;
        const quality =
            opts.quality != null && Number.isFinite(opts.quality) ? Math.max(1, Math.min(100, Math.floor(opts.quality))) : undefined;
        if (width === undefined && format === undefined && quality === undefined) return null;

        // The output mime: an explicit transcode changes it; otherwise the bytes stay in their
        // original format, so keep the ORIGINAL mime (never re-guess "jpg" -> octet-stream).
        const outMime = format ? FORMAT_MIME[format]! : sourceMime || FORMAT_MIME[path.extname(filePath).replace(".", "").toLowerCase()] || "application/octet-stream";
        const ext = format ?? (path.extname(filePath).replace(".", "").toLowerCase() || "jpg");

        // mkdtemp is inside the try so any failure (temp, sips) degrades to null (serve the original).
        let dir: string;
        try {
            dir = await fs.mkdtemp(path.join(os.tmpdir(), "gator-img-"));
        } catch (e) {
            this.#logger.debug(`sips transform: mkdtemp failed for ${filePath}`, e);
            return null;
        }
        const outPath = path.join(dir, `out.${ext}`);
        const args: string[] = [];
        if (format) args.push("-s", "format", format);
        if (quality !== undefined) args.push("-s", "formatOptions", String(quality));
        if (width !== undefined) args.push("-Z", String(width));
        args.push(filePath, "--out", outPath);

        try {
            await this.#sips(args);
            return { path: outPath, dir, mimeType: outMime };
        } catch (e) {
            this.#logger.debug(`sips transform failed for ${filePath}`, e);
            await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
            return null;
        }
    }
}

/** Parse `  pixelWidth: 1234` out of sips -g output. */
function matchInt(out: string, key: string): number | null {
    const m = new RegExp(`${key}:\\s*(\\d+)`).exec(out);
    return m ? Number(m[1]) : null;
}

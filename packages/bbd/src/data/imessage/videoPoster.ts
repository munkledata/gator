import path from "node:path";
import fs from "node:fs";
import type { ReadStream } from "node:fs";
import fsPromises from "node:fs/promises";
import type { Logger } from "../../core/logger";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    openOwnerOnlyFileReadStream,
    removeOwnerOnlyFile,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";
import { formatSafeErrorMetadata } from "../../core/safeError";
import { runAppleToolInSandbox, type AppleToolRun } from "./appleToolSandbox";

/**
 * Video previews ("posters") for the app's Shared Media grid.
 *
 * A poster is a JPEG of one frame about a second into the video, turned upright and at most
 * `longestSide` pixels on its longest side. Gator's bundled gator-video-poster program
 * (packages/video-poster) makes it inside the deny-by-default sandbox in appleToolSandbox.ts. The
 * sandbox lets it read only the one video and write only one fresh private folder.
 *
 * Limits:
 * - at most two posters are made at once;
 * - a run that takes longer than 15 seconds is killed;
 * - the output must be a JPEG no larger than the requested size, or it is not served.
 *
 * Failures:
 * - busy: two posters are being made already;
 * - transient: a timeout, a sandbox that could not start, or a disk problem;
 * - unreadable: the program could not read the video, or wrote something that is not a poster.
 *   Asking again will not help.
 */

export const VIDEO_POSTER_MIN_SIDE = 64;
export const VIDEO_POSTER_MAX_SIDE = 1024;
export const VIDEO_POSTER_DEFAULT_SIDE = 512;

const MAX_CONCURRENT_POSTERS = 2;
const POSTER_TIMEOUT_MS = 15_000;
const POSTER_MAX_STDOUT = 64 * 1024;
// A 1024-pixel JPEG at the program's quality is far smaller; anything bigger is not one of ours.
const MAX_POSTER_BYTES = 4 * 1024 * 1024;
const OUTPUT_FILE_NAME = "poster.jpg";
// gator-video-poster's exit code for "not a video this Mac can read" (EX_DATAERR in sysexits.h).
const EXIT_UNREADABLE_VIDEO = 65;

/** Runs one sandboxed gator-video-poster call and returns what it printed (injectable for tests). */
export type VideoPosterRunner = (run: AppleToolRun) => Promise<string>;

/** A verified poster whose file name is already gone; the stream owns and closes the descriptor. */
export interface VideoPoster {
    stream: ReadStream;
    fd: number;
    mimeType: "image/jpeg";
}

export interface VideoPosterFailure {
    failure: "busy" | "transient" | "unreadable";
}

export function isVideoPosterFailure(result: VideoPoster | VideoPosterFailure): result is VideoPosterFailure {
    return "failure" in result;
}

/** The poster size to make for a requested width: whole pixels between 64 and 1024, 512 if unset. */
export function videoPosterSide(requested: number | undefined): number {
    if (requested === undefined || !Number.isFinite(requested)) return VIDEO_POSTER_DEFAULT_SIDE;
    return Math.max(VIDEO_POSTER_MIN_SIDE, Math.min(VIDEO_POSTER_MAX_SIDE, Math.floor(requested)));
}

export class VideoPosterMaker {
    readonly #logger: Logger;
    readonly #privateTemporaryDirectory: string;
    readonly #toolPath: string;
    readonly #run: VideoPosterRunner;
    #active = 0;
    /** True while the program cannot start in its sandbox, so the warning is logged once. */
    #sandboxUnavailable = false;

    constructor(
        logger: Logger,
        privateTemporaryDirectory: string,
        toolPath: string,
        run: VideoPosterRunner = runAppleToolInSandbox
    ) {
        this.#logger = logger.child({ component: "VideoPosterMaker" });
        this.#privateTemporaryDirectory = privateTemporaryDirectory;
        this.#toolPath = toolPath;
        this.#run = run;
    }

    /** Make a poster of the video at `videoPath` (size as in {@link videoPosterSide}). Never throws. */
    async make(videoPath: string, longestSide?: number): Promise<VideoPoster | VideoPosterFailure> {
        if (this.#active >= MAX_CONCURRENT_POSTERS) return { failure: "busy" };
        this.#active++;
        try {
            return await this.#makeAdmitted(videoPath, videoPosterSide(longestSide));
        } catch (error) {
            this.#logger.debug(`video poster unavailable; result=transient; ${formatSafeErrorMetadata(error)}`);
            return { failure: "transient" };
        } finally {
            this.#active--;
        }
    }

    async #makeAdmitted(videoPath: string, side: number): Promise<VideoPoster | VideoPosterFailure> {
        const root = ensureOwnerOnlyDirectory(this.#privateTemporaryDirectory);
        const created = await fsPromises.mkdtemp(path.join(root.path, "gator-poster-"));
        let directory: OwnerOnlyDirectory;
        try {
            directory = ensureOwnerOnlyDirectory(created);
        } catch (error) {
            await fsPromises.rm(created, { recursive: true, force: true });
            throw error;
        }

        let opened: ReturnType<typeof openOwnerOnlyFileReadStream> = null;
        let removed = false;
        try {
            const printed = await this.#runProgram(videoPath, path.join(directory.path, OUTPUT_FILE_NAME), side);
            if (typeof printed !== "string") return printed;

            // The program prints "ok <width>x<height>". Anything else, or a picture bigger than
            // asked for, means the output is not a poster we made.
            const size = /^ok (\d+)x(\d+)\n$/.exec(printed);
            const width = Number(size?.[1]);
            const height = Number(size?.[2]);
            if (!size || width < 1 || height < 1 || width > side || height > side) {
                this.#logger.debug("video poster unavailable; result=unreadable; reason=unexpected-output");
                return { failure: "unreadable" };
            }
            opened = openOwnerOnlyFileReadStream(directory, OUTPUT_FILE_NAME);
            if (opened === null || !isJpegWithinLimit(opened.fd)) {
                this.#logger.debug("video poster unavailable; result=unreadable; reason=not-a-jpeg");
                return { failure: "unreadable" };
            }

            // Keep the verified descriptor open, but remove every name before handing it out.
            // rmdir removes only an empty folder: an unexpected extra file fails the poster instead
            // of being deleted unseen.
            removeOwnerOnlyFile(directory, OUTPUT_FILE_NAME);
            assertOwnerOnlyDirectory(directory);
            await fsPromises.rmdir(directory.path);
            removed = true;
            const poster: VideoPoster = { stream: opened.stream, fd: opened.fd, mimeType: "image/jpeg" };
            opened = null;
            return poster;
        } finally {
            if (opened !== null) await closeReadStream(opened.stream);
            if (!removed) await this.#removeDirectory(directory);
        }
    }

    /** Run the program in its sandbox. Returns what it printed, or the failure it amounts to. */
    async #runProgram(videoPath: string, outputPath: string, side: number): Promise<string | VideoPosterFailure> {
        try {
            const printed = await this.#run({
                tool: "gator-video-poster",
                toolPath: this.#toolPath,
                args: [videoPath, outputPath, String(side)],
                inputPath: videoPath,
                outputDirectory: path.dirname(outputPath),
                timeoutMs: POSTER_TIMEOUT_MS,
                maxBuffer: POSTER_MAX_STDOUT
            });
            if (this.#sandboxUnavailable) {
                this.#sandboxUnavailable = false;
                this.#logger.info("video previews are running in their sandbox again");
            }
            return printed;
        } catch (error) {
            const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
            if (code === EXIT_UNREADABLE_VIDEO) {
                this.#logger.debug("video poster unavailable; result=unreadable; reason=not-a-readable-video");
                return { failure: "unreadable" };
            }
            if (code === "ESANDBOX" && !this.#sandboxUnavailable) {
                this.#sandboxUnavailable = true;
                this.#logger.warn("video previews could not start in their sandbox; video previews are off");
            }
            this.#logger.debug(`video poster unavailable; result=transient; ${formatSafeErrorMetadata(error)}`);
            return { failure: "transient" };
        }
    }

    /** Remove a failed run's folder and whatever is in it. Logs, never throws. */
    async #removeDirectory(directory: OwnerOnlyDirectory): Promise<void> {
        try {
            assertOwnerOnlyDirectory(directory);
            await fsPromises.rm(directory.path, { recursive: true, force: true });
        } catch (error) {
            this.#logger.debug(`video poster cleanup incomplete; result=retained; ${formatSafeErrorMetadata(error)}`);
        }
    }
}

/** True when the open file starts like a JPEG and is no larger than a poster can be. */
function isJpegWithinLimit(fd: number): boolean {
    try {
        const size = fs.fstatSync(fd).size;
        if (size < 3 || size > MAX_POSTER_BYTES) return false;
        const start = Buffer.alloc(3);
        // An explicit position leaves the stream's own offset at the start of the file.
        if (fs.readSync(fd, start, 0, 3, 0) !== 3) return false;
        return start[0] === 0xff && start[1] === 0xd8 && start[2] === 0xff;
    } catch {
        return false;
    }
}

/** Close a stream that will not be served, so its descriptor never leaks. */
async function closeReadStream(stream: ReadStream): Promise<void> {
    if (stream.closed) return;
    await new Promise<void>(resolve => {
        stream.once("close", resolve);
        stream.destroy();
    });
}
